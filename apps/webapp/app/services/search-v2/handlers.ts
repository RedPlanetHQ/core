import { ProviderFactory, VECTOR_NAMESPACES } from "@core/providers";
import { logger } from "~/services/logger.service";
import { applyCohereEpisodeReranking } from "~/services/search/rerank";
import { prisma } from "~/db.server";
import { env } from "~/env.server";
import { SearchService } from "~/services/search.server";

import type {
  HandlerContext,
  RecallResult,
  RecallEpisode,
  RecallInvalidatedFact,
  RecallVoiceAspect,
  RecallFacets,
  RecallTopicFacet,
} from "./types";
import { getMatchedLabelIds } from "./router";
import {
  type EntityNode,
  type EpisodicNode,
  type StatementAspect,
  type StatementNode,
  type VoiceAspect,
  VOICE_ASPECTS,
} from "@core/types";
import {
  searchVoiceAspects,
  getVoiceAspectsForTimeRange,
} from "~/services/aspectStore.server";

/** Episode with optional relevance score from reranking */
type RankedEpisode = EpisodicNode & { relevanceScore?: number };
import { CohereClientV2 } from "cohere-ai";
import { getEmbedding } from "~/lib/model.server";

const broadRecallSearchService = new SearchService();

/**
 * Apply Cohere reranking to statements
 */
async function applyCohereStatementReranking(
  query: string,
  statements: StatementNode[],
  options?: { limit?: number; model?: string },
): Promise<(StatementNode & { cohereScore: number })[]> {
  const { model = "rerank-v3.5", limit = 50 } = options || {};

  if (statements.length === 0) {
    return [];
  }

  const apiKey = process.env.COHERE_API_KEY;
  if (!apiKey) {
    logger.warn("[Rerank] COHERE_API_KEY not found, skipping reranking");
    return statements.slice(0, limit).map((s) => ({ ...s, cohereScore: 0.5 }));
  }

  try {
    const cohere = new CohereClientV2({ token: apiKey });
    const documents = statements.map((s) => s.fact);

    logger.debug(
      `[Rerank] Reranking ${documents.length} statements with query: "${query.slice(0, 50)}..."`,
    );

    const response = await cohere.rerank({
      query,
      documents,
      model,
      topN: Math.min(limit, documents.length),
    });

    const reranked = response.results.map((result) => ({
      ...statements[result.index],
      cohereScore: result.relevanceScore,
    }));

    logger.info(
      `[Rerank] Top 3: ${reranked
        .slice(0, 3)
        .map((r) => `[${r.cohereScore.toFixed(2)}] ${r.fact.slice(0, 40)}...`)
        .join(" | ")}`,
    );

    return reranked;
  } catch (error) {
    logger.error(`[Rerank] Cohere reranking failed: ${error}`);
    return statements.slice(0, limit).map((s) => ({ ...s, cohereScore: 0.5 }));
  }
}

/**
 * Get temporal date range from router output
 */
function getTemporalDateRange(ctx: HandlerContext): {
  startTime?: Date;
  endTime?: Date;
} {
  const { temporal } = ctx.routerOutput;

  switch (temporal.type) {
    case "recent":
      const days = temporal.days ?? 7;
      const startTime = new Date();
      startTime.setDate(startTime.getDate() - days);
      return { startTime };

    case "range":
      return {
        startTime: temporal.startDate
          ? new Date(temporal.startDate)
          : undefined,
        endTime: temporal.endDate ? new Date(temporal.endDate) : undefined,
      };

    case "before":
      return {
        endTime: temporal.endDate ? new Date(temporal.endDate) : undefined,
      };

    case "after":
      return {
        startTime: temporal.startDate
          ? new Date(temporal.startDate)
          : undefined,
      };

    case "all":
    default:
      // Check options for explicit time filters
      return {
        startTime: ctx.options.startTime,
        endTime: ctx.options.endTime,
      };
  }
}

/**
 * Group statements by aspect
 */
function groupByAspect(
  statements: StatementNode[],
): Record<StatementAspect, StatementNode[]> {
  const grouped = {} as Record<StatementAspect, StatementNode[]>;

  for (const stmt of statements) {
    if (stmt.aspect) {
      if (!grouped[stmt.aspect]) {
        grouped[stmt.aspect] = [];
      }
      grouped[stmt.aspect].push(stmt);
    }
  }

  return grouped;
}

/**
 * Resolve entity hints to episode nodes via vector search on the entity namespace.
 * Used as a parallel path alongside label-based retrieval.
 */
async function getEpisodesViaEntityHints(
  entityHints: string[],
  ctx: HandlerContext,
  maxEpisodes: number,
): Promise<EpisodicNode[]> {
  if (entityHints.length === 0) return [];

  const vectorProvider = ProviderFactory.getVectorProvider();
  const graphProvider = ProviderFactory.getGraphProvider();

  // Limit to top 5 hints to avoid excessive vector searches
  const hintsToSearch = entityHints.slice(0, 5);

  const entityUuidSets = await Promise.all(
    hintsToSearch.map(async (hint) => {
      const embedding = await getEmbedding(hint);
      if (!embedding?.length) return [];
      const results = await vectorProvider.search({
        vector: embedding,
        namespace: VECTOR_NAMESPACES.ENTITY,
        limit: 3,
        filter: { userId: ctx.userId },
        threshold: 0.65,
      });
      return results.map((r) => r.id);
    }),
  );

  const uniqueUuids = Array.from(new Set(entityUuidSets.flat()));
  if (uniqueUuids.length === 0) return [];

  logger.info(
    `[EntityHints] Resolved ${hintsToSearch.length} hints → ${uniqueUuids.length} entity UUIDs`,
  );

  return graphProvider.getEpisodesForEntities({
    entityUuids: uniqueUuids,
    userId: ctx.userId,
    workspaceId: ctx.workspaceId,
    endUserIds: ctx.options.endUserIds,
    maxEpisodes,
  });
}

/**
 * Merge episode arrays, deduplicating by UUID.
 */
function mergeEpisodes(...arrays: EpisodicNode[][]): EpisodicNode[] {
  const map = new Map<string, EpisodicNode>();
  for (const ep of arrays.flat()) {
    if (!map.has(ep.uuid)) map.set(ep.uuid, ep);
  }
  return Array.from(map.values());
}

/**
 * Fallback: search episodes directly by embedding similarity when no labels matched.
 */
