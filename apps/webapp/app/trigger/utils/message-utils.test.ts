import { beforeEach, expect, it, vi } from "vitest";
import { processCase } from "~/jobs/case/case.logic";
import { createActivities } from "./message-utils";

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  createMany: vi.fn(),
  findMany: vi.fn(),
  update: vi.fn(),
  claim: vi.fn(),
  add: vi.fn(),
  runAgent: vi.fn(),
  credits: vi.fn(),
  autoActivityRead: true,
  conversation: vi.fn(),
  env: { TRIGGER_SECRET_KEY: "configured" as string | undefined },
  triggerWebhookDelivery: vi.fn(),
}));

vi.mock("~/db.server", () => ({
  prisma: {
    activity: {
      create: mocks.create,
      createMany: mocks.createMany,
      findMany: mocks.findMany,
      update: mocks.update,
      updateMany: mocks.claim,
    },
    integrationAccount: {
      findUnique: vi.fn(async () => ({
        accountId: "fathom-account",
        workspaceId: "workspace",
        integratedById: "user",
        settings: { autoActivityRead: mocks.autoActivityRead },
        integrationDefinition: { slug: "fathom" },
      })),
    },
    user: {
      findUnique: vi.fn(async () => ({ email: "user@example.com" })),
    },
  },
}));
vi.mock("~/env.server", () => ({ env: mocks.env }));
vi.mock("~/bullmq/queues", () => ({ caseQueue: { add: mocks.add } }));
vi.mock("~/services/agent/context/decision-context", () => ({
  buildDecisionContext: async () => ({}),
  getOrCreateAsyncConversation: mocks.conversation,
}));
vi.mock("~/models/workspace.server", () => ({
  getWorkspacePersona: async () => null,
}));
vi.mock("~/services/personalAccessToken.server", () => ({
  getOrCreatePersonalAccessToken: async () => ({ token: "test" }),
}));
vi.mock("@redplanethq/sdk", () => ({ CoreClient: class {} }));
vi.mock("~/services/agent/orchestrator-tools.http", () => ({
  HttpOrchestratorTools: class {},
}));
vi.mock("~/services/agent/message-processor", () => ({
  processInboundMessage: mocks.runAgent,
}));
vi.mock("~/services/byok.server", () => ({
  isWorkspaceBYOK: async () => false,
}));
vi.mock("~/trigger/utils/utils", () => ({ hasCredits: mocks.credits }));
vi.mock("~/services/conversation.server", () => ({
  createConversation: vi.fn(),
}));
vi.mock("~/services/channel.server", () => ({
  getWorkspaceChannelContext: async () => ({
    resolveChannel: () => ({ channelType: "email" }),
  }),
}));
vi.mock("~/services/logger.service", () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));
vi.mock("../webhooks/webhook-delivery", () => ({
  triggerWebhookDelivery: mocks.triggerWebhookDelivery,
}));
vi.mock("@trigger.dev/sdk", () => ({
  logger: { debug: vi.fn(), error: vi.fn() },
}));
vi.mock("./queue", () => ({ addToQueue: vi.fn() }));

interface ActivityRow {
  id: string;
  integrationAccountId: string;
  workspaceId: string;
  text: string;
  webhookDispatchPending: boolean;
  caseDispatchPending: boolean;
  caseDispatchLeaseUntil: Date | null;
  caseEffectsStartedAt: Date | null;
}

const stored = new Map<string, ActivityRow>();

