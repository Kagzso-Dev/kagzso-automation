-- Call follow-ups by industry: Manual Check, comments, scheduled follow-ups and Email follow-ups. ADDITIVE only: no
-- existing row changes meaning, and nothing is sent by this migration. Both auto toggles stay OFF.

ALTER TABLE `interested_leads`
    ADD COLUMN `industryConfirmed` BOOLEAN NULL,
    ADD COLUMN `industryConfidence` DOUBLE NULL,
    ADD COLUMN `industryConfirmedByEmail` VARCHAR(191) NULL,
    ADD COLUMN `industryConfirmedAt` DATETIME(3) NULL,
    ADD COLUMN `aiComment` VARCHAR(500) NULL,
    ADD COLUMN `transcriptComment` VARCHAR(500) NULL,
    ADD COLUMN `scheduledAt` DATETIME(3) NULL,
    ADD COLUMN `scheduledByEmail` VARCHAR(191) NULL;
CREATE INDEX `interested_leads_status_scheduledAt_idx` ON `interested_leads`(`status`, `scheduledAt`);

ALTER TABLE `followup_industries`
    ADD COLUMN `emailAutoSend` BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE `interested_leads_settings`
    ADD COLUMN `emailAutoEnabled` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `emailAutoFromAt` DATETIME(3) NULL,
    ADD COLUMN `emailAutoDailyCap` INTEGER NOT NULL DEFAULT 20,
    ADD COLUMN `emailTestMode` BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN `emailTestAllowlist` JSON NULL,
    ADD COLUMN `emailNextAutoSendAt` DATETIME(3) NULL;

-- CreateTable
CREATE TABLE `followup_email_templates` (
    `id` VARCHAR(191) NOT NULL,
    `industryId` VARCHAR(191) NOT NULL DEFAULT '',
    `language` VARCHAR(8) NOT NULL,
    `templateId` VARCHAR(191) NOT NULL,
    `approvedAt` DATETIME(3) NULL,
    `approvedByEmail` VARCHAR(191) NULL,
    `createdByEmail` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `followup_email_templates_industryId_language_key`(`industryId`, `language`),
    INDEX `followup_email_templates_templateId_idx`(`templateId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `interested_leads_emails` (
    `id` VARCHAR(191) NOT NULL,
    `leadId` VARCHAR(191) NOT NULL,
    `email` VARCHAR(191) NULL,
    `contactId` VARCHAR(191) NULL,
    `status` VARCHAR(20) NOT NULL DEFAULT 'new',
    `reason` VARCHAR(300) NULL,
    `templateId` VARCHAR(191) NULL,
    `sentVia` VARCHAR(8) NULL,
    `attempts` INTEGER NOT NULL DEFAULT 0,
    `batchId` VARCHAR(191) NULL,
    `scheduledAt` DATETIME(3) NULL,
    `scheduledByEmail` VARCHAR(191) NULL,
    `claimedAt` DATETIME(3) NULL,
    `sentByEmail` VARCHAR(191) NULL,
    `sentAt` DATETIME(3) NULL,
    `result` VARCHAR(16) NULL,
    `resultAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `interested_leads_emails_leadId_key`(`leadId`),
    INDEX `interested_leads_emails_status_createdAt_idx`(`status`, `createdAt`),
    INDEX `interested_leads_emails_status_scheduledAt_idx`(`status`, `scheduledAt`),
    INDEX `interested_leads_emails_sentVia_claimedAt_idx`(`sentVia`, `claimedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
