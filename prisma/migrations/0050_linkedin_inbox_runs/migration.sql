-- Automation → LinkedIn Inbox → Run DM (LINKEDIN_FULL_AUTO_ENABLED): the live state of each run and its step-by-step
-- log. TWO NEW tables only: no existing table is altered or dropped, and no existing table gets a foreign key to these
-- (the only foreign key is linkedin_inbox_run_steps → linkedin_inbox_runs). Written only by
-- /api/automation/linkedin-inbox. Undo: down.sql.

-- CreateTable
CREATE TABLE `linkedin_inbox_runs` (
    `id` VARCHAR(191) NOT NULL,
    `status` VARCHAR(16) NOT NULL,
    `templateId` VARCHAR(191) NOT NULL,
    `templateName` VARCHAR(120) NOT NULL,
    `requestedCount` INTEGER NOT NULL,
    `maxCount` INTEGER NOT NULL,
    `processed` INTEGER NOT NULL DEFAULT 0,
    `sentDm` INTEGER NOT NULL DEFAULT 0,
    `sentRequest` INTEGER NOT NULL DEFAULT 0,
    `skipped` INTEGER NOT NULL DEFAULT 0,
    `pending` INTEGER NOT NULL DEFAULT 0,
    `failed` INTEGER NOT NULL DEFAULT 0,
    `replied` INTEGER NOT NULL DEFAULT 0,
    `selectorMisses` INTEGER NOT NULL DEFAULT 0,
    `currentStep` VARCHAR(16) NOT NULL DEFAULT 'write',
    `currentContactName` VARCHAR(255) NULL,
    `currentActionId` VARCHAR(191) NULL,
    `lastResult` VARCHAR(24) NULL,
    `nextActionAt` DATETIME(3) NULL,
    `stopRequested` BOOLEAN NOT NULL DEFAULT false,
    `endReason` VARCHAR(32) NULL,
    `endMessage` VARCHAR(500) NULL,
    `startedById` VARCHAR(191) NOT NULL,
    `startedByEmail` VARCHAR(191) NOT NULL,
    `helperSeenAt` DATETIME(3) NULL,
    `startedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `endedAt` DATETIME(3) NULL,
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `linkedin_inbox_runs_status_idx`(`status`),
    INDEX `linkedin_inbox_runs_startedAt_idx`(`startedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `linkedin_inbox_run_steps` (
    `id` VARCHAR(191) NOT NULL,
    `runId` VARCHAR(191) NOT NULL,
    `step` VARCHAR(16) NOT NULL,
    `contactName` VARCHAR(255) NULL,
    `actionId` VARCHAR(191) NULL,
    `result` VARCHAR(24) NULL,
    `detail` VARCHAR(500) NULL,
    `error` VARCHAR(500) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `linkedin_inbox_run_steps_runId_createdAt_idx`(`runId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `linkedin_inbox_run_steps` ADD CONSTRAINT `linkedin_inbox_run_steps_runId_fkey` FOREIGN KEY (`runId`) REFERENCES `linkedin_inbox_runs`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

