-- Reverse 0061_interested_leads_full_auto (run by hand). Stop the API and worker first, with the code before 0061
-- deployed (and the mode not Full auto). The Full auto log, the pause, test mode, the allowlist and every industry's
-- auto-send switch are lost.
DROP TABLE `interested_leads_auto`;
ALTER TABLE `followup_industries` DROP COLUMN `autoSend`;
ALTER TABLE `interested_leads_settings`
    DROP COLUMN `pausedAt`,
    DROP COLUMN `pausedReason`,
    DROP COLUMN `pausedByEmail`,
    DROP COLUMN `testMode`,
    DROP COLUMN `testAllowlist`,
    DROP COLUMN `autoDailyCap`,
    DROP COLUMN `autoFromAt`,
    DROP COLUMN `nextAutoSendAt`;
-- Then: DELETE FROM `_prisma_migrations` WHERE `migration_name` = '0061_interested_leads_full_auto';
