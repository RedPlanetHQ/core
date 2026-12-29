import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~/db.server", () => ({
  prisma: {
    document: { update: vi.fn() },
    ingestionQueue: { findFirst: vi.fn(), update: vi.fn() },
  },
}));
vi.mock("~/lib/ingest.server", () => ({ addToQueue: vi.fn() }));

import { prisma } from "~/db.server";
import { addToQueue } from "~/lib/ingest.server";
import { updateDocumentContent } from "~/services/document.server";

const ALICE = "visitor:alice-abc123";
const TEXT = "Alice prefers email.";

async function edit(content: string, endUserId: string | null = ALICE) {
  await updateDocumentContent(
    {
      id: "document-1",
      sessionId: "session-1",
      source: "test",
      content: TEXT,
      endUserId,
    } as any,
    content,
    "user-1",
    "workspace-1",
  );

  return vi.mocked(prisma.document.update).mock.calls[0][0].data;
}

function storeQueuedJob() {
  vi.mocked(prisma.ingestionQueue.findFirst).mockResolvedValue({
    id: "queue-1",
    status: "PENDING",
    createdAt: new Date(),
    data: { episodeBody: TEXT, endUserId: ALICE },
  } as any);
}

describe("updateDocumentContent endUserId", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.ingestionQueue.findFirst).mockResolvedValue(null);
    vi.mocked(addToQueue).mockResolvedValue({ id: "queue-1" } as any);
  });

  it("clears it when the text changes", async () => {
    const content = "Bob prefers phone.";

    expect(await edit(content)).toEqual({ content, endUserId: null });
  });

  it("clears it when the text changes before the queued job runs", async () => {
    storeQueuedJob();
    const content = "Bob prefers phone.";

    expect(await edit(content)).toEqual({ content, endUserId: null });
    expect(addToQueue).not.toHaveBeenCalled();
  });

  it.each([ALICE, null])(
    "keeps %s when the text is unchanged",
    async (endUserId) => {
      expect(await edit(TEXT, endUserId)).toEqual({ content: TEXT, endUserId });
    },
  );

  it("passes it to a new job only when the text is unchanged", async () => {
    await edit(TEXT);
    await edit("Bob prefers phone.");

    const jobs = vi.mocked(addToQueue).mock.calls.map(([job]) => job.endUserId);
    expect(jobs).toEqual([ALICE, undefined]);
  });

  it("keeps it on the queued job only when the text is unchanged", async () => {
    storeQueuedJob();
    await edit(TEXT);
    await edit("Bob prefers phone.");

    const jobs = vi
      .mocked(prisma.ingestionQueue.update)
      .mock.calls.map(([{ data }]) => (data.data as any).endUserId);
    expect(jobs).toEqual([ALICE, undefined]);
  });
});
