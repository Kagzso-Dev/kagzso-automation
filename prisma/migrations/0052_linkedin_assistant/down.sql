-- Rollback for 0052_linkedin_assistant (not run by Prisma; apply by hand). Set LINKEDIN_OUTREACH_ASSISTANT_ENABLED=false and
-- restart the API FIRST: with the flag off nothing reads or writes these tables, there is no "LinkedIn Outreach" menu
-- item, and every /api/automation/linkedin-assistant endpoint answers 404.
--
-- Drops the five LinkedIn Outreach tables (its outreach list, templates, settings, audit trail and do-not-contact list
-- are lost). No other table is touched; LinkedIn Inbox / Run DM data is not affected. Nothing on LinkedIn is affected.
--
-- Then remove 0052 from Prisma's history, or the next `prisma migrate deploy` skips it:
--   DELETE FROM `_prisma_migrations` WHERE `migration_name` = '0052_linkedin_assistant';
DROP TABLE IF EXISTS `linkedin_assistant_events`;
DROP TABLE IF EXISTS `linkedin_assistant_do_not_contact`;
DROP TABLE IF EXISTS `linkedin_assistant_contacts`;
DROP TABLE IF EXISTS `linkedin_assistant_templates`;
DROP TABLE IF EXISTS `linkedin_assistant_settings`;