async function getEpisodesViaVectorSearch(
  query: string,
  ctx: HandlerContext,
  maxEpisodes: number,
): Promise<EpisodicNode[]> {
  const queryEmbedding = await getEmbedding(query);
  if (!queryEmbedding?.length) return [];

  const vectorProvider = ProviderFactory.getVectorProvider();
  const graphProvider = ProviderFactory.getGraphProvider();

  const results = await vectorProvider.search({
    vector: queryEmbedding,
    namespace: VECTOR_NAMESPACES.EPISODE,
    limit: maxEpisodes,
    filter: { userId: ctx.userId, endUserIds: ctx.options.endUserIds },
    threshold: 0.3,
  });

  if (results.length === 0) return [];

  const uuids = results.map((r) => r.id);
  return graphProvider.getEpisodes(uuids, false);
}

/**
 * Handle aspect_query - find episodes with statements matching aspects
 * Returns raw episode nodes without reranking or normalization
 * This is the most common query type
 */
export async function handleAspectQuery(
  ctx: HandlerContext,
): Promise<EpisodicNode[]> {
  const startTime = Date.now();
  const graphProvider = ProviderFactory.getGraphProvider();

  const labelIds = getMatchedLabelIds(
    ctx.routerOutput,
    ctx.options.fallbackThreshold || 0.5,
  );
  const aspects = ctx.routerOutput.aspects;
  const { startTime: temporalStart, endTime: temporalEnd } =
    getTemporalDateRange(ctx);
  const maxEpisodes = ctx.options.maxEpisodes || 20;

  logger.info(
    `[Handler:aspect_query] Labels: [${labelIds.join(", ")}], ` +
      `Aspects: [${aspects.join(", ")}], MaxEpisodes: ${maxEpisodes}`,
  );

  // Run label+aspect path and entity path in parallel
  const [labelEpisodes, entityEpisodes, vectorEpisodes] = await Promise.all([
    graphProvider.getEpisodesForAspect({
      userId: ctx.userId,
      workspaceId: ctx.workspaceId,
      labelIds,
      endUserIds: ctx.options.endUserIds,
      aspects,
      temporalStart,
      temporalEnd,
      maxEpisodes,
    }),
    getEpisodesViaEntityHints(ctx.routerOutput.entityHints, ctx, maxEpisodes),
    labelIds.length === 0
      ? getEpisodesViaVectorSearch(ctx.options.query || "", ctx, maxEpisodes)
      : Promise.resolve([]),
  ]);

  const episodes = mergeEpisodes(labelEpisodes, entityEpisodes, vectorEpisodes);

  if (episodes.length === 0) {
    logger.info("[Handler:aspect_query] No episodes found");
    return [];
  }

  logger.info(
    `[Handler:aspect_query] Found ${episodes.length} episodes (label: ${labelEpisodes.length}, entity: ${entityEpisodes.length}, vector: ${vectorEpisodes.length}) in ${Date.now() - startTime}ms`,
  );

  return episodes;
}

/**
 * Result type for entity lookup
 */
type EntityLookupResult =
  | { mode: "attribute"; entities: EntityNode[] }
  | { mode: "broad"; episodes: EpisodicNode[]; entities: EntityNode[] };

/**
 * Handle entity_lookup - find information about specific entities
 *
 * Two modes based on router's lookupMode:
 * - "attribute": Direct attribute lookup (e.g., "What is John's phone number?")
 *   → Returns entity with specific attribute
 * - "broad": General entity info (e.g., "Who is John?", "anything about X")
 *   → Returns episodes about the entity
 */
export async function handleEntityLookup(
  ctx: HandlerContext,
): Promise<EntityLookupResult | null> {
  const startTime = Date.now();
  const graphProvider = ProviderFactory.getGraphProvider();

  const entityHints = ctx.routerOutput.entityHints;
  const lookupMode = ctx.routerOutput.lookupMode || "broad";
  const attributeHint = ctx.routerOutput.attributeHint;
  const maxEpisodes = Math.floor(ctx.options.maxEpisodes || 20);

  if (entityHints.length === 0) {
    logger.info("[Handler:entity_lookup] No entity hints, returning empty");
    return null;
  }

  logger.info(
    `[Handler:entity_lookup] Mode: ${lookupMode}, Entities: [${entityHints.join(", ")}]` +
      (attributeHint ? `, Attribute: ${attributeHint}` : ""),
  );

  // Step 1: Find matching entities using semantic vector search
  const vectorProvider = ProviderFactory.getVectorProvider();
  const allEntities: EntityNode[] = [];

  for (const hint of entityHints) {
    // Get embedding for the hint
    const hintEmbedding = await getEmbedding(hint);

    if (!hintEmbedding || hintEmbedding.length === 0) {
      logger.debug(
        `[Handler:entity_lookup] Failed to get embedding for hint: ${hint}`,
      );
      continue;
    }

    // Vector search on entity embeddings
    const vectorResults = await vectorProvider.search({
      vector: hintEmbedding,
      namespace: VECTOR_NAMESPACES.ENTITY,
      limit: 5,
      filter: { userId: ctx.userId },
      threshold: 0.7, // Semantic similarity threshold
    });

    // Fetch full entity data for vector matches
    const entityUuids = vectorResults.map((r) => r.id);
    const entityNodes = await graphProvider.getEntities(
      entityUuids,
      ctx.userId,
      ctx.workspaceId,
    );

    allEntities.push(...entityNodes.filter((e) => e && e.uuid && e.name));
  }

  // Deduplicate entities by UUID
  const entityMap = new Map<string, EntityNode>();
  for (const entity of allEntities) {
    if (!entityMap.has(entity.uuid)) {
      entityMap.set(entity.uuid, entity);
    }
  }
  const entities = Array.from(entityMap.values());

  if (entities.length === 0) {
    logger.info("[Handler:entity_lookup] No matching entities found");
    return null;
  }

  logger.info(
    `[Handler:entity_lookup] Found ${entities.length} entities via vector search: [${entities.map((e) => e.name).join(", ")}]`,
  );

  // ========================================
  // ATTRIBUTE MODE: Quick attribute lookup
  // ========================================
  if (lookupMode === "attribute" && attributeHint) {
    logger.debug(
      `[Handler:entity_lookup] Attribute mode - looking for: ${attributeHint}`,
    );

    // Check if any entity has the requested attribute
    let foundAttribute = false;
    for (const entity of entities) {
      if (entity.attributes) {
        try {
          // Parse attributes if it's a string (JSON)
          const attrs =
            typeof entity.attributes === "string"
              ? JSON.parse(entity.attributes)
              : entity.attributes;

          if (!attrs || typeof attrs !== "object") {
            continue;
          }

          // Look for the attribute (case-insensitive key match)
          const attrKey = Object.keys(attrs).find(
            (k) =>
              k &&
              attributeHint &&
              (k.toLowerCase() === attributeHint.toLowerCase() ||
                k.toLowerCase().includes(attributeHint.toLowerCase())),
          );

          if (attrKey && attrs[attrKey]) {
            foundAttribute = true;
            logger.info(
              `[Handler:entity_lookup] Found attribute ${attrKey}=${attrs[attrKey]} for ${entity.name}`,
            );
          }
        } catch (error) {
          logger.debug(
            `[Handler:entity_lookup] Failed to parse attributes for entity ${entity.uuid}: ${error}`,
          );
        }
      }
    }

    // If attribute found, return just entities
    if (foundAttribute) {
      logger.info(
        `[Handler:entity_lookup] Attribute lookup complete: ${entities.length} entities in ${Date.now() - startTime}ms`,
      );
      return { mode: "attribute", entities };
    }

    // Attribute not in entity.attributes - fall through to broad mode
    logger.info(
      `[Handler:entity_lookup] Attribute "${attributeHint}" not in entity attributes, falling back to broad mode`,
    );
  }

  // ========================================
  // BROAD MODE: Full entity context (episodes)
  // ========================================
  const entityUuids = entities.map((e) => e.uuid);

  const aspects =
    ctx.routerOutput.aspects.length > 0 ? ctx.routerOutput.aspects : undefined;
  const episodes = await graphProvider.getEpisodesForEntities({
    entityUuids,
    userId: ctx.userId,
    workspaceId: ctx.workspaceId,
    endUserIds: ctx.options.endUserIds,
    maxEpisodes,
    aspects,
  });

  logger.info(
    `[Handler:entity_lookup] Returning ${entities.length} entities with ${episodes.length} episodes in ${Date.now() - startTime}ms`,
  );

  return { mode: "broad", episodes, entities };
}

