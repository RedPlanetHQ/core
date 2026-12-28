import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IntegrationEventType, type Message } from "@core/types";
import type { IntegrationDefinitionV2 } from "@core/database";
import { handleMessageResponse } from "~/jobs/integrations/integration-run.logic";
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
  lookup: vi.fn(),
  owner: vi.fn(),
  insertConversation: vi.fn(),
  token: vi.fn(),
  env: { TRIGGER_SECRET_KEY: "configured" as string | undefined },
  triggerWebhookDelivery: vi.fn(),
}));

vi.mock("~/db.server", () => ({
  prisma: {
    conversation: {
      findFirst: mocks.lookup,
      create: mocks.insertConversation,
      update: vi.fn(),
    },
    conversationHistory: { findFirst: vi.fn(), upsert: mocks.conversation },
    agents: { findFirst: mocks.owner },
    task: { findUnique: vi.fn() },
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
vi.mock("~/services/telemetry.server", () => ({
  trackFeatureUsage: async () => {},
}));
vi.mock("~/services/conversation-pubsub.server", () => ({
  publishRowEvent: vi.fn(),
}));
vi.mock("~/models/workspace.server", () => ({
  getWorkspacePersona: async () => null,
}));
vi.mock("~/services/personalAccessToken.server", () => ({
  getOrCreatePersonalAccessToken: mocks.token,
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

afterEach(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  vi.resetAllMocks();
  stored.clear();
  mocks.env.TRIGGER_SECRET_KEY = "configured";
  mocks.autoActivityRead = true;
  mocks.credits.mockResolvedValue(true);
  mocks.token.mockResolvedValue({ token: "test" });
  mocks.lookup.mockResolvedValue({
    id: "conversation",
    _count: { ConversationHistory: 1 },
  });
  mocks.conversation.mockResolvedValue({ id: "message" });
  mocks.insertConversation.mockResolvedValue({
    id: "new",
    ConversationHistory: [{ id: "first" }],
  });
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
      (where.integrationAccount?.is?.settings && !mocks.autoActivityRead) ||
      (where.integrationAccount?.isNot && mocks.autoActivityRead) ||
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
      type: "recorded_activity",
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
  expect(mocks.runAgent.mock.calls[0][0].failOnGenerationError).toBe(false);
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
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(row.caseDispatchLeaseUntil!.getTime() + 1);
  await createActivities({ ...request, messages: [] });
  expect(mocks.add).toHaveBeenCalledTimes(2);
  let finish!: (allowed: boolean) => void;
  mocks.credits.mockImplementationOnce(
    () =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
  );
  const replacement = processCase(payload);
  await vi.waitFor(() => expect(mocks.credits).toHaveBeenCalledTimes(2));
  const replacementLease = row.caseDispatchLeaseUntil;
  release(true);
  expect((await oldWorker).success).toBe(false);
  expect(row.caseDispatchLeaseUntil).toEqual(replacementLease);
  expect(mocks.conversation).not.toHaveBeenCalled();
  finish(true);
  expect((await replacement).success).toBe(true);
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
  expect(mocks.runAgent.mock.calls[0][0].failOnGenerationError).toBe(true);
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
  // No later scan runs after an opt-out.
  release(true);
  expect((await worker).success).toBe(false);
  expect(stored.get(payload.activityId)?.caseDispatchPending).toBe(false);
  expect(mocks.conversation).not.toHaveBeenCalled();
  expect(mocks.runAgent).not.toHaveBeenCalled();
});

it("rejects queued recordings after opt-out without provisioning a token", async () => {
  mocks.add.mockResolvedValue({ id: "queued" });
  await createActivities(request);
  const payload = mocks.add.mock.calls[0][1];
  mocks.autoActivityRead = false;
  await processCase(payload);
  expect(stored.get(payload.activityId)?.caseDispatchPending).toBe(false);
  expect(mocks.token).not.toHaveBeenCalled();
  expect(mocks.runAgent).not.toHaveBeenCalled();
});

it("retries failed conversation and owner lookups before the first write", async () => {
  mocks.lookup
    .mockRejectedValueOnce(new Error("lookup failed"))
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(null);
  mocks.owner.mockRejectedValueOnce(new Error("owner lookup failed"));
  await createActivities(request);
  const [row] = stored.values();
  for (let i = 0; i < 2; i++) {
    expect(row.caseEffectsStartedAt).toBeNull();
    expect(row.caseDispatchPending).toBe(true);
    expect(mocks.runAgent).not.toHaveBeenCalled();
    await createActivities({ ...request, messages: [] });
  }
  expect(mocks.insertConversation).toHaveBeenCalledTimes(1);
  expect(mocks.runAgent).toHaveBeenCalledTimes(1);
  expect(row.caseDispatchPending).toBe(false);
});

it.each([1, 3])(
  "preserves success after %i cleanup errors and never repeats agent actions",
  async (failures) => {
    mocks.add.mockResolvedValue({ id: "queued" });
    await createActivities(request);
    const payload = mocks.add.mock.calls[0][1];
    const update = mocks.claim.getMockImplementation()!;
    let attempts = 0;
    mocks.claim.mockImplementation(async (args) => {
      if (
        args.data.caseDispatchPending === false &&
        args.where.caseDispatchLeaseUntil instanceof Date &&
        ++attempts <= failures
      )
        throw new Error("write failed");
      return update(args);
    });
    expect((await processCase(payload)).success).toBe(true);
    expect(attempts).toBe(Math.min(failures + 1, 3));
    expect(stored.get(payload.activityId)?.caseDispatchPending).toBe(
      failures === 3,
    );
    await processCase(payload);
    expect(mocks.runAgent).toHaveBeenCalledTimes(1);
  },
);

const state: Message = {
  type: "state",
  data: { lastSyncTime: "2026-01-01T00:00:00Z" },
};
const sync = (messages: Message[], saveState: ReturnType<typeof vi.fn>) =>
  handleMessageResponse(
    messages,
    { slug: "fathom", id: "fathom" } as IntegrationDefinitionV2,
    "workspace",
    "user",
    request.integrationAccountId,
    { createActivities, saveState },
    IntegrationEventType.SYNC,
  );

it.each(["webhook", "queue"])(
  "saves the checkpoint after durable %s dispatch failure and drains on an empty read",
  async (destination) => {
    const saveState = vi.fn();
    const mock =
      destination === "webhook" ? mocks.triggerWebhookDelivery : mocks.add;
    mock.mockRejectedValueOnce(new Error("delivery failed"));
    await expect(sync([...request.messages, state], saveState)).rejects.toThrow(
      "delivery failed",
    );
    expect(saveState).toHaveBeenCalledWith({
      integrationAccountId: request.integrationAccountId,
      messages: [state],
    });
    await sync([], saveState);
    expect(saveState).toHaveBeenCalledTimes(1);
    expect(mock).toHaveBeenCalledTimes(2);
    expect(mocks.runAgent).toHaveBeenCalledTimes(1);
  },
);

it("does not advance a checkpoint after a failed recording insert", async () => {
  const saveState = vi.fn();
  mocks.createMany.mockRejectedValueOnce(new Error("insert failed"));
  await expect(sync([...request.messages, state], saveState)).rejects.toThrow(
    "insert failed",
  );
  expect(saveState).not.toHaveBeenCalled();
});
