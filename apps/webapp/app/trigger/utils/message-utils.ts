import { createHash } from "node:crypto";
import { EpisodeTypeEnum, type Message } from "@core/types";
import { addToQueue } from "./queue";
import { triggerWebhookDelivery } from "../webhooks/webhook-delivery";
import { logger } from "@trigger.dev/sdk";
import { prisma } from "~/db.server";
import { env } from "~/env.server";
import { ActivityDispatchError } from "~/jobs/integrations/activity-dispatch-error";
import { enqueueCase } from "~/lib/queue-adapter.server";

export const createIntegrationAccount = async ({
  integrationDefinitionId,
  userId,
  accountId,
  config,
  settings,
  workspaceId,
}: {
  integrationDefinitionId: string;
  userId: string;
  accountId: string;
  workspaceId: string;
  config?: Record<string, any>;
  settings?: Record<string, any>;
}) => {
  return prisma.integrationAccount.upsert({
    where: {
      accountId_integrationDefinitionId_workspaceId: {
        accountId,
        integrationDefinitionId,
        workspaceId,
      },
    },
    update: {
      integrationConfiguration: config || {},
      settings: settings || {},
      isActive: true,
      deleted: null,
    },
    create: {
      accountId,
      integrationDefinitionId,
      integratedById: userId,
      integrationConfiguration: config || {},
      settings: settings || {},
      isActive: true,
      workspaceId,
    },
  });
};

export const saveMCPConfig = async ({
  integrationAccountId,
  config,
}: {
  integrationAccountId: string;
  config: any;
}) => {
  const integrationAccount = await prisma.integrationAccount.findUnique({
    where: {
      id: integrationAccountId,
    },
  });

  if (!integrationAccount) {
    return [];
  }

  const integrationConfig = integrationAccount.integrationConfiguration as any;

  return prisma.integrationAccount.update({
    where: {
      id: integrationAccountId,
    },
    data: {
      integrationConfiguration: {
        ...integrationConfig,
        mcp: config,
      },
    },
  });
};

export const saveIntegrationAccountState = async ({
  messages,
  integrationAccountId,
}: {
  messages: Message[];
  integrationAccountId: string;
}) => {
  const integrationAccount = await prisma.integrationAccount.findUnique({
    where: {
      id: integrationAccountId,
    },
  });

  const settings = integrationAccount?.settings as any;
  const state = settings.state;

  return Promise.all(
    messages.map(async (message) => {
      return await prisma.integrationAccount.update({
        where: {
          id: integrationAccountId,
        },
        data: {
          settings: {
            ...settings,
            state: {
              ...state,
              ...message.data,
            },
          },
        },
      });
    }),
  );
};