/**
 * Handle temporal - time-based queries
 * Returns raw episode nodes without reranking or normalization
 */
export async function handleTemporal(
  ctx: HandlerContext,
): Promise<EpisodicNode[]> {
  const startTime = Date.now();
  const graphProvider = ProviderFactory.getGraphProvider();

  const labelIds = getMatchedLabelIds(
    ctx.routerOutput,
    ctx.options.fallbackThreshold || 0.5,
  );
  const { startTime: temporalStart, endTime: temporalEnd } =
    getTemporalDateRange(ctx);
  const limit = Math.floor(ctx.options.maxEpisodes || 10);

  // Default to last 7 days if no temporal filter specified
  const effectiveStart =
    temporalStart || new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

  logger.info(
    `[Handler:temporal] Time range: ${effectiveStart.toISOString()} - ${temporalEnd?.toISOString() || "now"}`,
  );

  // Run label+time path, entity path, and vector fallback in parallel
  const [labelEpisodes, entityEpisodes, vectorEpisodes] = await Promise.all([
    graphProvider.getEpisodesForTemporal({
      userId: ctx.userId,
      workspaceId: ctx.workspaceId,
      labelIds,
      endUserIds: ctx.options.endUserIds,
      aspects: ctx.routerOutput.aspects,
      startTime: effectiveStart,
      endTime: temporalEnd,
      maxEpisodes: limit,
    }),
    getEpisodesViaEntityHints(ctx.routerOutput.entityHints, ctx, limit),
    labelIds.length === 0
      ? getEpisodesViaVectorSearch(ctx.options.query || "", ctx, limit)
      : Promise.resolve([]),
  ]);

  // Filter entity and vector episodes by time range (graph methods don't apply it)
  const effectiveEndMs = temporalEnd?.getTime() ?? Infinity;
  const timeFilter = (ep: EpisodicNode) => {
    const t = new Date(ep.createdAt).getTime();
    return t >= effectiveStart.getTime() && t <= effectiveEndMs;
  };

  const filteredEntityEpisodes = entityEpisodes.filter(timeFilter);
  const filteredVectorEpisodes = vectorEpisodes.filter(timeFilter);

  const episodes = mergeEpisodes(
    labelEpisodes,
    filteredEntityEpisodes,
    filteredVectorEpisodes,
  );

  if (episodes.length === 0) {
    logger.info("[Handler:temporal] No episodes found in time range");
    return [];
  }

  logger.info(
    `[Handler:temporal] Found ${episodes.length} episodes (label: ${labelEpisodes.length}, entity: ${filteredEntityEpisodes.length}, vector: ${filteredVectorEpisodes.length}) in ${Date.now() - startTime}ms`,
  );

  return episodes;
}

/**
 * Handle exploratory - broad topic/project queries
 * Returns raw episode nodes without reranking or normalization
 *
 * Exploratory queries are for broad exploration across a topic/project:
 * - "search implementation in CORE"
 * - "authentication architecture"
 * - "recent progress on feature X"
 */
export async function handleExploratory(
  ctx: HandlerContext,
): Promise<EpisodicNode[]> {
  const startTime = Date.now();

  const labelIds = getMatchedLabelIds(
    ctx.routerOutput,
    ctx.options.fallbackThreshold || 0.5,
  );
  const maxSessions = ctx.options.maxEpisodes || 40;

  logger.info(
    `[Handler:exploratory] Labels: [${labelIds.join(", ")}], MaxSessions: ${maxSessions}`,
  );

  const endUserIds = ctx.options.endUserIds;

  // Label path: query Document table directly — one compacted row per session, no grouping needed
  const labelSessionsPromise = prisma.document.findMany({
    where: {
      workspaceId: ctx.workspaceId,
      type: "conversation",
      deleted: null,
      ...(labelIds.length > 0 ? { labelIds: { hasSome: labelIds } } : {}),
      ...(endUserIds && endUserIds.length > 0
        ? { endUserId: { in: endUserIds } }
        : {}),
    },
    orderBy: { updatedAt: "desc" },
    take: maxSessions,
    select: {
      id: true,
      content: true,
      createdAt: true,
      source: true,
      labelIds: true,
      sessionId: true,
    },
  });

  const [labelSessions, entityEpisodes, vectorEpisodes] = await Promise.all([
    labelSessionsPromise,
    getEpisodesViaEntityHints(ctx.routerOutput.entityHints, ctx, maxSessions),
    labelIds.length === 0
      ? getEpisodesViaVectorSearch(ctx.options.query || "", ctx, maxSessions)
      : Promise.resolve([]),
  ]);

  // Map Document records to EpisodicNode shape — type "DOCUMENT" passes through replaceWithCompacts unchanged
  const labelEpisodes: EpisodicNode[] = labelSessions.map(
    (doc) =>
      ({
        uuid: doc.id,
        content: doc.content,
        originalContent: doc.content,
        metadata: {},
        source: doc.source,
        createdAt: doc.createdAt.toISOString() as any,
        validAt: doc.createdAt.toISOString() as any,
        labelIds: doc.labelIds,
        sessionId: doc.sessionId ?? undefined,
        type: "DOCUMENT",
        userId: ctx.userId,
        workspaceId: ctx.workspaceId,
      }) as EpisodicNode,
  );

  const episodes = mergeEpisodes(labelEpisodes, entityEpisodes, vectorEpisodes);

  if (episodes.length === 0) {
    logger.info("[Handler:exploratory] No episodes found");
    return [];
  }

  logger.info(
    `[Handler:exploratory] Found ${episodes.length} episodes (sessions: ${labelEpisodes.length}, entity: ${entityEpisodes.length}, vector: ${vectorEpisodes.length}) in ${Date.now() - startTime}ms`,
  );

  return episodes;
}

