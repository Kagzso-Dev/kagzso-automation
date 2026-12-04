-- Ad creation on the LinkedIn Automation page (ENABLE_AUTOMATION + ENABLE_LINKEDIN_AD_CREATION). One row per
-- "Create ad": the LinkedIn ids of what it made or used (campaign group, campaign, post, creative — everything created
-- as DRAFT), which of them were created here, the outcome, who did it and when, and whether it was published later.
-- A row whose later step failed keeps the ids of what was already made (status orphaned_draft): nothing is ever
-- deleted on LinkedIn automatically. Written only by /api/automation/linkedin/ads.
-- ONE NEW table only: no existing table is altered or dropped, and there is no foreign key (users are a snapshot,
-- so deleting a user is unaffected). Undo: down.sql.

-- CreateTable
CREATE TABLE `automation_linkedin_ads_log` (
    `id` VARCHAR(191) NOT NULL,
    `buildId` VARCHAR(64) NOT NULL,
    `adName` VARCHAR(255) NOT NULL,
    `objective` VARCHAR(32) NULL,
    `campaignGroupId` VARCHAR(64) NULL,
    `campaignGroupName` VARCHAR(255) NULL,
    `groupCreatedHere` BOOLEAN NOT NULL DEFAULT false,
    `campaignId` VARCHAR(64) NULL,
    `campaignName` VARCHAR(255) NULL,
    `campaignCreatedHere` BOOLEAN NOT NULL DEFAULT false,
    `postUrn` VARCHAR(128) NULL,
    `postCreatedHere` BOOLEAN NOT NULL DEFAULT false,
    `mediaUrn` VARCHAR(255) NULL,
    `format` VARCHAR(16) NULL,
    `creativeId` VARCHAR(64) NULL,
    `dailyBudget` DECIMAL(12, 2) NULL,
    `currency` VARCHAR(3) NULL,
    `endsAt` DATETIME(3) NULL,
    `status` VARCHAR(24) NOT NULL,
    `failedStep` VARCHAR(16) NULL,
    `errorCode` VARCHAR(64) NULL,
    `errorMessage` VARCHAR(1000) NULL,
    `createdById` VARCHAR(191) NOT NULL,
    `createdByEmail` VARCHAR(191) NOT NULL,
    `publishedById` VARCHAR(191) NULL,
    `publishedByEmail` VARCHAR(191) NULL,
    `publishedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `automation_linkedin_ads_log_buildId_key`(`buildId`),
    INDEX `automation_linkedin_ads_log_createdAt_idx`(`createdAt`),
    INDEX `automation_linkedin_ads_log_creativeId_idx`(`creativeId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
