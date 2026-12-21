-- Reverse 0067 (run by hand). Stop the API and worker first, with the code before 0067 deployed. The ticked stages, the
-- random delay and who added a lead by hand are lost. The leads of other stages stay as rows: delete them on the
-- WhatsApp follow-ups page BEFORE going back, because the older code reads every lead as an Interested one.
DROP INDEX `interested_leads_stage_createdAt_idx` ON `interested_leads`;
ALTER TABLE `interested_leads_auto` DROP COLUMN `sendNotBefore`;
ALTER TABLE `interested_leads` DROP COLUMN `addedByEmail`, DROP COLUMN `stage`;
ALTER TABLE `interested_leads_settings`
    DROP COLUMN `randomDelayMaxSec`,
    DROP COLUMN `randomDelayMinSec`,
    DROP COLUMN `randomDelayEnabled`,
    DROP COLUMN `autoStages`;
-- Then: DELETE FROM `_prisma_migrations` WHERE `migration_name` = '0067_auto_whatsapp_stages';
