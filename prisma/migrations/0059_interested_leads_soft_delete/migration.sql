-- Interested leads: a SOFT delete for leads (admin only). The row is kept, so the engine can never re-create a lead
-- from the same call (callLogId stays unique). Both columns nullable: existing rows stay visible.
ALTER TABLE `interested_leads`
    ADD COLUMN `deletedAt` DATETIME(3) NULL,
    ADD COLUMN `deletedByEmail` VARCHAR(191) NULL;
