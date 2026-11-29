ALTER TABLE "Activity"
  ADD COLUMN "webhookDispatchPending" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "caseDispatchPending" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX "Activity_integrationAccountId_dispatch_pending_idx"
  ON "Activity"("integrationAccountId")
  WHERE "webhookDispatchPending" OR "caseDispatchPending";
