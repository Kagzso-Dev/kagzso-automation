-- Reverse 0058_interested_leads_declined_industry (run by hand; stop the API and worker first, with the code before 0058
-- deployed). Drops only what 0058 added. Opt-out rows written meanwhile stay on the opt-out list.
ALTER TABLE `interested_leads`
    DROP COLUMN `whatsappDeclined`,
    DROP COLUMN `stopRequested`,
    DROP COLUMN `stopLine`,
    DROP COLUMN `statedBusiness`;
-- Then: DELETE FROM `_prisma_migrations` WHERE `migration_name` = '0058_interested_leads_declined_industry';