/**
 * Handle relationship - find connections between entities
 */
/**
 * Handle relationship - find connections between entities
 * Returns raw statement nodes without reranking or normalization
 */
export async function handleRelationship(
  ctx: HandlerContext,
): Promise<StatementNode[]> {
  const startTime = Date.now();
  const graphProvider = ProviderFactory.getGraphProvider();

  const entityHints = ctx.routerOutput.entityHints;
  const limit = Math.floor(ctx.options.maxStatements || 50);

  if (entityHints.length < 2) {
    logger.info(
      "[Handler:relationship] Need at least 2 entities for relationship query",
    );
    return [];
  }

  logger.info(
    `[Handler:relationship] Finding relationships between: [${entityHints.join(", ")}]`,
  );

  // Resolve all entity hints to UUIDs via vector search
  const vectorProvider = ProviderFactory.getVectorProvider();
  const entityUuidSets = await Promise.all(
    entityHints.slice(0, 5).map(async (hint) => {
      const embedding = await getEmbedding(hint);
      if (!embedding?.length) return [];
      const results = await vectorProvider.search({
        vector: embedding,
        namespace: VECTOR_NAMESPACES.ENTITY,
        limit: 3,
        filter: { userId: ctx.userId },
        threshold: 0.65,
      });
      return results.map((r) => r.id);
    }),
  );

  const entityUuids = Array.from(new Set(entityUuidSets.flat()));

  if (entityUuids.length < 2) {
    logger.info(
      "[Handler:relationship] Could not resolve enough entities from hints",
    );
    return [];
  }

  // Find statements connecting any two of the resolved entities
  const statements = await graphProvider.getStatementsConnectingEntities({
    userId: ctx.userId,
    workspaceId: ctx.workspaceId,
    endUserIds: ctx.options.endUserIds,
    entityUuids,
    maxStatements: limit,
  });

  if (statements.length === 0) {
    logger.debug(
      "[Handler:relationship] No statements found connecting entities",
    );
    return [];
  }

  logger.info(
    `[Handler:relationship] Found ${statements.length} statements in ${Date.now() - startTime}ms`,
  );

  return statements;
}

/**
 * Apply vector similarity reranking using batchScore
 * Embeds the query, scores episodes by cosine similarity, sorts by score
 */
async function applyVectorReranking(
  episodes: EpisodicNode[],
  query: string,
  maxEpisodes: number,
  threshold: number,
): Promise<RankedEpisode[]> {
  const startTime = Date.now();
  const queryEmbedding = await getEmbedding(query);

  if (!queryEmbedding || queryEmbedding.length === 0) {
    logger.debug(
      "[Reranking:vector] Failed to get query embedding, returning original order",
    );
    return episodes.slice(0, maxEpisodes);
  }

  const vectorProvider = ProviderFactory.getVectorProvider();
  const episodeUuids = episodes.map((ep) => ep.uuid);

  const scores = await vectorProvider.batchScore({
    vector: queryEmbedding,
    ids: episodeUuids,
    namespace: VECTOR_NAMESPACES.EPISODE,
  });

  // Attach scores and sort by similarity descending
  const scored = episodes
    .map((ep) => ({
      ...ep,
      relevanceScore: scores.get(ep.uuid) ?? 0,
    }))
    .filter((ep) => ep.relevanceScore >= threshold)
    .sort((a, b) => b.relevanceScore - a.relevanceScore)
    .slice(0, maxEpisodes);

  logger.info(
    `[Reranking:vector] ${episodes.length} → ${scored.length} episodes in ${Date.now() - startTime}ms ` +
      `(threshold ${threshold}, top: ${scored[0]?.relevanceScore?.toFixed(3) ?? "N/A"})`,
  );

  return scored;
}

/**
 * Apply episode reranking if enabled
 * Uses Cohere when available, falls back to vector similarity
 */
async function applyEpisodeReranking(
  episodes: EpisodicNode[],
  ctx: HandlerContext,
  options?: { threshold?: number },
): Promise<RankedEpisode[]> {
  const enableReranking = ctx.options.enableReranking !== false;
  const query = ctx.options.query;
  const maxEpisodes = ctx.options.maxEpisodes || 20;
  const RELEVANCE_THRESHOLD = options?.threshold ?? 0.1;

  if (!enableReranking || !query || episodes.length <= 1) {
    return episodes.slice(0, maxEpisodes);
  }

  // Use Cohere if API key is configured
  if (process.env.COHERE_API_KEY) {
    try {
      const episodesForRerank = episodes.map((ep) => ({
        episode: {
          uuid: ep.uuid,
          content: ep.content,
          originalContent: ep.originalContent || ep.content,
        },
      }));

      const reranked = await applyCohereEpisodeReranking(
        query,
        episodesForRerank,
        {
          limit: maxEpisodes,
          model: "rerank-v3.5",
        },
      );

      const rerankedEpisodes = reranked
        .filter((r: any) => r.cohereScore >= RELEVANCE_THRESHOLD)
        .map((r: any) => {
          const original = episodes.find((e) => e.uuid === r.episode.uuid)!;
          return {
            ...original,
            relevanceScore: r.cohereScore,
          };
        });

      logger.info(
        `[Reranking:cohere] ${episodes.length} → ${rerankedEpisodes.length} episodes (threshold ${RELEVANCE_THRESHOLD})`,
      );
      return rerankedEpisodes;
    } catch (error) {
      logger.debug(
        `[Reranking:cohere] Failed, falling back to vector reranking: ${error}`,
      );
    }
  }

  // Fallback: vector similarity reranking
  try {
    return await applyVectorReranking(
      episodes,
      query,
      maxEpisodes,
      RELEVANCE_THRESHOLD,
    );
  } catch (error) {
    logger.warn(`[Reranking:vector] Failed, using original order: ${error}`);
    return episodes.slice(0, maxEpisodes);
  }
}

