import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~/services/logger.service", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

vi.mock("~/env.server", () => ({ env: {} }));
vi.mock("~/db.server", () => ({
  prisma: { label: { findMany: vi.fn() }, document: { findMany: vi.fn() } },
}));
vi.mock("~/lib/model.server", () => ({ getEmbedding: vi.fn() }));
vi.mock("@core/providers", () => ({
  ProviderFactory: { getGraphProvider: vi.fn() },
  VECTOR_NAMESPACES: {},
}));

vi.mock("~/services/search.server", () => ({ SearchService: vi.fn() }));
vi.mock("~/services/search/rerank", () => ({
  applyCohereEpisodeReranking: vi.fn(),
}));
vi.mock("~/services/search-v2/router", () => ({ getMatchedLabelIds: vi.fn() }));
vi.mock("~/services/aspectStore.server", () => ({
  searchVoiceAspects: vi.fn(),
  getVoiceAspectsForTimeRange: vi.fn(),
}));

import { ProviderFactory } from "@core/providers";
import { prisma } from "~/db.server";
import { handleTemporalFacets } from "~/services/search-v2/handlers";

const ALICE = "visitor:alice-abc123";
const SUMMARY = "Alice asked about a refund";

const names: Record<string, string> = {
  "label-1": "Billing",
  "label-2": "Bob's divorce",
};

const topic = (labelId: string, shared: boolean) => ({
  labelId,
  episodeCount: 5,
  shared,
});

async function facets(
  topics: ReturnType<typeof topic>[],
  endUserIds?: string[],
) {
  vi.mocked(ProviderFactory.getGraphProvider).mockReturnValue({
    getTopicsForFacets: vi.fn().mockResolvedValue(topics),
  } as any);
  vi.mocked(prisma.document.findMany).mockResolvedValue([
    { labelIds: topics.map((t) => t.labelId), content: SUMMARY },
  ] as any);

  return handleTemporalFacets({
    userId: "user-1",
    workspaceId: "workspace-1",
    options: { endUserIds },
    routerOutput: {
      facets: ["topics"],
      aspects: [],
      temporal: { type: "all" },
    },
  } as any);
}

describe("handleTemporalFacets", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.label.findMany).mockImplementation((async (args: any) =>
      args.where.id.in.map((id: string) => ({ id, name: names[id] }))) as any);
  });

  it("keeps the summary and counts when every label is shared", async () => {
    const result = await facets([topic("label-2", true)], [ALICE]);

    expect(result.topics).toEqual([]);
    expect(result.compactSessions).toEqual([
      { labelName: "Conversation", content: SUMMARY },
    ]);
    expect(result.stats?.totalEpisodes).toBe(5);
    expect(result.stats?.activeTopics).toBe(1);
    expect(JSON.stringify(result)).not.toMatch(/divorce|label-2/);
  });

  it("only names the labels that are not shared", async () => {
    const result = await facets(
      [topic("label-1", false), topic("label-2", true)],
      [ALICE],
    );

    expect(result.topics?.map((t) => t.labelName)).toEqual(["Billing"]);
    expect(result.compactSessions?.map((s) => s.labelName)).toEqual([
      "Billing",
      "Conversation",
    ]);
    expect(result.stats?.totalEpisodes).toBe(10);
    expect(JSON.stringify(result)).not.toMatch(/divorce|label-2/);
  });

  it("names every label without an end user filter", async () => {
    const result = await facets([
      topic("label-1", false),
      topic("label-2", false),
    ]);

    expect(result.topics?.map((t) => t.labelName)).toEqual([
      "Billing",
      "Bob's divorce",
    ]);
    expect(result.compactSessions?.map((s) => s.labelName)).toEqual([
      "Billing",
      "Bob's divorce",
    ]);
    expect(result.stats?.totalEpisodes).toBe(10);
  });
});
