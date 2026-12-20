-- Reverse 0065 (run by hand). Stop the API and worker first, with the code before 0065 deployed. The chosen WhatsApp
-- default messages, the four options, and why a default message was used are lost.
ALTER TABLE `interested_leads_emails` DROP COLUMN `defaultUsed`;
ALTER TABLE `interested_leads_auto` DROP COLUMN `defaultUsed`;
ALTER TABLE `interested_leads_settings`
    DROP COLUMN `waDefaultCopies`,
    DROP COLUMN `waDefaultMissingFromAt`,
    DROP COLUMN `waDefaultUnclearFromAt`,
    DROP COLUMN `emailDefaultMissingFromAt`,
    DROP COLUMN `emailDefaultUnclearFromAt`;
-- Then: DELETE FROM `_prisma_migrations` WHERE `migration_name` = '0065_default_message';
