-- Google Ads (ENABLE_AUTOMATION + ENABLE_GOOGLE_ADS). One row per "Create ad": the Google Ads resource ids of what it
-- made (campaign budget, Search campaign, ad group, responsive search ad — everything created PAUSED in ONE atomic
-- request, so either all of it exists or none of it does), the schedule and budget, the outcome, who did it and when,
-- and whether it was published later. Nothing is ever removed on Google automatically. Written only by
-- /api/automation/google-ads.
-- ONE NEW table only: no existing table is altered or dropped, and there is no foreign key (users are a snapshot,
-- so deleting a user is unaffected). Undo: down.sql.

-- CreateTable
CREATE TABLE `automation_google_ads_log` (
    `id` VARCHAR(191) NOT NULL,
    `buildId` VARCHAR(64) NOT NULL,
    `customerId` VARCHAR(16) NOT NULL,
    `adName` VARCHAR(255) NOT NULL,
    `campaignId` VARCHAR(32) NULL,
    `campaignName` VARCHAR(255) NULL,
    `budgetId` VARCHAR(32) NULL,
    `adGroupId` VARCHAR(32) NULL,
    `adId` VARCHAR(32) NULL,
    `keywordCount` INTEGER NOT NULL DEFAULT 0,
    `dailyBudget` DECIMAL(12, 2) NULL,
    `currency` VARCHAR(3) NULL,
    `startDate` VARCHAR(10) NULL,
    `endDate` VARCHAR(10) NULL,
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

    UNIQUE INDEX `automation_google_ads_log_buildId_key`(`buildId`),
    INDEX `automation_google_ads_log_createdAt_idx`(`createdAt`),
    INDEX `automation_google_ads_log_campaignId_idx`(`campaignId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