beforeEach(() => {
  vi.resetAllMocks();
  stored.clear();
  mocks.env.TRIGGER_SECRET_KEY = "configured";
  mocks.autoActivityRead = true;
  mocks.credits.mockResolvedValue(true);
  mocks.conversation.mockResolvedValue("conversation");
  mocks.runAgent.mockResolvedValue({ responseText: "done" });
  mocks.add.mockImplementation(async (_name, payload, { jobId }) => {
    await processCase(payload);
    return { id: jobId };
  });
  mocks.claim.mockImplementation(async ({ where, data }) => {
    const row = stored.get(where.id);
    if (
      !row ||
      row.workspaceId !== where.workspaceId ||
      row.integrationAccountId !== where.integrationAccountId ||
      row.caseDispatchPending !== where.caseDispatchPending ||
      (where.caseEffectsStartedAt === null &&
        row.caseEffectsStartedAt !== null) ||
      (where.OR &&
        row.caseDispatchLeaseUntil &&
        row.caseDispatchLeaseUntil > where.OR[1].caseDispatchLeaseUntil.lte) ||
      (where.caseDispatchLeaseUntil instanceof Date &&
        row.caseDispatchLeaseUntil !== where.caseDispatchLeaseUntil) ||
      (where.caseDispatchLeaseUntil?.equals &&
        (row.caseDispatchLeaseUntil !== where.caseDispatchLeaseUntil.equals ||
          row.caseDispatchLeaseUntil! <= where.caseDispatchLeaseUntil.gt))
    ) {
      return { count: 0 };
    }
    Object.assign(row, data);
    return { count: 1 };
  });
  mocks.createMany.mockImplementation(
    async ({ data: [row], skipDuplicates }) => {
      expect(skipDuplicates).toBe(true);
      if (stored.has(row.id)) return { count: 0 };
      stored.set(row.id, {
        ...row,
        caseDispatchLeaseUntil: null,
        caseEffectsStartedAt: null,
      });
      return { count: 1 };
    },
  );
  mocks.findMany.mockImplementation(
    async ({ where: { integrationAccountId } }) =>
      [...stored.values()]
        .filter(
          (row) =>
            row.integrationAccountId === integrationAccountId &&
            (row.webhookDispatchPending || row.caseDispatchPending),
        )
        .map((row) => ({ ...row })),
  );
  mocks.update.mockImplementation(async ({ where: { id }, data }) => {
    const row = stored.get(id);
    expect(row).toBeDefined();
    Object.assign(row!, data);
  });
});

function meeting(id: string) {
  return {
    type: "activity" as const,
    data: {
      sourceActivityId: id,
      text: "Meeting notes " + id,
      sourceURL: "https://fathom.video/share/" + id,
    },
  };
}

const request = {
  integrationAccountId: "account-1",
  userId: "user",
  messages: [meeting("123")],
};

it("dispatches each stored recording once per integration account", async () => {
  expect(await createActivities(request)).toHaveLength(1);
  expect(await createActivities(request)).toEqual([]);
  expect(stored.size).toBe(1);
  expect(mocks.triggerWebhookDelivery).toHaveBeenCalledTimes(1);
  expect(mocks.add).toHaveBeenCalledTimes(1);
  const [activityId] = stored.keys();
  expect(mocks.add).toHaveBeenCalledWith(
    "case",
    expect.objectContaining({
      activityId,
      activitiesText: "Meeting notes 123",
    }),
    expect.objectContaining({ jobId: "case-recorded-activity-" + activityId }),
  );
  expect(mocks.triggerWebhookDelivery).toHaveBeenCalledWith(
    activityId,
    "workspace",
    { idempotencyKey: "activity-" + activityId },
  );

  expect(
    await createActivities({ ...request, integrationAccountId: "account-2" }),
  ).toHaveLength(1);
  expect(stored.size).toBe(2);
  expect(mocks.create).not.toHaveBeenCalled();
});

it("dispatches an earlier insert after a different activity failed to save", async () => {
  const originalInsert = mocks.createMany.getMockImplementation()!;
  mocks.createMany
    .mockImplementationOnce(originalInsert)
    .mockRejectedValueOnce(new Error("insert failed"));
  const batch = { ...request, messages: [meeting("123"), meeting("456")] };
  await expect(createActivities(batch)).rejects.toThrow("insert failed");
  expect(stored.size).toBe(1);
  expect(mocks.add).not.toHaveBeenCalled();

  expect(await createActivities(batch)).toHaveLength(1);
  expect(stored.size).toBe(2);
  expect(
    mocks.add.mock.calls.map(([, payload]) => payload.activitiesText),
  ).toEqual(["Meeting notes 123", "Meeting notes 456"]);
});

it("retries pending CASE work when the next scan has no new messages", async () => {
  mocks.add.mockRejectedValueOnce(new Error("queue unavailable"));
  await expect(createActivities(request)).rejects.toThrow("queue unavailable");
  expect(mocks.runAgent).not.toHaveBeenCalled();
  expect(mocks.triggerWebhookDelivery).toHaveBeenCalledTimes(1);

  expect(await createActivities({ ...request, messages: [] })).toEqual([]);
  expect(mocks.add).toHaveBeenCalledTimes(2);
  expect(mocks.add.mock.calls[0]?.[1]).toEqual(mocks.add.mock.calls[1]?.[1]);
  expect(mocks.triggerWebhookDelivery).toHaveBeenCalledTimes(1);
  expect(await createActivities(request)).toEqual([]);
  expect(mocks.add).toHaveBeenCalledTimes(2);
});

