-- Automation → LinkedIn Outreach (manual assistant; ENABLE_AUTOMATION + LINKEDIN_OUTREACH_ASSISTANT_ENABLED): an outreach list,
-- templates (connection note + follow-ups), one settings row, an audit trail of every status change and a
-- do-not-contact list. The assistant never sends anything: the admin sends each message on LinkedIn themselves.
-- FIVE NEW tables only: no existing table is altered or dropped, and there are no foreign keys to or from any other
-- table (LinkedIn Inbox contacts are only read and copied in). Written only by /api/automation/linkedin-assistant.
-- Undo: down.sql.

-- CreateTable
CREATE TABLE `linkedin_assistant_settings` (
    `id` VARCHAR(16) NOT NULL,
    `dailyGoal` INTEGER NOT NULL DEFAULT 15,
    `timezone` VARCHAR(64) NOT NULL DEFAULT 'Asia/Kolkata',
    `whatsappNumber` VARCHAR(20) NOT NULL DEFAULT '919092490661',
    `whatsappText` VARCHAR(500) NOT NULL DEFAULT 'Hi, I''m {{first_name}} from {{company}}. Continuing our LinkedIn conversation here.',
    `samplesAddedAt` DATETIME(3) NULL,
    `updatedByEmail` VARCHAR(191) NULL,
    `updatedAt` DATETIME(3) NOT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `linkedin_assistant_templates` (
    `id` VARCHAR(191) NOT NULL,
    `name` VARCHAR(120) NOT NULL,
    `note` VARCHAR(1000) NOT NULL,
    `followUp1` TEXT NULL,
    `followUp2` TEXT NULL,
    `isSample` BOOLEAN NOT NULL DEFAULT false,
    `createdByEmail` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `linkedin_assistant_contacts` (
    `id` VARCHAR(191) NOT NULL,
    `profileUrl` VARCHAR(255) NOT NULL,
    `firstName` VARCHAR(120) NULL,
    `lastName` VARCHAR(120) NULL,
    `company` VARCHAR(255) NULL,
    `role` VARCHAR(255) NULL,
    `notes` VARCHAR(1000) NULL,
    `source` VARCHAR(16) NOT NULL,
    `sourceContactId` VARCHAR(191) NULL,
    `templateId` VARCHAR(191) NULL,
    `status` VARCHAR(20) NOT NULL DEFAULT 'new',
    `skippedOn` VARCHAR(10) NULL,
    `sentAt` DATETIME(3) NULL,
    `acceptedAt` DATETIME(3) NULL,
    `repliedAt` DATETIME(3) NULL,
    `whatsappAt` DATETIME(3) NULL,
    `closedAt` DATETIME(3) NULL,
    `followUps` INTEGER NOT NULL DEFAULT 0,
    `lastFollowUpAt` DATETIME(3) NULL,
    `addedByEmail` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `linkedin_assistant_contacts_profileUrl_key`(`profileUrl`),
    INDEX `linkedin_assistant_contacts_status_createdAt_idx`(`status`, `createdAt`),
    INDEX `linkedin_assistant_contacts_templateId_idx`(`templateId`),
    INDEX `linkedin_assistant_contacts_sentAt_idx`(`sentAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `linkedin_assistant_events` (
    `id` VARCHAR(191) NOT NULL,
    `contactId` VARCHAR(191) NULL,
    `contactName` VARCHAR(255) NULL,
    `action` VARCHAR(32) NOT NULL,
    `fromStatus` VARCHAR(20) NULL,
    `toStatus` VARCHAR(20) NULL,
    `detail` VARCHAR(500) NULL,
    `userId` VARCHAR(191) NULL,
    `userEmail` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `linkedin_assistant_events_createdAt_idx`(`createdAt`),
    INDEX `linkedin_assistant_events_contactId_idx`(`contactId`),
    INDEX `linkedin_assistant_events_action_createdAt_idx`(`action`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `linkedin_assistant_do_not_contact` (
    `id` VARCHAR(191) NOT NULL,
    `profileUrl` VARCHAR(255) NOT NULL,
    `name` VARCHAR(255) NULL,
    `reason` VARCHAR(200) NOT NULL,
    `addedByEmail` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `linkedin_assistant_do_not_contact_profileUrl_key`(`profileUrl`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

