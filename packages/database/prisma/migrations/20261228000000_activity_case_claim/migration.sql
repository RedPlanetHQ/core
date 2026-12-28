-- A lease can expire during preflight. Once effects may have started,
-- a failed recording needs reconciliation before it can be safely replayed.
ALTER TABLE "Activity"
  ADD COLUMN "caseDispatchLeaseUntil" TIMESTAMP(3),
  ADD COLUMN "caseEffectsStartedAt" TIMESTAMP(3);