/**
 * Apply statement reranking if enabled
 * Returns reranked statements filtered by relevance
 */
async function applyStatementReranking(
  statements: StatementNode[],
  ctx: HandlerContext,
  options?: { threshold?: number },
): Promise<StatementNode[]> {
  const enableReranking = ctx.options.enableReranking !== false;
  const query = ctx.options.query;
  const maxStatements = ctx.options.maxStatements || 50;
  const RELEVANCE_THRESHOLD = options?.threshold ?? 0.1;

  if (!enableReranking || !query || statements.length <= 1) {
    return statements.slice(0, maxStatements);
  }

  try {
    const reranked = await applyCohereStatementReranking(query, statements, {
      limit: maxStatements,
    });

    // Filter low-relevance statements
    const rerankedStatements = reranked
      .filter((s) => s.cohereScore >= RELEVANCE_THRESHOLD)
      .map(({ cohereScore, ...rest }) => rest); // Remove cohereScore from final output

    logger.info(
      `[Reranking] Reranked ${statements.length} statements to ${rerankedStatements.length} (threshold ${RELEVANCE_THRESHOLD})`,
    );
    return rerankedStatements as StatementNode[];
  } catch (error) {
    logger.debug(
      `[Reranking] Statement reranking failed, using original order: ${error}`,
    );
    return statements.slice(0, maxStatements);
  }
}

/**
 * Replace session episodes with compacted session documents from Document table
 * Groups episodes by sessionId, fetches compacts, replaces with highest-scored episode position
 */
async function replaceWithCompacts(
  episodes: RankedEpisode[],
  ctx: HandlerContext,
): Promise<RecallEpisode[]> {
  if (episodes.length === 0) return [];

  // Group episodes by sessionId
  const sessionGroups = new Map<
    string,
    {
      episodes: RankedEpisode[];
      highestScore: number;
      firstIndex: number;
    }
  >();

  episodes.forEach((ep, index) => {
    if (ep.sessionId && ep.type !== "DOCUMENT") {
      if (!sessionGroups.has(ep.sessionId)) {
        sessionGroups.set(ep.sessionId, {
          episodes: [],
          highestScore: ep.relevanceScore || 0,
          firstIndex: index,
        });
      }
      const group = sessionGroups.get(ep.sessionId)!;
      group.episodes.push(ep);
      if ((ep.relevanceScore || 0) > group.highestScore) {
        group.highestScore = ep.relevanceScore || 0;
      }
    }
  });

  logger.info(
    `[replaceWithCompacts] Found ${sessionGroups.size} sessions to check for compacts`,
  );

  // Fetch compacted session documents from Document table. If the caller
  // scoped the search by endUserIds, honor that when pulling compacts —
  // otherwise a compact stamped with a different counterparty could
  // sneak in for a session whose episodes matched the filter upstream.
  const endUserIds = ctx.options.endUserIds;
  const compactDocs = await prisma.document.findMany({
    where: {
      sessionId: { in: Array.from(sessionGroups.keys()) },
      workspaceId: ctx.workspaceId,
      type: "conversation", // Compacted sessions have type "conversation"
      deleted: null,
      ...(endUserIds && endUserIds.length > 0
        ? { endUserId: { in: endUserIds } }
        : {}),
    },
  });

  const compactMap = new Map(compactDocs.map((doc) => [doc.sessionId!, doc]));

  logger.info(
    `[replaceWithCompacts] Found ${compactMap.size} compacted session documents`,
  );

  // Build result: replace session episodes with compacts
  const result: RecallEpisode[] = [];
  const processedSessions = new Set<string>();

  for (let index = 0; index < episodes.length; index++) {
    const ep = episodes[index];
    const sessionId = ep.sessionId;
    const isDocument = ep.type === "DOCUMENT";

    // Session episode - replace with compact if available
    if (sessionId && !isDocument) {
      if (processedSessions.has(sessionId)) {
        continue; // Skip, already added compact
      }

      const compactDoc = compactMap.get(sessionId);
      const group = sessionGroups.get(sessionId)!;

      // Only replace with compact if there are > 2 episodes from this session
      if (compactDoc && group.episodes.length > 2) {
        // Collect unique labelIds from all episodes in this session
        const sessionLabelIds = Array.from(
          new Set(group.episodes.flatMap((ep) => ep.labelIds || [])),
        );

        result.push({
          uuid: compactDoc.id, // Use document ID as uuid
          content: compactDoc.content,
          createdAt: compactDoc.createdAt,
          labelIds: sessionLabelIds,
          isCompact: true,
          relevanceScore: group.highestScore,
        });
        processedSessions.add(sessionId);

        logger.debug(
          `[replaceWithCompacts] Replaced session ${sessionId.slice(0, 8)} with compact, score: ${group.highestScore.toFixed(3)}`,
        );
      } else {
        // No compact, keep episode
        result.push({
          uuid: ep.uuid,
          content: ep.originalContent || ep.content,
          createdAt: ep.createdAt,
          labelIds: ep.labelIds || [],
          relevanceScore: ep.relevanceScore,
        });
      }
    } else {
      // Document episode - keep as is
      result.push({
        uuid: ep.uuid,
        content: ep.originalContent || ep.content,
        createdAt: ep.createdAt,
        labelIds: ep.labelIds || [],
        isDocument,
        relevanceScore: ep.relevanceScore,
      });
    }
  }

  return result;
}

/**
 * Extract invalidated statements for the given episodes
 * Returns facts that have invalidAt set (no longer valid)
 */
