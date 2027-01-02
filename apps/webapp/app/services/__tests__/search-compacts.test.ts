import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~/services/logger.service", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

vi.mock("~/env.server", () => ({ env: { RERANK_PROVIDER: "none" } }));
vi.mock("~/db.server", () => ({ prisma: {} }));
vi.mock("~/lib/model.server", () => ({ getEmbedding: vi.fn() }));
vi.mock("@core/providers", () => ({ ProviderFactory: {} }));

vi.mock("~/services/search/utils", () => ({
  performBfsSearch: vi.fn(),
  performBM25Search: vi.fn(),
  performVectorSearch: vi.fn(),
  performEpisodeGraphSearch: vi.fn(),
  performEpisodeVectorSearch: vi.fn(),
  extractEntitiesFromQuery: vi.fn(),
}));

vi.mock("~/services/search/rerank", () => ({
  applyEpisodeReranking: vi.fn(async (_query: string, episodes: any[]) =>
    episodes.map((ep) => ({ ...ep, rerankScore: 1 })),
  ),
}));

vi.mock("~/services/graphModels/compactedSession", () => ({
  getCompactedSessionBySessionId: vi.fn(),
}));

import { getCompactedSessionBySessionId } from "~/services/graphModels/compactedSession";
import {
  performBM25Search,
  performEpisodeVectorSearch,
  performVectorSearch,
} from "~/services/search/utils";
import { SearchService } from "~/services/search.server";

const ALICE = "visitor:alice-abc123";

async function search(endUserIds?: string[]) {
  const service = new SearchService();
  vi.spyOn(service as any, "updateRecallCount").mockResolvedValue(undefined);

  const result = await service.search("billing", "user-1", "workspace-1", {
    endUserIds,
    structured: true,
    skipEntityExpansion: true,
    skipRecallLog: true,
  });

  return (result as { episodes: { content: string }[] }).episodes.map(
    (ep) => ep.content,
  );
}

describe("SearchService session compacts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(performBM25Search).mockResolvedValue([]);
    vi.mocked(performVectorSearch).mockResolvedValue([]);
    vi.mocked(performEpisodeVectorSearch).mockResolvedValue([
      {
        episode: {
          uuid: "episode-1",
          content: "Alice asked about billing.",
          originalContent: "Alice asked about billing.",
          sessionId: "session-1",
          createdAt: new Date("2026-01-01T00:00:00.000Z"),
          labelIds: [],
          endUserId: ALICE,
        },
        score: 1,
        statementCount: 0,
        topStatements: [],
        invalidatedStatements: [],
      },
    ] as any);
    vi.mocked(getCompactedSessionBySessionId).mockResolvedValue({
      uuid: "compact-1",
      summary: "Alice asked about billing. Bob asked for a refund.",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    } as any);
  });

  it("swaps a session's episodes for its compact", async () => {
    expect(await search()).toEqual([
      "Alice asked about billing. Bob asked for a refund.",
    ]);
  });

  it("keeps the matched episodes when scoped to an endUserId", async () => {
    expect(await search([ALICE])).toEqual(["Alice asked about billing."]);
  });
});
