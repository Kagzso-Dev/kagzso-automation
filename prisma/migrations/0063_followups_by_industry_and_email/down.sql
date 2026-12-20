-- Reverse 0063 (run by hand). Stop the API and worker first, with the code before 0063 deployed. Industry confirmations,
-- comments, waiting schedules, the email template per industry and the email follow-up history are lost.
DROP TABLE `interested_leads_emails`;
DROP TABLE `followup_email_templates`;
ALTER TABLE `interested_leads_settings`
    DROP COLUMN `emailAutoEnabled`,
    DROP COLUMN `emailAutoFromAt`,
    DROP COLUMN `emailAutoDailyCap`,
    DROP COLUMN `emailTestMode`,
    DROP COLUMN `emailTestAllowlist`,
    DROP COLUMN `emailNextAutoSendAt`;
ALTER TABLE `followup_industries` DROP COLUMN `emailAutoSend`;
DROP INDEX `interested_leads_status_scheduledAt_idx` ON `interested_leads`;
ALTER TABLE `interested_leads`
    DROP COLUMN `industryConfirmed`,
    DROP COLUMN `industryConfidence`,
    DROP COLUMN `industryConfirmedByEmail`,
    DROP COLUMN `industryConfirmedAt`,
    DROP COLUMN `aiComment`,
    DROP COLUMN `transcriptComment`,
    DROP COLUMN `scheduledAt`,
    DROP COLUMN `scheduledByEmail`;
-- Then: DELETE FROM `_prisma_migrations` WHERE `migration_name` = '0063_followups_by_industry_and_email';
