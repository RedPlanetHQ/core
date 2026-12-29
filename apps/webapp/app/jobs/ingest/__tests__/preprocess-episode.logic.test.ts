import { beforeEach, describe, expect, it, vi } from "vitest";
import { EpisodeType } from "@core/types";

const { analyzeVersionChanges } = vi.hoisted(() => ({
  analyzeVersionChanges: vi.fn(),
}));

vi.mock("~/services/logger.service", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

vi.mock("~/db.server", () => ({
  prisma: {
    document: { findUnique: vi.fn(), findFirst: vi.fn(), upsert: vi.fn() },
    ingestionQueue: { update: vi.fn() },
  },
}));

vi.mock("~/services/episodeVersioning.server", () => ({
  EpisodeVersioningService: class {
    analyzeVersionChanges = analyzeVersionChanges;
  },
}));

vi.mock("~/services/graphModels/episode", () => ({ saveEpisode: vi.fn() }));
vi.mock("~/services/vectorStorage.server", () => ({
  getRecentEpisodes: vi.fn(),
}));

// Pulled in by ingest-episode.logic, not used by preprocessing.
vi.mock("~/services/knowledgeGraph.server", () => ({
  KnowledgeGraphService: vi.fn(),
}));
vi.mock("~/services/byok.server", () => ({ isWorkspaceBYOK: vi.fn() }));
vi.mock("~/jobs/credit_utils", () => ({ refundCredits: vi.fn() }));

import { prisma } from "~/db.server";
import { saveEpisode } from "~/services/graphModels/episode";
import { getRecentEpisodes } from "~/services/vectorStorage.server";
import { processEpisodePreprocessing } from "../preprocess-episode.logic";

const END_USER_ID = "visitor:alice-abc123";

const LONG_TEXT = Array.from(
  { length: 60 },
  (_, i) =>
    `Paragraph ${i}. ${"Alice asked how the billing page works. ".repeat(12)}`,
).join("\n\n");

async function preprocess(body: Record<string, unknown>) {
  const enqueueIngestEpisode = vi.fn();
  const result = await processEpisodePreprocessing(
    {
      body: {
        episodeBody: "Alice prefers email.",
        referenceTime: "2026-01-01T00:00:00.000Z",
        metadata: {},
        source: "test",
        sessionId: "session-1",
        type: EpisodeType.CONVERSATION,
        ...body,
      },
      userId: "user-1",
      workspaceId: "workspace-1",
      queueId: "queue-1",
    },
    enqueueIngestEpisode,
  );

  expect(result.error).toBeUndefined();

  return {
    saved: vi.mocked(saveEpisode).mock.calls.map(([e]) => e.endUserId),
    enqueued: enqueueIngestEpisode.mock.calls.map(([p]) => p.body.endUserId),
  };
}

describe("processEpisodePreprocessing endUserId", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.document.findUnique).mockResolvedValue(null);
    vi.mocked(prisma.document.upsert).mockResolvedValue({
      id: "document-1",
    } as any);
    vi.mocked(getRecentEpisodes).mockResolvedValue([]);
    analyzeVersionChanges.mockResolvedValue({
      isNewSession: true,
      newVersion: 1,
      hasContentChanged: true,
      document: null,
      previousVersionSessionId: null,
    });
  });

  it("keeps it on a single-chunk conversation", async () => {
    const { saved, enqueued } = await preprocess({ endUserId: END_USER_ID });

    expect(saved).toEqual([END_USER_ID]);
    expect(enqueued).toEqual([END_USER_ID]);
  });

  it.each([EpisodeType.CONVERSATION, EpisodeType.DOCUMENT])(
    "keeps it on every chunk of a long %s",
    async (type) => {
      const { saved, enqueued } = await preprocess({
        type,
        episodeBody: LONG_TEXT,
        endUserId: END_USER_ID,
      });

      expect(saved.length).toBeGreaterThan(1);
      expect(saved.every((id) => id === END_USER_ID)).toBe(true);
      expect(enqueued).toEqual(saved);
    },
  );

  it("keeps it when an existing document changes", async () => {
    analyzeVersionChanges.mockResolvedValue({
      isNewSession: false,
      newVersion: 2,
      hasContentChanged: true,
      document: { type: "document" },
      previousVersionSessionId: "session-1",
    });
    vi.mocked(getRecentEpisodes).mockResolvedValue([
      { version: 1, chunkIndex: 0, content: "Alice prefers phone." },
    ] as any);

    const { saved, enqueued } = await preprocess({
      type: EpisodeType.DOCUMENT,
      endUserId: END_USER_ID,
    });

    expect(saved).toEqual([END_USER_ID]);
    expect(enqueued).toEqual([END_USER_ID]);
  });

  it.each([EpisodeType.CONVERSATION, EpisodeType.DOCUMENT])(
    "leaves it unset on a %s when the caller sends none",
    async (type) => {
      const { saved, enqueued } = await preprocess({ type });

      expect(saved).toEqual([undefined]);
      expect(enqueued).toEqual([undefined]);
    },
  );
});