async function extractInvalidatedFacts(
  episodes: EpisodicNode[],
  ctx: HandlerContext,
): Promise<RecallInvalidatedFact[]> {
  if (episodes.length === 0) return [];

  const graphProvider = ProviderFactory.getGraphProvider();
  const episodeUuids = episodes.map((ep) => ep.uuid);

  logger.info(
    `[extractInvalidatedFacts] Fetching invalidated statements for ${episodeUuids.length} episodes`,
  );

  // Get all statements for these episodes
  const invalidFacts = await graphProvider.getEpisodesInvalidFacts(
    episodeUuids,
    ctx.userId,
    ctx.workspaceId,
  );

  // Filter for invalidated statements only
  const invalidatedFacts = invalidFacts.map((stmt) => ({
    fact: stmt.fact,
    validAt: stmt.validAt,
    invalidAt: stmt.invalidAt,
    relevantScore: 0, // No score for invalidated facts
  }));

  logger.info(
    `[extractInvalidatedFacts] Found ${invalidatedFacts.length} invalidated facts`,
  );

  return invalidatedFacts;
}

/**
 * Normalize handler result to RecallResult format
 * Ensures consistent output regardless of which handler was used
 */
async function normalizeToRecallResult(
  handlerResult: any,
  ctx: HandlerContext,
): Promise<RecallResult> {
  // Extract episodes from various possible sources
  const rawEpisodes =
    handlerResult.episodes || handlerResult.episodesWithContent || [];

  // Step 1: Replace session episodes with compacts
  const episodes = await replaceWithCompacts(rawEpisodes, ctx);

  // Step 2: Extract invalidated facts for returned episodes
  const invalidatedFacts = await extractInvalidatedFacts(rawEpisodes, ctx);

  // Extract statements if present
  const statements: RecallResult["statements"] =
    handlerResult.statements?.map((s: any) => ({
      fact: s.fact,
      validAt: s.validAt,
      attributes: s.attributes || {},
      aspect: s.aspect,
    })) || [];

  // Extract entity if present (first entity for entity_lookup)
  const entity: RecallResult["entity"] = handlerResult.entities?.[0]
    ? {
        uuid: handlerResult.entities[0].uuid,
        name: handlerResult.entities[0].name,
        attributes: handlerResult.entities[0].attributes || {},
      }
    : null;

  return {
    episodes,
    invalidatedFacts,
    statements,
    entity,
  };
}

function shouldUseBroadRecallBackstop(ctx: HandlerContext): boolean {
  return (
    Boolean(ctx.options.query?.trim()) &&
    (ctx.options.enableBroadRecallBackstop ??
      env.MEMORY_SEARCH_V2_BROAD_RECALL_BACKSTOP)
  );
}

async function getBroadRecallBackstopEpisodes(
  ctx: HandlerContext,
): Promise<EpisodicNode[]> {
  if (!shouldUseBroadRecallBackstop(ctx)) {
    return [];
  }

  const query = ctx.options.query?.trim();
  if (!query) {
    return [];
  }

  const startedAt = Date.now();
  const limit = ctx.options.broadRecallBackstopLimit ?? 10;
  const source = ctx.options.source
    ? `${ctx.options.source}:search-v2-broad-recall-backstop`
    : "search-v2-broad-recall-backstop";

  try {
    const result = await broadRecallSearchService.search(
      query,
      ctx.userId,
      ctx.workspaceId,
      {
        structured: true,
        limit,
        skipEntityExpansion: true,
        useLLMValidation: false,
        skipRecallLog: true,
        tokenBudget: ctx.options.tokenBudget,
        endUserIds: ctx.options.endUserIds,
      },
      source,
    );

    if (typeof result === "string") {
      return [];
    }

    const episodes = result.episodes.map((episode) => ({
      uuid: episode.uuid,
      content: episode.content,
      originalContent: episode.content,
      metadata: {},
      source,
      createdAt: episode.createdAt,
      validAt: episode.createdAt,
      labelIds: episode.labelIds || [],
      sessionId: episode.uuid,
      type: episode.isDocument || episode.isCompact ? "DOCUMENT" : undefined,
      userId: ctx.userId,
      workspaceId: ctx.workspaceId,
    })) as EpisodicNode[];

    logger.info(
      `[SearchV2:broad-recall-backstop] Found ${episodes.length} candidates in ${Date.now() - startedAt}ms`,
    );
    return episodes;
  } catch (error) {
    logger.warn(
      `[SearchV2:broad-recall-backstop] Failed, continuing without backstop: ${error}`,
    );
    return [];
  }
}

async function augmentEpisodesWithBroadRecallBackstop(
  episodes: EpisodicNode[],
  ctx: HandlerContext,
): Promise<EpisodicNode[]> {
  const backstopEpisodes = await getBroadRecallBackstopEpisodes(ctx);
  if (backstopEpisodes.length === 0) {
    return episodes;
  }

  const byUuid = new Map(episodes.map((episode) => [episode.uuid, episode]));
  let added = 0;

  for (const episode of backstopEpisodes) {
    if (!byUuid.has(episode.uuid)) {
      byUuid.set(episode.uuid, episode);
      added += 1;
    }
  }

  logger.info(
    `[SearchV2:broad-recall-backstop] Added ${added}/${backstopEpisodes.length} candidates (${episodes.length} → ${byUuid.size})`,
  );
  return Array.from(byUuid.values());
}

/**
 * Handle temporal_facets - enumerate what exists in a time range without reading episode content
 * Runs topic, entity, and aspect queries in parallel based on requested facet dimensions
 */