function fathomActivityId(accountId: string, sourceActivityId: string) {
  const hash = createHash("sha256")
    .update(JSON.stringify(["fathom-activity", accountId, sourceActivityId]))
    .digest("hex");
  // Keep the UUID format used by Activity IDs (version 8, RFC variant).
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export const createActivities = async ({
  integrationAccountId,
  messages,
}: {
  integrationAccountId: string;
  messages: Message[];
  userId: string;
}) => {
  const integrationAccount = await prisma.integrationAccount.findUnique({
    where: {
      id: integrationAccountId,
    },
    include: {
      integrationDefinition: true,
    },
  });

  if (!integrationAccount) {
    return [];
  }

  const isFathom = integrationAccount.integrationDefinition.slug === "fathom";
  // BullMQ-only installs can run Fathom without a webhook dispatcher.
  const webhooksEnabled = Boolean(env.TRIGGER_SECRET_KEY);
  const autoActivityRead = Boolean(
    (integrationAccount.settings as { autoActivityRead?: boolean } | null)
      ?.autoActivityRead,
  );

  const results = await Promise.all(
    messages.map(async (message) => {
      const data = {
        text: message.data.text,
        sourceURL: message.data.sourceURL,
        integrationAccountId,
        workspaceId: integrationAccount.workspaceId,
      };

      const sourceActivityId = message.data.sourceActivityId;
      if (
        isFathom &&
        typeof sourceActivityId === "string" &&
        sourceActivityId.length > 0
      ) {
        const activityId = fathomActivityId(
          integrationAccountId,
          sourceActivityId,
        );
        const { count } = await prisma.activity.createMany({
          data: [
            {
              ...data,
              id: activityId,
              webhookDispatchPending: webhooksEnabled,
              caseDispatchPending: autoActivityRead,
            },
          ],
          skipDuplicates: true,
        });
        return count === 0
          ? null
          : { activityId, text: data.text as string, batchCase: false };
      }

      const { id: activityId } = await prisma.activity.create({ data });
      if (integrationAccount?.workspaceId) {
        try {
          await triggerWebhookDelivery(
            activityId,
            integrationAccount?.workspaceId,
          );
          logger.debug("Webhook delivery triggered for activity", {
            activityId,
          });
        } catch (error) {
          logger.error("Failed to trigger webhook delivery", {
            activityId,
            error,
          });
        }
      }

      return {
        activityId,
        text: message.data.text as string,
        batchCase: true,
      };
    }),
  );

  // Report dispatch failures to the sync runner after both destinations and
  // the rest of the batch have had a chance to make progress.
  let dispatchError: ActivityDispatchError | undefined;
  if (isFathom) {
    const now = new Date();
    const pending = await prisma.activity.findMany({
      where: {
        integrationAccountId,
        deleted: null,
        OR: [
          ...(webhooksEnabled ? [{ webhookDispatchPending: true }] : []),
          { caseDispatchPending: true, caseEffectsStartedAt: null },
        ],
      },
      select: {
        id: true,
        text: true,
        webhookDispatchPending: true,
        caseDispatchPending: true,
        caseDispatchLeaseUntil: true,
        caseEffectsStartedAt: true,
      },
    });

    const user =
      autoActivityRead &&
      pending.some((activity) => activity.caseDispatchPending)
        ? await prisma.user.findUnique({
            where: { id: integrationAccount.integratedById },
            select: { email: true },
          })
        : null;

    for (const activity of pending) {
      if (webhooksEnabled && activity.webhookDispatchPending) {
        try {
          await triggerWebhookDelivery(
            activity.id,
            integrationAccount.workspaceId,
            { idempotencyKey: `activity-${activity.id}` },
          );
          await prisma.activity.update({
            where: { id: activity.id },
            data: { webhookDispatchPending: false },
          });
        } catch (error) {
          dispatchError ??= new ActivityDispatchError(
            error instanceof Error ? error.message : "Fathom dispatch failed",
          );
          logger.error("Webhook dispatch remains pending for the next sync", {
            activityId: activity.id,
            error,
          });
        }
      }

      // A pending webhook can also select a partially processed row.
      if (!activity.caseDispatchPending || activity.caseEffectsStartedAt)
        continue;

      if (!autoActivityRead) {
        // The user disabled activity processing after this recording was saved.
        await prisma.activity.updateMany({
          where: {
            id: activity.id,
            integrationAccountId,
            workspaceId: integrationAccount.workspaceId,
            deleted: null,
            caseEffectsStartedAt: null,
            caseDispatchPending: true,
          },
          data: { caseDispatchPending: false, caseDispatchLeaseUntil: null },
        });
        continue;
      }
      if (
        !user?.email ||
        (activity.caseDispatchLeaseUntil &&
          activity.caseDispatchLeaseUntil > now)
      ) {
        continue;
      }

      // Only the worker consumes the pending flag. A failed or ambiguous
      // enqueue can be retried even after BullMQ has discarded the old job.
      try {
        await enqueueCase(
          {
            type: "activity",
            integrationAccountId,
            accountId: integrationAccount.accountId ?? integrationAccountId,
            workspaceId: integrationAccount.workspaceId,
            userId: integrationAccount.integratedById,
            userEmail: user.email,
            integrationSlug: integrationAccount.integrationDefinition.slug,
            activitiesText: activity.text,
            timezone: "UTC",
          },
          { activityId: activity.id },
        );
      } catch (error) {
        dispatchError ??= new ActivityDispatchError(
          error instanceof Error ? error.message : "Fathom dispatch failed",
        );
        logger.error("CASE dispatch remains pending for the next sync", {
          activityId: activity.id,
          error,
        });
      }
    }
  }

  const created = results.filter((result) => result !== null);
  const batch = created.filter((result) => result.batchCase);

  // Unidentified activities keep the integration's batch CASE processing.
  try {
    if (autoActivityRead && batch.length > 0) {
      const user = await prisma.user.findUnique({
        where: { id: integrationAccount.integratedById },
        select: { email: true },
      });

      if (user?.email) {
        const activitiesText = batch.map((r) => r.text).join("\n\n");
        await enqueueCase({
          type: "activity",
          integrationAccountId,
          accountId: integrationAccount.accountId ?? integrationAccountId,
          workspaceId: integrationAccount.workspaceId,
          userId: integrationAccount.integratedById,
          userEmail: user.email,
          integrationSlug: integrationAccount.integrationDefinition.slug,
          activitiesText,
          timezone: "UTC",
        });
      }
    }
  } catch (error) {
    logger.error("Failed to enqueue activity case", {
      integrationAccountId,
      error,
    });
  }

  if (dispatchError) throw dispatchError;
  return created.map(({ activityId, text }) => ({ activityId, text }));
};