it("runs CASE and later activities even if the first webhook fails", async () => {
  mocks.triggerWebhookDelivery.mockRejectedValueOnce(new Error("trigger down"));
  const batch = { ...request, messages: [meeting("123"), meeting("456")] };
  await expect(createActivities(batch)).rejects.toThrow("trigger down");
  expect(mocks.triggerWebhookDelivery).toHaveBeenCalledTimes(2);
  expect(mocks.runAgent).toHaveBeenCalledTimes(2);
  expect([...stored.values()].map((row) => row.webhookDispatchPending)).toEqual(
    [true, false],
  );

  await createActivities({ ...request, messages: [] });
  expect(mocks.triggerWebhookDelivery).toHaveBeenCalledTimes(3);
  expect(mocks.triggerWebhookDelivery.mock.calls[0]).toEqual(
    mocks.triggerWebhookDelivery.mock.calls[2],
  );
  expect(mocks.add).toHaveBeenCalledTimes(2);
});

it("claims a recording only once across concurrent and post-pruning jobs", async () => {
  mocks.add.mockResolvedValue({ id: "queued" });
  await createActivities(request);
  const payload = mocks.add.mock.calls[0][1];
  expect(stored.get(payload.activityId)?.caseDispatchPending).toBe(true);
  await Promise.all([processCase(payload), processCase(payload)]);
  expect(mocks.runAgent).toHaveBeenCalledTimes(1);
  // A stale scan can submit the same payload after the BullMQ job ID expires.
  await processCase(payload);
  await createActivities(request);
  expect(mocks.runAgent).toHaveBeenCalledTimes(1);
  expect(mocks.add).toHaveBeenCalledTimes(1);
});

it("retries failed claims and scopes them to the activity's account and workspace", async () => {
  mocks.claim.mockRejectedValueOnce(new Error("database unavailable"));
  await createActivities(request);
  const payload = mocks.add.mock.calls[0][1];
  await processCase({ ...payload, workspaceId: "other-workspace" });
  await processCase({ ...payload, integrationAccountId: "other-account" });
  expect(mocks.runAgent).not.toHaveBeenCalled();
  await createActivities({ ...request, messages: [] });
  expect(mocks.runAgent).toHaveBeenCalledTimes(1);
});

it("keeps earlier webhook work pending while Trigger is unconfigured", async () => {
  mocks.triggerWebhookDelivery.mockRejectedValueOnce(new Error("trigger down"));
  await expect(createActivities(request)).rejects.toThrow("trigger down");
  mocks.env.TRIGGER_SECRET_KEY = undefined;
  await createActivities({ ...request, messages: [meeting("456")] });
  expect(mocks.triggerWebhookDelivery).toHaveBeenCalledTimes(1);
  expect([...stored.values()].map((row) => row.webhookDispatchPending)).toEqual(
    [true, false],
  );
  expect(mocks.runAgent).toHaveBeenCalledTimes(2);

  mocks.env.TRIGGER_SECRET_KEY = "restored";
  await createActivities({ ...request, messages: [] });
  expect(mocks.triggerWebhookDelivery).toHaveBeenCalledTimes(2);
  expect(mocks.runAgent).toHaveBeenCalledTimes(2);
});

it("keeps the batch path for activities without recording IDs", async () => {
  mocks.create.mockResolvedValue({ id: "legacy" });
  const activity = meeting("legacy");
  await createActivities({
    ...request,
    messages: [
      { ...activity, data: { ...activity.data, sourceActivityId: undefined } },
    ],
  });
  expect(mocks.runAgent).toHaveBeenCalledTimes(1);
  expect(mocks.claim).not.toHaveBeenCalled();
  expect(mocks.add.mock.calls[0][2]).not.toHaveProperty("removeOnComplete");
});