export async function handleTemporalFacets(
  ctx: HandlerContext,
): Promise<RecallFacets> {
  const startTime = Date.now();
  const graphProvider = ProviderFactory.getGraphProvider();

  const { startTime: temporalStart, endTime: temporalEnd } =
    getTemporalDateRange(ctx);
  const effectiveStart =
    temporalStart || new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

  // Default to all dimensions if none specified
  const facetDimensions =
    ctx.routerOutput.facets?.length > 0
      ? ctx.routerOutput.facets
      : (["topics", "entities", "aspects"] as const);

  logger.debug(
    `[Handler:temporal_facets] Dimensions: [${facetDimensions.join(", ")}], ` +
      `Range: ${effectiveStart.toISOString()} - ${temporalEnd?.toISOString() || "now"}`,
  );

  const requestedAspects =
    ctx.routerOutput.aspects.length > 0 ? ctx.routerOutput.aspects : [];
  const requestedVoiceAspects = requestedAspects.filter((a) =>
    (
      ["Directive", "Preference", "Habit", "Belief", "Goal"] as string[]
    ).includes(a),
  ) as VoiceAspect[];
  const requestedGraphAspects = requestedAspects.filter(
    (a) =>
      !(
        ["Directive", "Preference", "Habit", "Belief", "Goal"] as string[]
      ).includes(a),
  ) as StatementAspect[];

  const [topicsRaw, entitiesRaw, aspectsRaw, voiceAspectsRaw] =
    await Promise.all([
      facetDimensions.includes("topics")
        ? graphProvider.getTopicsForFacets({
            userId: ctx.userId,
            workspaceId: ctx.workspaceId,
            endUserIds: ctx.options.endUserIds,
            startTime: effectiveStart,
            endTime: temporalEnd,
          })
        : Promise.resolve(null),
      facetDimensions.includes("entities")
        ? graphProvider.getEntitiesForFacets({
            userId: ctx.userId,
            workspaceId: ctx.workspaceId,
            endUserIds: ctx.options.endUserIds,
            startTime: effectiveStart,
            endTime: temporalEnd,
          })
        : Promise.resolve(null),
      facetDimensions.includes("aspects")
        ? graphProvider.getAspectsForFacets({
            userId: ctx.userId,
            workspaceId: ctx.workspaceId,
            endUserIds: ctx.options.endUserIds,
            startTime: effectiveStart,
            endTime: temporalEnd,
            aspects:
              requestedGraphAspects.length > 0
                ? requestedGraphAspects
                : undefined,
          })
        : Promise.resolve(null),
      facetDimensions.includes("aspects") && ctx.workspaceId
        ? getVoiceAspectsForTimeRange({
            userId: ctx.userId,
            workspaceId: ctx.workspaceId,
            startTime: effectiveStart,
            endTime: temporalEnd,
            aspects:
              requestedVoiceAspects.length > 0
                ? requestedVoiceAspects
                : undefined,
          })
        : Promise.resolve([]),
    ]);

  logger.debug(
    `[Handler:temporal_facets] Raw results — ` +
      `topics: ${topicsRaw?.length ?? "skipped"}, ` +
      `entities: ${entitiesRaw?.length ?? "skipped"}, ` +
      `graph aspects: ${aspectsRaw?.length ?? "skipped"}, voice aspects: ${voiceAspectsRaw?.length ?? "skipped"}`,
  );

  // Resolve label names for topics
  let topics: RecallTopicFacet[] | undefined;
  if (topicsRaw) {
    // A shared label's name can come from another end user's text
    const ownTopics = topicsRaw.filter((t) => !t.shared);
    const labelIds = ownTopics.map((t) => t.labelId);
    const labels = await prisma.label.findMany({
      where: { id: { in: labelIds } },
      select: { id: true, name: true },
    });
    const nameMap = new Map(labels.map((l) => [l.id, l.name]));
    topics = ownTopics.map((t) => ({
      labelId: t.labelId,
      labelName: nameMap.get(t.labelId) || t.labelId,
      episodeCount: t.episodeCount,
    }));
  }

  // Fetch compact sessions for top labels
  const MAX_COMPACT_LENGTH = 2000;
  const TOP_LABELS_COUNT = 10;
  let compactSessions: { labelName: string; content: string }[] = [];
  if (topics && topicsRaw && topicsRaw.length > 0) {
    const topLabelIds = [...topicsRaw]
      .sort((a, b) => b.episodeCount - a.episodeCount)
      .slice(0, TOP_LABELS_COUNT)
      .map((t) => t.labelId);

    const documents = await prisma.document.findMany({
      where: {
        workspaceId: ctx.workspaceId,
        type: "conversation",
        deleted: null,
        updatedAt: { gte: effectiveStart },
        labelIds: { hasSome: topLabelIds },
        ...(ctx.options.endUserIds && ctx.options.endUserIds.length > 0
          ? { endUserId: { in: ctx.options.endUserIds } }
          : {}),
      },
      select: { labelIds: true, content: true, updatedAt: true },
      orderBy: { updatedAt: "desc" },
    });

    const latestByLabel = new Map<string, string>();
    for (const doc of documents) {
      for (const lid of doc.labelIds) {
        if (topLabelIds.includes(lid) && !latestByLabel.has(lid)) {
          latestByLabel.set(lid, doc.content ?? "");
        }
      }
    }

    const labelNameMap = new Map(topics.map((t) => [t.labelId, t.labelName]));
    compactSessions = Array.from(latestByLabel.entries()).map(
      ([lid, content]) => ({
        labelName: labelNameMap.get(lid) ?? "Conversation",
        content:
          content.length > MAX_COMPACT_LENGTH
            ? content.slice(0, MAX_COMPACT_LENGTH) + "…"
            : content,
      }),
    );
  }

  // Compute aggregate stats
  const totalEpisodes =
    topicsRaw?.reduce((sum, t) => sum + t.episodeCount, 0) ?? 0;
  // Merge graph aspects + voice aspects into a single sorted list
  const mergedAspects = [
    ...(aspectsRaw ?? []),
    ...(voiceAspectsRaw ?? []).map((va) => ({
      aspect: va.aspect,
      statementCount: va.statementCount,
      statements: va.statements.map((s) => ({
        fact: s.fact,
        validAt: s.validAt,
        episodeUuid: s.episodeUuids[0] ?? "",
      })),
    })),
  ].sort((a, b) => b.statementCount - a.statementCount);

  const newFacts = mergedAspects.reduce((sum, a) => sum + a.statementCount, 0);
  const activeTopics = topicsRaw?.length ?? 0;

  logger.debug(
    `[Handler:temporal_facets] Done in ${Date.now() - startTime}ms. ` +
      `Topics: ${topics?.length ?? 0}, Entities: ${entitiesRaw?.length ?? 0}, Aspects: ${aspectsRaw?.length ?? 0}, ` +
      `CompactSessions: ${compactSessions.length}, TotalEpisodes: ${totalEpisodes}, NewFacts: ${newFacts}`,
  );

  return {
    topics,
    entities: entitiesRaw ?? undefined,
    aspects: mergedAspects.map((a) => ({
      aspect: a.aspect as StatementAspect,
      statementCount: a.statementCount,
      statements: a.statements.map((s) => ({
        fact: s.fact,
        validAt: new Date(s.validAt),
        episodeUuid: s.episodeUuid,
      })),
    })),
    compactSessions,
    stats: { totalEpisodes, newFacts, activeTopics },
    dateRange: { startTime: effectiveStart, endTime: temporalEnd },
  };
}

/**
 * Search voice aspects (Directive, Preference, Habit, Belief, Goal, Task) from
 * the Aspects Store using the query embedding. Runs on ANY episode-returning
 * query — voice aspects are complementary to episodes and useful even when the
 * router didn't tag a voice-aspect type. If the router DID name voice aspects,
 * filter to those; otherwise return the top matches across all voice aspects.
 */
