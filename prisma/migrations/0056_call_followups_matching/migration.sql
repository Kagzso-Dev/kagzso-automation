-- Call follow-ups Phase C: matching and the manual WhatsApp send (Review first).
-- ADDITIVE: nullable columns and two indexes, only on this feature's own tables (0053 / 0054). Nothing else changes.
-- The template-per-industry map is turned into template copies by the API once (templateMapConvertedAt), not here.
-- Reverse: down.sql (run by hand, before 0055's down.sql).

-- AlterTable
ALTER TABLE `interested_leads_settings` ADD COLUMN `templateMapConvertedAt` DATETIME(3) NULL;

-- AlterTable
ALTER TABLE `interested_leads` ADD COLUMN `agentId` VARCHAR(191) NULL,
    ADD COLUMN `budgetHint` VARCHAR(60) NULL,
    ADD COLUMN `clientId` VARCHAR(191) NULL,
    ADD COLUMN `copyId` VARCHAR(191) NULL,
    ADD COLUMN `industryId` VARCHAR(191) NULL,
    ADD COLUMN `listingId` VARCHAR(191) NULL,
    ADD COLUMN `locationHint` VARCHAR(120) NULL,
    ADD COLUMN `matchedBy` VARCHAR(16) NULL,
    ADD COLUMN `suggestedListingIds` JSON NULL,
    ADD COLUMN `topic` VARCHAR(60) NULL;

-- AlterTable
ALTER TABLE `interested_leads_sends` ADD COLUMN `copyId` VARCHAR(191) NULL,
    ADD COLUMN `listingId` VARCHAR(191) NULL;

-- AlterTable
ALTER TABLE `whatsapp_contact_tags` ADD COLUMN `industryId` VARCHAR(191) NULL;

-- CreateIndex
CREATE INDEX `interested_leads_industryId_idx` ON `interested_leads`(`industryId`);

-- CreateIndex
CREATE INDEX `whatsapp_contact_tags_industryId_idx` ON `whatsapp_contact_tags`(`industryId`);

