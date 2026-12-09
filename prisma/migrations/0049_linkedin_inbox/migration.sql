-- Automation → LinkedIn Inbox (ENABLE_AUTOMATION + ENABLE_LINKEDIN_INBOX): message templates with media, LinkedIn
-- contacts (Connections.csv / CSV / XLSX), the send queue + action log, one settings row and an audit trail.
-- SIX NEW tables only: no existing table is altered or dropped, and no existing table gets a foreign key to these
-- (the only foreign key is linkedin_inbox_media → linkedin_inbox_templates). Written only by
-- /api/automation/linkedin-inbox. Undo: down.sql.

-- CreateTable
CREATE TABLE `linkedin_inbox_templates` (
    `id` VARCHAR(191) NOT NULL,
    `name` VARCHAR(120) NOT NULL,
    `body` TEXT NOT NULL,
    `connectionNote` VARCHAR(200) NULL,
    `createdById` VARCHAR(191) NOT NULL,
    `createdByEmail` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `linkedin_inbox_media` (
    `id` VARCHAR(191) NOT NULL,
    `templateId` VARCHAR(191) NOT NULL,
    `kind` VARCHAR(8) NOT NULL,
    `mimeType` VARCHAR(64) NOT NULL,
    `filename` VARCHAR(255) NOT NULL,
    `sizeBytes` INTEGER NOT NULL,
    `sha256` VARCHAR(64) NOT NULL,
    `storageKey` VARCHAR(255) NOT NULL,
    `position` INTEGER NOT NULL DEFAULT 0,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `linkedin_inbox_media_templateId_idx`(`templateId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `linkedin_inbox_contacts` (
    `id` VARCHAR(191) NOT NULL,
    `profileUrl` VARCHAR(255) NOT NULL,
    `firstName` VARCHAR(120) NULL,
    `lastName` VARCHAR(120) NULL,
    `email` VARCHAR(255) NULL,
    `company` VARCHAR(255) NULL,
    `position` VARCHAR(255) NULL,
    `connectedOn` VARCHAR(32) NULL,
    `source` VARCHAR(16) NOT NULL,
    `isBusiness` BOOLEAN NOT NULL DEFAULT false,
    `connectionStatus` VARCHAR(20) NOT NULL DEFAULT 'unknown',
    `messageStatus` VARCHAR(12) NULL,
    `lastError` VARCHAR(500) NULL,
    `lastActionAt` DATETIME(3) NULL,
    `requestSentAt` DATETIME(3) NULL,
    `connectedAt` DATETIME(3) NULL,
    `repliedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `linkedin_inbox_contacts_profileUrl_key`(`profileUrl`),
    INDEX `linkedin_inbox_contacts_company_idx`(`company`),
    INDEX `linkedin_inbox_contacts_connectionStatus_idx`(`connectionStatus`),
    INDEX `linkedin_inbox_contacts_messageStatus_idx`(`messageStatus`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `linkedin_inbox_actions` (
    `id` VARCHAR(191) NOT NULL,
    `contactId` VARCHAR(191) NOT NULL,
    `templateId` VARCHAR(191) NOT NULL,
    `kind` VARCHAR(8) NOT NULL,
    `status` VARCHAR(12) NOT NULL,
    `mode` VARCHAR(12) NULL,
    `contactName` VARCHAR(255) NOT NULL,
    `profileUrl` VARCHAR(255) NOT NULL,
    `templateName` VARCHAR(120) NOT NULL,
    `messageText` TEXT NULL,
    `error` VARCHAR(500) NULL,
    `queuedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `claimedAt` DATETIME(3) NULL,
    `claimedBy` VARCHAR(191) NULL,
    `doneAt` DATETIME(3) NULL,
    `doneByEmail` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `linkedin_inbox_actions_status_queuedAt_idx`(`status`, `queuedAt`),
    INDEX `linkedin_inbox_actions_kind_status_doneAt_idx`(`kind`, `status`, `doneAt`),
    INDEX `linkedin_inbox_actions_templateId_idx`(`templateId`),
    UNIQUE INDEX `linkedin_inbox_actions_contactId_templateId_kind_key`(`contactId`, `templateId`, `kind`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `linkedin_inbox_settings` (
    `id` VARCHAR(16) NOT NULL,
    `mode` VARCHAR(12) NOT NULL DEFAULT 'assisted',
    `dailyDmCap` INTEGER NOT NULL DEFAULT 20,
    `dailyRequestCap` INTEGER NOT NULL DEFAULT 10,
    `weeklyRequestCap` INTEGER NOT NULL DEFAULT 60,
    `gapMinSeconds` INTEGER NOT NULL DEFAULT 60,
    `gapMaxSeconds` INTEGER NOT NULL DEFAULT 180,
    `startTime` VARCHAR(5) NOT NULL DEFAULT '10:00',
    `endTime` VARCHAR(5) NOT NULL DEFAULT '18:00',
    `timezone` VARCHAR(64) NOT NULL DEFAULT 'Asia/Kolkata',
    `startDate` VARCHAR(10) NULL,
    `endDate` VARCHAR(10) NULL,
    `paused` BOOLEAN NOT NULL DEFAULT false,
    `pauseReason` VARCHAR(500) NULL,
    `pausedAt` DATETIME(3) NULL,
    `consecutiveFailures` INTEGER NOT NULL DEFAULT 0,
    `nextActionAt` DATETIME(3) NULL,
    `fullAutoConsentById` VARCHAR(191) NULL,
    `fullAutoConsentByEmail` VARCHAR(191) NULL,
    `fullAutoConsentAt` DATETIME(3) NULL,
    `runnerKeyHash` VARCHAR(64) NULL,
    `runnerKeyExpiresAt` DATETIME(3) NULL,
    `runnerSeenAt` DATETIME(3) NULL,
    `runnerLoggedIn` BOOLEAN NOT NULL DEFAULT false,
    `updatedAt` DATETIME(3) NOT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `linkedin_inbox_events` (
    `id` VARCHAR(191) NOT NULL,
    `type` VARCHAR(32) NOT NULL,
    `detail` VARCHAR(1000) NULL,
    `userId` VARCHAR(191) NULL,
    `userEmail` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `linkedin_inbox_events_createdAt_idx`(`createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `linkedin_inbox_media` ADD CONSTRAINT `linkedin_inbox_media_templateId_fkey` FOREIGN KEY (`templateId`) REFERENCES `linkedin_inbox_templates`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

