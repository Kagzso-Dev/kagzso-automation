-- Reverse 0056_call_followups_matching (run by hand; stop the API and worker first). Drops only what 0056 added.
-- Run this BEFORE 0055's down.sql.
DROP INDEX `whatsapp_contact_tags_industryId_idx` ON `whatsapp_contact_tags`;
DROP INDEX `interested_leads_industryId_idx` ON `interested_leads`;
ALTER TABLE `whatsapp_contact_tags` DROP COLUMN `industryId`;
ALTER TABLE `interested_leads_sends` DROP COLUMN `copyId`, DROP COLUMN `listingId`;
ALTER TABLE `interested_leads`
    DROP COLUMN `agentId`,
    DROP COLUMN `budgetHint`,
    DROP COLUMN `clientId`,
    DROP COLUMN `copyId`,
    DROP COLUMN `industryId`,
    DROP COLUMN `listingId`,
    DROP COLUMN `locationHint`,
    DROP COLUMN `matchedBy`,
    DROP COLUMN `suggestedListingIds`,
    DROP COLUMN `topic`;
ALTER TABLE `interested_leads_settings` DROP COLUMN `templateMapConvertedAt`;
