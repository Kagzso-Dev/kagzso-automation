-- 0054_interested_leads_contacts — Interested leads, Phase 2a: move real interested leads to WhatsApp Contacts with an
-- "Interested: <field>" tag, a feature opt-out / suppression list, and the "Wrong lead" (false-positive) flag.
--
-- ADDITIVE: two new tables (interested_leads_suppressions, whatsapp_contact_tags) and new NULLABLE columns on
-- interested_leads (created by 0053, this feature's own table). whatsapp_contacts and every other existing table are
-- untouched: no column, no foreign key, no data change. Reversible: down.sql.

-- AlterTable
ALTER TABLE `interested_leads` ADD COLUMN `contactAt` DATETIME(3) NULL,
    ADD COLUMN `contactId` VARCHAR(191) NULL,
    ADD COLUMN `contactNote` VARCHAR(300) NULL,
    ADD COLUMN `contactResult` VARCHAR(16) NULL,
    ADD COLUMN `qualifiedAt` DATETIME(3) NULL,
    ADD COLUMN `qualifiedBy` VARCHAR(8) NULL,
    ADD COLUMN `wrongLeadAt` DATETIME(3) NULL,
    ADD COLUMN `wrongLeadByEmail` VARCHAR(191) NULL;

-- CreateTable
CREATE TABLE `interested_leads_suppressions` (
    `id` VARCHAR(191) NOT NULL,
    `phone` VARCHAR(20) NOT NULL,
    `reason` VARCHAR(16) NOT NULL,
    `leadId` VARCHAR(191) NULL,
    `note` VARCHAR(300) NULL,
    `addedByEmail` VARCHAR(191) NULL,
    `addedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `interested_leads_suppressions_phone_key`(`phone`),
    INDEX `interested_leads_suppressions_reason_addedAt_idx`(`reason`, `addedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `whatsapp_contact_tags` (
    `id` VARCHAR(191) NOT NULL,
    `contactId` VARCHAR(191) NOT NULL,
    `phone` VARCHAR(20) NOT NULL,
    `label` VARCHAR(80) NOT NULL,
    `kind` VARCHAR(16) NOT NULL DEFAULT 'interested',
    `field` VARCHAR(60) NULL,
    `callDate` DATETIME(3) NULL,
    `callLanguage` VARCHAR(8) NULL,
    `sourceCallId` VARCHAR(191) NULL,
    `leadId` VARCHAR(191) NULL,
    `createdByEmail` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `whatsapp_contact_tags_label_idx`(`label`),
    INDEX `whatsapp_contact_tags_phone_idx`(`phone`),
    INDEX `whatsapp_contact_tags_leadId_idx`(`leadId`),
    UNIQUE INDEX `whatsapp_contact_tags_contactId_label_key`(`contactId`, `label`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `interested_leads_qualifiedBy_qualifiedAt_idx` ON `interested_leads`(`qualifiedBy`, `qualifiedAt`);

