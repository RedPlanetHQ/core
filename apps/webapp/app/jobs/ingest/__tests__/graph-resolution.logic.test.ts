import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~/services/logger.service", () => ({
  logger: { info: vi.fn(), log: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("~/db.server", () => ({
  prisma: {
    ingestionQueue: { findUnique: vi.fn(async () => null), update: vi.fn() },
  },
}));

vi.mock("~/lib/model.server", () => ({ makeModelCall: vi.fn() }));

vi.mock("~/services/graphModels/entity", () => ({
  deduplicateEntitiesByName: vi.fn(async () => ({
    count: 0,
    deletedUuids: [],
  })),
  deleteOrphanedEntities: vi.fn(async () => ({ count: 0, deletedUuids: [] })),
  findSimilarEntities: vi.fn(async () => []),
  mergeEntities: vi.fn(),
}));

vi.mock("~/services/graphModels/statement", () => ({
  deleteStatements: vi.fn(),
  findContradictoryStatementsBatch: vi.fn(),
  findSimilarStatements: vi.fn(async () => []),
  findStatementsWithSameSubjectObjectBatch: vi.fn(async () => new Map()),
  getEndUserIdsForStatements: vi.fn(),
  getStatements: vi.fn(),
  invalidateStatements: vi.fn(),
}));

vi.mock("~/services/graphModels/episode", () => ({
  getEpisode: vi.fn(),
  getEpisodeStatements: vi.fn(async () => []),
  getSessionEpisodes: vi.fn(async () => []),
  getTriplesForEpisode: vi.fn(),
  moveAllProvenanceToStatement: vi.fn(async () => 1),
}));

vi.mock("~/services/vectorStorage.server", () => ({
  batchGetEntityEmbeddings: vi.fn(async () => new Map()),
  batchGetStatementEmbeddings: vi.fn(async () => new Map()),
  batchDeleteEntityEmbeddings: vi.fn(),
  batchDeleteStatementEmbeddings: vi.fn(),
}));

vi.mock("~/services/byok.server", () => ({ isWorkspaceBYOK: vi.fn() }));
vi.mock("~/jobs/credit_utils", () => ({ reconcileCredits: vi.fn() }));
vi.mock("~/jobs/contacts/contact-sync.logic", () => ({
  syncContactForEntity: vi.fn(),
}));
vi.mock("../aspect-resolution.logic", () => ({
  processAspectResolution: vi.fn(async () => ({})),
}));
vi.mock("~/services/town-webhook.server", () => ({ sendTownEvent: vi.fn() }));
vi.mock("~/services/town-webhook-payload.server", () => ({
  buildTopicsForLabels: vi.fn(),
  getIdentityAspectsForEpisode: vi.fn(),
  getSummaryForSession: vi.fn(),
}));

import { processGraphResolution } from "~/jobs/ingest/graph-resolution.logic";
import { makeModelCall } from "~/lib/model.server";
import {
  getEpisode,
  getTriplesForEpisode,
  moveAllProvenanceToStatement,
} from "~/services/graphModels/episode";
import {
  deleteStatements,
  findContradictoryStatementsBatch,
  getEndUserIdsForStatements,
  getStatements,
  invalidateStatements,
} from "~/services/graphModels/statement";

const ALICE = "visitor:alice-abc123";
const BOB = "visitor:bob-def456";
const CAROL = "visitor:carol-ghi789";

const entity = (uuid: string) => ({ uuid, name: uuid, type: null });

// Resolves an episode whose only fact the model answers with `verdict`. The
// fact it matches is linked to one episode for each of `linkedEndUserIds`.
async function resolve(
  endUserId: string | undefined,
  linkedEndUserIds: (string | null)[],
  verdict: object = { isDuplicate: true, duplicateId: "existing" },
) {
  const existing = { uuid: "existing", fact: "The invoice is due Friday" };

  vi.mocked(getEpisode).mockResolvedValue({
    uuid: "episode-1",
    userId: "user-1",
    content: "The invoice is due on Friday",
    validAt: new Date("2026-01-01T00:00:00.000Z"),
    endUserId,
  } as any);
  vi.mocked(getTriplesForEpisode).mockResolvedValue([
    {
      statement: { uuid: "new", fact: "The invoice is due on Friday" },
      subject: entity("invoice"),
      predicate: entity("due"),
      object: entity("friday"),
      provenance: { uuid: "episode-1", userId: "user-1" },
    },
  ] as any);
  vi.mocked(findContradictoryStatementsBatch).mockResolvedValue(
    new Map([["invoice_due", [existing]]]) as any,
  );
  vi.mocked(getStatements).mockResolvedValue([existing] as any);
  vi.mocked(getEndUserIdsForStatements).mockResolvedValue(
    new Map(linkedEndUserIds.length ? [["existing", linkedEndUserIds]] : []),
  );
  vi.mocked(makeModelCall).mockImplementation(async (_stream, _msgs, done) => {
    const output = JSON.stringify([{ statementId: "new", ...verdict }]);
    done(`<output>${output}</output>`, "test-model");
    return "";
  });

  const result = await processGraphResolution({
    episodeUuid: "episode-1",
    userId: "user-1",
    workspaceId: "workspace-1",
  });
  expect(result.error).toBeUndefined();
}

function expectMerged() {
  expect(moveAllProvenanceToStatement).toHaveBeenCalledExactlyOnceWith(
    "new",
    "existing",
    "user-1",
    "workspace-1",
  );
  expect(deleteStatements).toHaveBeenCalledTimes(1);
}

function expectKept() {
  expect(moveAllProvenanceToStatement).not.toHaveBeenCalled();
  expect(deleteStatements).not.toHaveBeenCalled();
}

describe("processGraphResolution duplicate facts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("keeps the fact when another end user stated it first", async () => {
    await resolve(BOB, [ALICE]);
    expectKept();
  });

  it("merges a fact the same end user states twice", async () => {
    await resolve(ALICE, [ALICE]);
    expectMerged();
  });

  it("keeps the fact when several end users share the existing one", async () => {
    await resolve(CAROL, [CAROL, ALICE, BOB]);
    expectKept();
  });

  it("keeps the fact when an episode without an endUserId shares it", async () => {
    await resolve(ALICE, [ALICE, null]);
    expectKept();
  });

  it("keeps the fact when the existing one has no episode", async () => {
    await resolve(ALICE, []);
    expectKept();
  });

  it("merges the fact of an episode without an endUserId", async () => {
    await resolve(undefined, [ALICE]);
    expectMerged();
  });

  it("still invalidates a fact that another end user contradicts", async () => {
    await resolve(BOB, [ALICE], {
      isDuplicate: false,
      contradictions: ["existing"],
    });
    expectKept();
    expect(invalidateStatements).toHaveBeenCalledWith(
      expect.objectContaining({ statementIds: ["existing"] }),
    );
  });
});
