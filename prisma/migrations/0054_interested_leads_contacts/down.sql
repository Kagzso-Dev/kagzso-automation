-- Reverse 0054_interested_leads_contacts (run by hand). Drops only what 0054 added; whatsapp_contacts is untouched.
-- Run this BEFORE 0053's down.sql (that one drops interested_leads). Stop the API and worker first.
DROP TABLE IF EXISTS `whatsapp_contact_tags`;
DROP TABLE IF EXISTS `interested_leads_suppressions`;
DROP INDEX `interested_leads_qualifiedBy_qualifiedAt_idx` ON `interested_leads`;
ALTER TABLE `interested_leads` DROP COLUMN `contactAt`,
    DROP COLUMN `contactId`,
    DROP COLUMN `contactNote`,
    DROP COLUMN `contactResult`,
    DROP COLUMN `qualifiedAt`,
    DROP COLUMN `qualifiedBy`,
    DROP COLUMN `wrongLeadAt`,
    DROP COLUMN `wrongLeadByEmail`;
