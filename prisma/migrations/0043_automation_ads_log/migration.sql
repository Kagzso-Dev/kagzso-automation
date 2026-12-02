-- Ad creation on the Instagram Automation page (ENABLE_AUTOMATION + ENABLE_AD_CREATION). One row per "Create ad":
-- the Meta ids of the ad set, creative and ad it made (all created PAUSED), the outcome, who did it and when, and
-- whether it was published later. A row whose later step failed keeps the ids of what was already made
-- (status orphaned_paused): nothing is ever deleted on Meta automatically. Written only by
-- /api/automation/instagram/ads.
-- ONE NEW table only: no existing table is altered or dropped, and there is no foreign key (users are a snapshot,
-- so deleting a user is unaffected). Undo: down.sql.

-- CreateTable
CREATE TABLE `automation_ads_log` (
    `id` VARCHAR(191) NOT NULL,
    `buildId` VARCHAR(64) NOT NULL,
    `platform` VARCHAR(16) NOT NULL DEFAULT 'instagram',
    `adName` VARCHAR(255) NOT NULL,
    `campaignId` VARCHAR(64) NULL,
    `campaignName` VARCHAR(255) NULL,
    `adsetId` VARCHAR(64) NULL,
    `creativeId` VARCHAR(64) NULL,
    `adId` VARCHAR(64) NULL,
    `format` VARCHAR(16) NULL,
    `mediaRefs` VARCHAR(2000) NULL,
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

    UNIQUE INDEX `automation_ads_log_buildId_key`(`buildId`),
    INDEX `automation_ads_log_platform_createdAt_idx`(`platform`, `createdAt`),
    INDEX `automation_ads_log_adId_idx`(`adId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
