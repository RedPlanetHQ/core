import { beforeEach, expect, it, vi } from "vitest";
import { createActivities } from "./message-utils";

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  createMany: vi.fn(),
  findMany: vi.fn(),
  update: vi.fn(),
  enqueueCase: vi.fn(),
  triggerWebhookDelivery: vi.fn(),
}));

vi.mock("~/db.server", () => ({
  prisma: {
    activity: {
      create: mocks.create,
      createMany: mocks.createMany,
      findMany: mocks.findMany,
      update: mocks.update,
    },
    integrationAccount: {
      findUnique: vi.fn(async () => ({
        accountId: "fathom-account",
        workspaceId: "workspace",
        integratedById: "user",
        settings: { autoActivityRead: true },
        integrationDefinition: { slug: "fathom" },
      })),
    },
    user: {
      findUnique: vi.fn(async () => ({ email: "user@example.com" })),
    },
  },
}));
vi.mock("~/lib/queue-adapter.server", () => ({
  enqueueCase: mocks.enqueueCase,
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
  text: string;
  webhookDispatchPending: boolean;
  caseDispatchPending: boolean;
}

const stored = new Map<string, ActivityRow>();

beforeEach(() => {
  vi.resetAllMocks();
  stored.clear();
  mocks.createMany.mockImplementation(
    async ({ data: [row], skipDuplicates }) => {
      expect(skipDuplicates).toBe(true);
      if (stored.has(row.id)) return { count: 0 };
      stored.set(row.id, { ...row });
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
  expect(mocks.enqueueCase).toHaveBeenCalledTimes(1);
  const [activityId] = stored.keys();
  expect(mocks.enqueueCase).toHaveBeenCalledWith(
    expect.objectContaining({ activitiesText: "Meeting notes 123" }),
    { activityId },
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
  expect(mocks.enqueueCase).not.toHaveBeenCalled();

  expect(await createActivities(batch)).toHaveLength(1);
  expect(stored.size).toBe(2);
  expect(
    mocks.enqueueCase.mock.calls.map(([payload]) => payload.activitiesText),
  ).toEqual(["Meeting notes 123", "Meeting notes 456"]);
});

it("retries pending CASE work when the next scan has no new messages", async () => {
  mocks.enqueueCase.mockRejectedValueOnce(new Error("queue unavailable"));
  await expect(createActivities(request)).rejects.toThrow("queue unavailable");
  expect(mocks.triggerWebhookDelivery).toHaveBeenCalledTimes(1);

  expect(await createActivities({ ...request, messages: [] })).toEqual([]);
  expect(mocks.enqueueCase).toHaveBeenCalledTimes(2);
  expect(mocks.enqueueCase.mock.calls[0]?.[1]).toEqual(
    mocks.enqueueCase.mock.calls[1]?.[1],
  );
  expect(mocks.triggerWebhookDelivery).toHaveBeenCalledTimes(1);
  expect(await createActivities(request)).toEqual([]);
  expect(mocks.enqueueCase).toHaveBeenCalledTimes(2);
});

it("keeps a failed webhook enqueue pending until retry", async () => {
  mocks.triggerWebhookDelivery.mockRejectedValueOnce(
    new Error("webhook enqueue failed"),
  );
  await expect(createActivities(request)).rejects.toThrow(
    "webhook enqueue failed",
  );
  expect(await createActivities(request)).toEqual([]);
  expect(mocks.triggerWebhookDelivery).toHaveBeenCalledTimes(2);
  expect(mocks.triggerWebhookDelivery.mock.calls[0]).toEqual(
    mocks.triggerWebhookDelivery.mock.calls[1],
  );
  expect(mocks.enqueueCase).toHaveBeenCalledTimes(1);
});