async function searchVoiceAspectsForQuery(
  ctx: HandlerContext,
): Promise<RecallVoiceAspect[]> {
  const query = ctx.options.query;
  if (!query) return [];

  const queryEmbedding = await getEmbedding(query);
  if (!queryEmbedding || queryEmbedding.length === 0) return [];

  const results = await searchVoiceAspects({
    queryVector: queryEmbedding,
    userId: ctx.userId,
    workspaceId: ctx.workspaceId,
    limit: 10,
    threshold: 0.5,
  });

  // If the router picked voice aspects, honour that filter. Otherwise keep all.
  const voiceAspectSet = new Set(VOICE_ASPECTS as readonly string[]);
  const requestedVoiceAspects = ctx.routerOutput.aspects.filter((a) =>
    voiceAspectSet.has(a),
  );
  const filtered =
    requestedVoiceAspects.length > 0
      ? results.filter((r) =>
          requestedVoiceAspects.includes(r.aspect as StatementAspect),
        )
      : results;

  logger.info(
    `[VoiceAspects] Found ${filtered.length}/${results.length} voice aspects` +
      (requestedVoiceAspects.length > 0
        ? ` (filtered to [${requestedVoiceAspects.join(", ")}])`
        : ""),
  );

  return filtered.map((r) => ({
    uuid: r.uuid,
    fact: r.fact,
    aspect: r.aspect,
    score: r.score,
  }));
}

/**
 * Route to appropriate handler based on query type
 * Applies reranking and normalization for episode-returning handlers
 */
export async function routeToHandler(
  ctx: HandlerContext,
): Promise<RecallResult> {
  const { queryType } = ctx.routerOutput;

  switch (queryType) {
    case "entity_lookup": {
      const result = await handleEntityLookup(ctx);

      // No entities found
      if (result === null) {
        return await normalizeToRecallResult({}, ctx);
      }

      // Attribute mode - return entity only
      if (result.mode === "attribute") {
        return await normalizeToRecallResult(
          {
            entities: result.entities,
            entity: result.entities[0],
          },
          ctx,
        );
      }

      // Broad mode - return episodes with entity + voice aspects in parallel
      const [augmentedEpisodes, voiceAspects] = await Promise.all([
        augmentEpisodesWithBroadRecallBackstop(result.episodes, ctx),
        searchVoiceAspectsForQuery(ctx),
      ]);
      const rerankedEpisodes = await applyEpisodeReranking(
        augmentedEpisodes,
        ctx,
      );
      const broadResult = await normalizeToRecallResult(
        {
          episodes: rerankedEpisodes,
          entities: result.entities,
          entity: result.entities[0],
        },
        ctx,
      );
      if (voiceAspects.length > 0) {
        broadResult.voiceAspects = voiceAspects;
      }
      return broadResult;
    }

    case "aspect_query": {
      // Run graph episode search and voice aspects search in parallel
      const [episodes, voiceAspects] = await Promise.all([
        handleAspectQuery(ctx),
        searchVoiceAspectsForQuery(ctx),
      ]);
      const augmentedEpisodes =
        await augmentEpisodesWithBroadRecallBackstop(episodes, ctx);
      const rerankedEpisodes = await applyEpisodeReranking(
        augmentedEpisodes,
        ctx,
      );
      const result = await normalizeToRecallResult(
        { episodes: rerankedEpisodes },
        ctx,
      );
      if (voiceAspects.length > 0) {
        result.voiceAspects = voiceAspects;
      }
      return result;
    }

    case "temporal": {
      const [episodes, voiceAspects] = await Promise.all([
        handleTemporal(ctx),
        searchVoiceAspectsForQuery(ctx),
      ]);
      // Only rerank when there's a topic focus — pure date-range queries have no semantic
      // content to score against, so sort by recency instead to avoid filtering valid results
      const hasTopic =
        ctx.routerOutput.entityHints.length > 0 ||
        ctx.routerOutput.selectedLabels.length > 0 ||
        ctx.routerOutput.aspects.length > 0;
      const augmentedEpisodes = hasTopic
        ? await augmentEpisodesWithBroadRecallBackstop(episodes, ctx)
        : episodes;
      const rerankedEpisodes = hasTopic
        ? await applyEpisodeReranking(augmentedEpisodes, ctx)
        : augmentedEpisodes
            .sort(
              (a, b) =>
                new Date(b.createdAt).getTime() -
                new Date(a.createdAt).getTime(),
            )
            .slice(0, ctx.options.maxEpisodes || 10);
      const temporalResult = await normalizeToRecallResult(
        { episodes: rerankedEpisodes },
        ctx,
      );
      if (voiceAspects.length > 0) {
        temporalResult.voiceAspects = voiceAspects;
      }
      return temporalResult;
    }

    case "temporal_facets": {
      const facets = await handleTemporalFacets(ctx);
      return {
        episodes: [],
        invalidatedFacts: [],
        statements: [],
        entity: null,
        facets,
      };
    }

    case "exploratory": {
      const [episodes, voiceAspects] = await Promise.all([
        handleExploratory(ctx),
        searchVoiceAspectsForQuery(ctx),
      ]);
      const augmentedEpisodes = await augmentEpisodesWithBroadRecallBackstop(
        episodes,
        ctx,
      );
      const rerankedEpisodes = await applyEpisodeReranking(
        augmentedEpisodes,
        ctx,
        {
          threshold: 0.2,
        },
      );
      const exploratoryResult = await normalizeToRecallResult(
        { episodes: rerankedEpisodes },
        ctx,
      );
      if (voiceAspects.length > 0) {
        exploratoryResult.voiceAspects = voiceAspects;
      }
      return exploratoryResult;
    }

    case "relationship": {
      const statements = await handleRelationship(ctx);
      const rerankedStatements = await applyStatementReranking(statements, ctx);
      return await normalizeToRecallResult(
        { statements: rerankedStatements },
        ctx,
      );
    }

    default: {
      logger.debug(
        `[Handler] Unknown query type: ${queryType}, using aspect_query`,
      );
      const [episodes, voiceAspects] = await Promise.all([
        handleAspectQuery(ctx),
        searchVoiceAspectsForQuery(ctx),
      ]);
      const augmentedEpisodes =
        await augmentEpisodesWithBroadRecallBackstop(episodes, ctx);
      const rerankedEpisodes = await applyEpisodeReranking(
        augmentedEpisodes,
        ctx,
      );
      const result = await normalizeToRecallResult(
        { episodes: rerankedEpisodes },
        ctx,
      );
      if (voiceAspects.length > 0) {
        result.voiceAspects = voiceAspects;
      }
      return result;
    }
  }
}
