import { beforeEach, describe, expect, it, vi } from "vitest";
import { EpisodeType } from "@core/types";

vi.mock("~/services/logger.service", () => ({
  logger: { info: vi.fn(), log: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("~/lib/model.server", () => ({
  getEmbedding: vi.fn(async () => [0]),
  makeModelCall: vi.fn(),
  makeStructuredModelCall: vi.fn(),
}));

vi.mock("~/services/graphModels/episode", () => ({
  getEpisode: vi.fn(),
  saveEpisode: vi.fn(),
  searchEpisodesByEmbedding: vi.fn(),
}));

vi.mock("~/services/graphModels/statement", () => ({
  saveTriple: vi.fn(),
  searchStatementsByEmbedding: vi.fn(async () => []),
}));

vi.mock("~/services/vectorStorage.server", () => ({
  storeEpisodeEmbedding: vi.fn(),
  batchStoreEntityEmbeddings: vi.fn(),
  batchStoreStatementEmbeddings: vi.fn(),
  getRecentEpisodes: vi.fn(),
}));

vi.mock("~/services/aspectStore.server", () => ({ saveVoiceAspects: vi.fn() }));

import { makeModelCall } from "~/lib/model.server";
import { searchEpisodesByEmbedding } from "~/services/graphModels/episode";
import { KnowledgeGraphService } from "~/services/knowledgeGraph.server";
import { getRecentEpisodes } from "~/services/vectorStorage.server";

const ALICE = "visitor:alice-abc123";
const BOB = "visitor:bob-def456";

const episode = (content: string, endUserId: string | null) => ({
  content,
  originalContent: content,
  endUserId,
  chunkIndex: 0,
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  validAt: new Date("2026-01-01T00:00:00.000Z"),
});

// Ingests one episode and returns the prompt that writes its stored content.
async function normalizationPrompt(type: EpisodeType, endUserId?: string) {
  await new KnowledgeGraphService().addEpisode(
    {
      episodeBody: "What about the invoice?",
      originalEpisodeBody: "What about the invoice?",
      referenceTime: new Date("2026-01-02T00:00:00.000Z"),
      source: "test",
      userId: "user-1",
      workspaceId: "workspace-1",
      sessionId: "session-1",
      version: 2,
      type,
      endUserId,
    } as any,
    { ingestionRule: { findMany: vi.fn(async () => []) } } as any,
  );

  expect(makeModelCall).toHaveBeenCalledTimes(1);
  return JSON.stringify(vi.mocked(makeModelCall).mock.calls[0][1]);
}

describe.each([EpisodeType.CONVERSATION, EpisodeType.DOCUMENT])(
  "KnowledgeGraphService context for a %s",
  (type) => {
    beforeEach(() => {
      vi.clearAllMocks();
      vi.mocked(makeModelCall).mockImplementation((async (
        _stream: boolean,
        _messages: unknown,
        onFinish: (text: string) => void,
      ) => onFinish("<output>NOTHING_TO_REMEMBER</output>")) as any);
      vi.mocked(getRecentEpisodes).mockResolvedValue([
        episode("recent-alice", ALICE),
        episode("recent-bob", BOB),
        episode("recent-untagged", null),
      ] as any);
      vi.mocked(searchEpisodesByEmbedding).mockResolvedValue([
        episode("related-alice", ALICE),
        episode("related-bob", BOB),
        episode("related-untagged", null),
      ] as any);
    });

    it("only uses context about the episode's endUserId", async () => {
      const prompt = await normalizationPrompt(type, ALICE);

      expect(prompt).toContain("recent-alice");
      expect(prompt).toContain("related-alice");
      expect(prompt).not.toMatch(/(recent|related)-(bob|untagged)/);
    });

    it("uses all context when the episode has no endUserId", async () => {
      const prompt = await normalizationPrompt(type);

      for (const name of ["alice", "bob", "untagged"]) {
        expect(prompt).toContain(`recent-${name}`);
        expect(prompt).toContain(`related-${name}`);
      }
    });
  },
);