it("attempts both destinations for later recordings after a CASE enqueue fails", async () => {
  mocks.add.mockRejectedValueOnce(new Error("queue unavailable"));
  const batch = { ...request, messages: [meeting("123"), meeting("456")] };
  await expect(createActivities(batch)).rejects.toThrow("queue unavailable");
  expect(mocks.triggerWebhookDelivery).toHaveBeenCalledTimes(2);
  expect(mocks.runAgent).toHaveBeenCalledTimes(1);
  expect([...stored.values()].map((row) => row.caseDispatchPending)).toEqual([
    true,
    false,
  ]);

  await createActivities({ ...request, messages: [] });
  expect(mocks.runAgent).toHaveBeenCalledTimes(2);
  expect(mocks.triggerWebhookDelivery).toHaveBeenCalledTimes(2);
});

it("retries denied credits and thrown preflight errors before writing a conversation", async () => {
  mocks.credits
    .mockResolvedValueOnce(false)
    .mockRejectedValueOnce(new Error("credit check failed"));
  await createActivities(request);
  const [row] = stored.values();
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(row).toMatchObject({
      caseDispatchPending: true,
      caseDispatchLeaseUntil: null,
      caseEffectsStartedAt: null,
    });
    expect(mocks.conversation).not.toHaveBeenCalled();
    await createActivities({ ...request, messages: [] });
  }
  expect(mocks.runAgent).toHaveBeenCalledTimes(1);
  expect(mocks.conversation).toHaveBeenCalledTimes(1);
  expect(row.caseDispatchPending).toBe(false);
  expect(mocks.triggerWebhookDelivery).toHaveBeenCalledTimes(1);
});

it("recovers an abandoned preflight lease and fences the old worker", async () => {
  mocks.add.mockResolvedValue({ id: "queued" });
  await createActivities(request);
  const payload = mocks.add.mock.calls[0][1];
  const [row] = stored.values();
  let release!: (allowed: boolean) => void;
  mocks.credits.mockImplementationOnce(
    () =>
      new Promise<boolean>((resolve) => {
        release = resolve;
      }),
  );
  const oldWorker = processCase(payload);
  await vi.waitFor(() => expect(mocks.credits).toHaveBeenCalledOnce());
  expect(row.caseDispatchLeaseUntil).toBeInstanceOf(Date);
  await createActivities({ ...request, messages: [] });
  expect(mocks.add).toHaveBeenCalledTimes(1);
  row.caseDispatchLeaseUntil = new Date(0);
  await createActivities({ ...request, messages: [] });
  expect(mocks.add).toHaveBeenCalledTimes(2);
  await processCase(payload);
  release(true);
  expect((await oldWorker).success).toBe(false);
  expect(mocks.conversation).toHaveBeenCalledTimes(1);
  expect(mocks.runAgent).toHaveBeenCalledTimes(1);
  expect(row.caseDispatchPending).toBe(false);
});

it("retains failed work without repeating possible external actions", async () => {
  mocks.runAgent.mockRejectedValueOnce(
    new Error("agent lost connection after send"),
  );
  mocks.triggerWebhookDelivery.mockRejectedValueOnce(
    new Error("webhook unavailable"),
  );
  await expect(createActivities(request)).rejects.toThrow(
    "webhook unavailable",
  );
  const [row] = stored.values();
  expect(row.caseDispatchPending).toBe(true);
  expect(row.caseEffectsStartedAt).toBeInstanceOf(Date);
  await createActivities({ ...request, messages: [] });
  await processCase(mocks.add.mock.calls[0][1]);
  expect(mocks.triggerWebhookDelivery).toHaveBeenCalledTimes(2);
  expect(mocks.add).toHaveBeenCalledTimes(1);
  expect(mocks.conversation).toHaveBeenCalledTimes(1);
  expect(mocks.runAgent).toHaveBeenCalledTimes(1);
});

it("cancels a leased recording during preflight when automatic processing is disabled", async () => {
  mocks.add.mockResolvedValue({ id: "queued" });
  await createActivities(request);
  const payload = mocks.add.mock.calls[0][1];
  let release!: (allowed: boolean) => void;
  mocks.credits.mockImplementationOnce(
    () =>
      new Promise<boolean>((resolve) => {
        release = resolve;
      }),
  );
  const worker = processCase(payload);
  await vi.waitFor(() => expect(mocks.credits).toHaveBeenCalledOnce());
  mocks.autoActivityRead = false;
  await createActivities({ ...request, messages: [] });
  release(true);
  expect((await worker).success).toBe(false);
  expect(stored.get(payload.activityId)?.caseDispatchPending).toBe(false);
  expect(mocks.conversation).not.toHaveBeenCalled();
  expect(mocks.runAgent).not.toHaveBeenCalled();
});
