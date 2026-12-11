-- 0055_call_followups — "WhatsApp follow-ups" after AI calls, Phase A: industries (the one list of interest fields,
-- with keywords), clients per industry, listings per client, and template COPIES (industry / client / listing /
-- placeholder mapping only; the WhatsApp template itself is never changed).
--
-- ADDITIVE: four new tables, no foreign keys, nothing on any existing table. The last statement copies the interest
-- fields saved in Settings → Interested leads (interested_leads_settings.fields, a JSON string array) into
-- followup_industries, so existing leads and their "Interested: <field>" tags keep matching. The settings row is not
-- changed (down.sql leaves it as it was). Reversible: down.sql.

-- CreateTable
CREATE TABLE `followup_industries` (
    `id` VARCHAR(191) NOT NULL,
    `name` VARCHAR(60) NOT NULL,
    `keywords` JSON NULL,
    `createdByEmail` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `followup_industries_name_key`(`name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `followup_clients` (
    `id` VARCHAR(191) NOT NULL,
    `industryId` VARCHAR(191) NOT NULL,
    `name` VARCHAR(160) NOT NULL,
    `agentIds` JSON NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `followup_clients_industryId_idx`(`industryId`),
    UNIQUE INDEX `followup_clients_industryId_name_key`(`industryId`, `name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `followup_listings` (
    `id` VARCHAR(191) NOT NULL,
    `clientId` VARCHAR(191) NOT NULL,
    `title` VARCHAR(160) NOT NULL,
    `area` VARCHAR(80) NULL,
    `location` VARCHAR(160) NULL,
    `price` VARCHAR(60) NULL,
    `details` VARCHAR(1000) NULL,
    `photoUrls` JSON NULL,
    `active` BOOLEAN NOT NULL DEFAULT true,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `followup_listings_clientId_active_idx`(`clientId`, `active`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `followup_template_copies` (
    `id` VARCHAR(191) NOT NULL,
    `name` VARCHAR(120) NOT NULL,
    `kind` VARCHAR(16) NOT NULL,
    `industryId` VARCHAR(191) NULL,
    `clientId` VARCHAR(191) NULL,
    `listingId` VARCHAR(191) NULL,
    `language` VARCHAR(8) NOT NULL,
    `sourceTemplateId` VARCHAR(191) NOT NULL,
    `metaTemplateName` VARCHAR(512) NOT NULL,
    `metaLanguageCode` VARCHAR(16) NOT NULL,
    `body` TEXT NOT NULL,
    `placeholders` JSON NOT NULL,
    `headerType` VARCHAR(16) NULL,
    `approvalAtCopy` VARCHAR(16) NOT NULL,
    `approvalStatus` VARCHAR(16) NOT NULL,
    `approvalDetail` VARCHAR(300) NULL,
    `approvalCheckedAt` DATETIME(3) NULL,
    `placeholderMap` JSON NULL,
    `createdByEmail` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `followup_template_copies_kind_industryId_language_idx`(`kind`, `industryId`, `language`),
    INDEX `followup_template_copies_sourceTemplateId_idx`(`sourceTemplateId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;


-- Existing interest fields → industries (one per distinct name; empty names skipped; same name in another case once).
INSERT IGNORE INTO `followup_industries` (`id`, `name`, `keywords`, `createdByEmail`, `createdAt`, `updatedAt`)
SELECT CONCAT('ind_', SUBSTRING(MD5(LOWER(TRIM(f.`name`))), 1, 21)), TRIM(f.`name`), NULL, 'migration 0055', CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3)
FROM `interested_leads_settings` s,
     JSON_TABLE(s.`fields`, '$[*]' COLUMNS (`name` VARCHAR(60) PATH '$')) AS f
WHERE s.`fields` IS NOT NULL AND JSON_TYPE(s.`fields`) = 'ARRAY' AND f.`name` IS NOT NULL AND TRIM(f.`name`) <> '';
