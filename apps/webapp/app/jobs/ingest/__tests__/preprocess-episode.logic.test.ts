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
    document: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      update: vi.fn(),
      upsert: vi.fn(),
    },
    ingestionQueue: { findFirst: vi.fn(), update: vi.fn() },
  },
}));
vi.mock("~/lib/ingest.server", () => ({ addToQueue: vi.fn() }));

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
import { addToQueue } from "~/lib/ingest.server";
import { updateDocumentContent } from "~/services/document.server";
import { saveEpisode } from "~/services/graphModels/episode";
import { getRecentEpisodes } from "~/services/vectorStorage.server";
import { processEpisodePreprocessing } from "../preprocess-episode.logic";

const END_USER_ID = "visitor:alice-abc123";
const OTHER_END_USER_ID = "visitor:bob-def456";

const LONG_TEXT = Array.from(
  { length: 60 },
  (_, i) =>
    `Paragraph ${i}. ${"Alice asked how the billing page works. ".repeat(12)}`,
).join("\n\n");

function preprocess(body: Record<string, unknown>) {
  return preprocessJob({
    episodeBody: "Alice prefers email.",
    referenceTime: "2026-01-01T00:00:00.000Z",
    metadata: {},
    source: "test",
    sessionId: "session-1",
    type: EpisodeType.CONVERSATION,
    ...body,
  });
}

async function preprocessJob(body: any) {
  const enqueueIngestEpisode = vi.fn();
  const result = await processEpisodePreprocessing(
    {
      body,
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

  describe("when the session has a stored document", () => {
    function storeDocument(
      endUserId: string | null,
      {
        type = "document",
        previousEndUserId = endUserId,
        hasContentChanged = true,
      } = {},
    ) {
      const document = { type, content: "Alice prefers email.", endUserId };
      vi.mocked(prisma.document.findUnique).mockResolvedValue(document as any);
      vi.mocked(prisma.document.findFirst).mockResolvedValue(document as any);
      analyzeVersionChanges.mockResolvedValue({
        isNewSession: false,
        newVersion: 2,
        hasContentChanged,
        document,
        previousVersionSessionId: "session-1",
      });
      vi.mocked(getRecentEpisodes).mockResolvedValue([
        {
          version: 1,
          chunkIndex: 0,
          content: "Alice prefers phone.",
          endUserId: previousEndUserId,
        },
      ] as any);

      return document;
    }

    const storedEndUserId = () =>
      vi.mocked(prisma.document.upsert).mock.lastCall?.[0].update.endUserId;

    it.each(["document", "conversation"])(
      "keeps it when a changed %s is about the same endUser",
      async (type) => {
        storeDocument(END_USER_ID, { type });

        const { saved, enqueued } = await preprocess({
          type: EpisodeType.DOCUMENT,
          endUserId: END_USER_ID,
        });

        expect(saved).toEqual([END_USER_ID]);
        expect(enqueued).toEqual([END_USER_ID]);
        expect(storedEndUserId()).toBe(END_USER_ID);
      },
    );

    it.each([
      ["document", END_USER_ID],
      ["document", null],
      ["conversation", END_USER_ID],
      ["conversation", null],
    ])(
      "leaves it unset when the stored %s has endUserId %s",
      async (type, endUserId) => {
        storeDocument(endUserId, { type });

        const { saved, enqueued } = await preprocess({
          type: EpisodeType.DOCUMENT,
          episodeBody: "Bob prefers phone.",
          endUserId: OTHER_END_USER_ID,
        });

        expect(saved).toEqual([undefined]);
        expect(enqueued).toEqual([undefined]);
        expect(storedEndUserId()).toBeNull();
      },
    );

    it("leaves it unset when the diff has another endUser's text", async () => {
      storeDocument(OTHER_END_USER_ID, { previousEndUserId: END_USER_ID });

      const { saved, enqueued } = await preprocess({
        type: EpisodeType.DOCUMENT,
        endUserId: OTHER_END_USER_ID,
      });

      expect(saved).toEqual([undefined]);
      expect(enqueued).toEqual([undefined]);
      expect(storedEndUserId()).toBeNull();
    });

    it("keeps it when the document is saved unchanged", async () => {
      storeDocument(END_USER_ID, { hasContentChanged: false });

      const { saved, enqueued } = await preprocess({
        type: EpisodeType.DOCUMENT,
        endUserId: END_USER_ID,
      });

      expect(saved).toEqual([END_USER_ID]);
      expect(enqueued).toEqual([END_USER_ID]);
      expect(storedEndUserId()).toBe(END_USER_ID);
    });

    it.each([
      ["keeps it", "unchanged", "Alice prefers email.", END_USER_ID],
      ["leaves it unset", "changed", "Bob prefers phone.", undefined],
    ])(
      "%s when updateDocumentContent queues %s text",
      async (_, change, content, expected) => {
        const document = storeDocument(END_USER_ID, {
          hasContentChanged: change === "changed",
        });
        vi.mocked(prisma.document.update).mockImplementation((async ({
          data,
        }: any) => Object.assign(document, data)) as any);
        vi.mocked(prisma.ingestionQueue.findFirst).mockResolvedValue(null);
        vi.mocked(addToQueue).mockResolvedValue({ id: "queue-1" } as any);

        await updateDocumentContent(
          {
            ...document,
            id: "document-1",
            sessionId: "session-1",
            source: "test",
          } as any,
          content,
          "user-1",
          "workspace-1",
        );
        expect(addToQueue).toHaveBeenCalledOnce();
        const { saved, enqueued } = await preprocessJob(
          vi.mocked(addToQueue).mock.calls[0][0],
        );

        expect(saved).toEqual([expected]);
        expect(enqueued).toEqual([expected]);
        expect(storedEndUserId()).toBe(expected ?? null);
      },
    );

    it("stays unset once two endUsers have sent the document", async () => {
      let stored: any = null;
      vi.mocked(prisma.document.findUnique).mockImplementation(
        (async () => stored) as any,
      );
      vi.mocked(prisma.document.upsert).mockImplementation(
        (async ({ create, update }: any) =>
          (stored = stored ? { ...stored, ...update } : create)) as any,
      );

      for (const endUserId of [END_USER_ID, OTHER_END_USER_ID, END_USER_ID]) {
        await preprocess({ type: EpisodeType.DOCUMENT, endUserId });
      }

      expect(
        vi.mocked(saveEpisode).mock.calls.map(([e]) => e.endUserId),
      ).toEqual([END_USER_ID, undefined, undefined]);
    });
  });

  it.each([EpisodeType.CONVERSATION, EpisodeType.DOCUMENT])(
    "leaves it unset on a %s when the caller sends none",
    async (type) => {
      const { saved, enqueued } = await preprocess({ type });

      expect(saved).toEqual([undefined]);
      expect(enqueued).toEqual([undefined]);
    },
  );

  it.each([EpisodeType.CONVERSATION, EpisodeType.DOCUMENT])(
    "treats an empty string on a %s as unset",
    async (type) => {
      const { saved, enqueued } = await preprocess({ type, endUserId: "" });

      expect(saved).toEqual([undefined]);
      expect(enqueued).toEqual([undefined]);
    },
  );
});
