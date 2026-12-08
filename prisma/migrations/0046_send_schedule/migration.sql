-- Scheduled sending, one independent schedule per channel: email (ENABLE_SEND_SCHEDULE), WhatsApp
-- (ENABLE_WHATSAPP_SCHEDULE) and AI calls per language (ENABLE_CALL_SCHEDULE); all off by default. Each schedule is
-- saved in the existing Setting table (keys sendSchedule, sendSchedule.whatsapp, sendSchedule.calls-<lang>); these
-- tables hold the per-run summary and the "already sent" ledger, both keyed by channel.
-- TWO NEW tables only: no existing table is altered or dropped, and there is no foreign key. Undo: down.sql.

-- CreateTable
CREATE TABLE `scheduled_send_runs` (
    `id` VARCHAR(191) NOT NULL,
    `channel` VARCHAR(16) NOT NULL,
    `occurrenceKey` VARCHAR(64) NOT NULL,
    `batchId` VARCHAR(191) NULL,
    `templateId` VARCHAR(191) NOT NULL,
    `listId` VARCHAR(191) NULL,
    `status` VARCHAR(24) NOT NULL,
    `windowEndAt` DATETIME(3) NOT NULL,
    `startedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `endedAt` DATETIME(3) NULL,
    `processed` INTEGER NOT NULL DEFAULT 0,
    `sent` INTEGER NOT NULL DEFAULT 0,
    `failed` INTEGER NOT NULL DEFAULT 0,
    `skipped` INTEGER NOT NULL DEFAULT 0,
    `pendingLeft` INTEGER NOT NULL DEFAULT 0,
    `stoppedByDeadline` BOOLEAN NOT NULL DEFAULT false,
    `note` VARCHAR(500) NULL,

    UNIQUE INDEX `scheduled_send_runs_batchId_key`(`batchId`),
    INDEX `scheduled_send_runs_channel_status_idx`(`channel`, `status`),
    INDEX `scheduled_send_runs_channel_startedAt_idx`(`channel`, `startedAt`),
    UNIQUE INDEX `scheduled_send_runs_channel_occurrenceKey_key`(`channel`, `occurrenceKey`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `scheduled_send_ledger` (
    `channel` VARCHAR(16) NOT NULL,
    `templateId` VARCHAR(191) NOT NULL,
    `contactId` VARCHAR(191) NOT NULL,
    `status` VARCHAR(16) NOT NULL,
    `runId` VARCHAR(191) NOT NULL,
    `sentAt` DATETIME(3) NULL,
    `error` VARCHAR(1000) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `scheduled_send_ledger_contactId_idx`(`contactId`),
    INDEX `scheduled_send_ledger_runId_idx`(`runId`),
    PRIMARY KEY (`channel`, `templateId`, `contactId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
