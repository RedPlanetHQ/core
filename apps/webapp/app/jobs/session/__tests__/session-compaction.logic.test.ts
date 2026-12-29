import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~/services/logger.service", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

vi.mock("~/db.server", () => ({
  prisma: {
    document: { findFirst: vi.fn(), upsert: vi.fn() },
    ingestionQueue: { findMany: vi.fn() },
  },
}));

vi.mock("~/services/graphModels/compactedSession", () => ({
  getCompactedSessionBySessionId: vi.fn(),
  getSessionEpisodes: vi.fn(),
}));

vi.mock("~/lib/model.server", () => ({ makeModelCall: vi.fn() }));
vi.mock("~/lib/queue-adapter.server", () => ({ enqueueCase: vi.fn() }));
vi.mock("~/jobs/titles/title-generation.logic", () => ({
  processTitleGeneration: vi.fn(),
}));

import { prisma } from "~/db.server";
import { makeModelCall } from "~/lib/model.server";
import { getSessionEpisodes } from "~/services/graphModels/compactedSession";
import { processSessionCompaction } from "../session-compaction.logic";

const ALICE = "visitor:alice-abc123";
const BOB = "visitor:bob-def456";

// The one Document row of the session, as the upsert leaves it.
let stored: Record<string, any> | null;

// Runs one compaction round over new episodes with these endUserIds and
// returns the endUserId left on the session's Document.
async function compact(...endUserIds: (string | undefined)[]) {
  vi.mocked(getSessionEpisodes).mockResolvedValueOnce(
    endUserIds.map((endUserId, i) => ({
      uuid: `episode-${i}`,
      originalContent: `Message ${i}`,
      source: "test",
      metadata: { title: "Billing" },
      labelIds: [],
      validAt: new Date("2026-01-01T00:00:00.000Z"),
      endUserId,
    })) as any,
  );

  const result = await processSessionCompaction({
    userId: "user-1",
    sessionId: "session-1",
    source: "test",
    workspaceId: "workspace-1",
  });

  expect(result.success).toBe(true);

  return stored?.endUserId;
}

describe("processSessionCompaction endUserId", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stored = null;

    vi.mocked(prisma.ingestionQueue.findMany).mockResolvedValue([]);
    vi.mocked(prisma.document.findFirst).mockImplementation(
      (async () => stored) as any,
    );
    vi.mocked(prisma.document.upsert).mockImplementation((async ({
      create,
      update,
    }: any) => {
      // Like Prisma, an update leaves undefined fields as they were.
      const data = Object.entries(stored ? update : create).filter(
        ([, value]) => value !== undefined,
      );
      stored = { id: "document-1", ...stored, ...Object.fromEntries(data) };
      return stored;
    }) as any);
    vi.mocked(makeModelCall).mockImplementation((async (
      _stream: boolean,
      _messages: unknown,
      onFinish: (text: string) => void,
    ) => onFinish("<output>Summary</output>")) as any);
  });

  it("tags the summary when every episode is about the same person", async () => {
    expect(await compact(ALICE, ALICE)).toBe(ALICE);
  });

  it("keeps the tag when later episodes are about the same person", async () => {
    expect(await compact(ALICE)).toBe(ALICE);
    expect(await compact(ALICE)).toBe(ALICE);
  });

  it("leaves it unset when one batch is about two people", async () => {
    expect(await compact(ALICE, BOB)).toBeNull();
  });

  it("unsets it when a later episode is about someone else", async () => {
    expect(await compact(ALICE)).toBe(ALICE);
    expect(await compact(BOB)).toBeNull();
  });

  it("stays unset once the summary is mixed", async () => {
    await compact(ALICE, BOB);

    expect(await compact(ALICE)).toBeNull();
    expect(await compact(ALICE)).toBeNull();
  });

  it("leaves it unset when no episode has one", async () => {
    expect(await compact(undefined, undefined)).toBeNull();
  });

  it("leaves it unset when only some episodes have one", async () => {
    expect(await compact(ALICE, undefined)).toBeNull();
  });

  // Nothing says whose text the earlier summary holds, so it can't be Alice's.
  it("does not tag an untagged summary later", async () => {
    await compact(undefined);

    expect(await compact(ALICE)).toBeNull();
  });
});
