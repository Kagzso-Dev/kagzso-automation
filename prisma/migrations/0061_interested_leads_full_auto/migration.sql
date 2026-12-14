-- Interested leads, Full auto (Phase D). ADDITIVE only: no existing row changes meaning, nothing is sent by this migration.
--   interested_leads_settings: the auto-pause (pausedAt / pausedReason / pausedByEmail), test mode (default ON) and its
--     allowlist, the auto-send daily cap (default 20), the leads Full auto may pick (autoFromAt) and the gap (nextAutoSendAt).
--   followup_industries.autoSend: Full auto may send this industry's leads. Default false: every industry starts OFF.
--   interested_leads_auto: one row per lead Full auto picked (the claim: unique per lead and per call), its decision and
--     a person's feedback. No foreign keys to or from any other table.
-- The mode itself stays as saved (default Off). Undo: down.sql.

ALTER TABLE `interested_leads_settings`
    ADD COLUMN `pausedAt` DATETIME(3) NULL,
    ADD COLUMN `pausedReason` VARCHAR(300) NULL,
    ADD COLUMN `pausedByEmail` VARCHAR(191) NULL,
    ADD COLUMN `testMode` BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN `testAllowlist` JSON NULL,
    ADD COLUMN `autoDailyCap` INTEGER NOT NULL DEFAULT 20,
    ADD COLUMN `autoFromAt` DATETIME(3) NULL,
    ADD COLUMN `nextAutoSendAt` DATETIME(3) NULL;

ALTER TABLE `followup_industries`
    ADD COLUMN `autoSend` BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE `interested_leads_auto` (
    `id` VARCHAR(191) NOT NULL,
    `leadId` VARCHAR(191) NOT NULL,
    `callLogId` VARCHAR(191) NOT NULL,
    `state` VARCHAR(16) NOT NULL,
    `code` VARCHAR(32) NULL,
    `reason` VARCHAR(300) NULL,
    `waitUntil` DATETIME(3) NULL,
    `attempts` INTEGER NOT NULL DEFAULT 0,
    `sendId` VARCHAR(191) NULL,
    `industryId` VARCHAR(191) NULL,
    `copyId` VARCHAR(191) NULL,
    `listingId` VARCHAR(191) NULL,
    `language` VARCHAR(8) NOT NULL,
    `confidence` DOUBLE NULL,
    `threshold` DOUBLE NOT NULL,
    `testMode` BOOLEAN NOT NULL,
    `claimedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `finishedAt` DATETIME(3) NULL,
    `feedback` VARCHAR(16) NULL,
    `feedbackByEmail` VARCHAR(191) NULL,
    `feedbackAt` DATETIME(3) NULL,

    UNIQUE INDEX `interested_leads_auto_leadId_key`(`leadId`),
    UNIQUE INDEX `interested_leads_auto_callLogId_key`(`callLogId`),
    INDEX `interested_leads_auto_state_claimedAt_idx`(`state`, `claimedAt`),
    INDEX `interested_leads_auto_finishedAt_idx`(`finishedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
