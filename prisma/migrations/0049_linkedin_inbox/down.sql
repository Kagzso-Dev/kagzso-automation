-- Rollback for 0049_linkedin_inbox (not run by Prisma; apply by hand). Set ENABLE_LINKEDIN_INBOX=false (and
-- LINKEDIN_FULL_AUTO_ENABLED=false) and restart the API FIRST: with the flag off nothing reads or writes these tables,
-- there is no "LinkedIn Inbox" menu item or button, and every /api/automation/linkedin-inbox endpoint answers 404.
--
-- Drops the six LinkedIn Inbox tables (their templates, contacts, queue, log, settings and audit trail are lost).
-- No other table is touched. Media files under LINKEDIN_INBOX_MEDIA_DIR are left on disk; delete that folder by hand.
-- Nothing on LinkedIn is affected (messages and invitations already sent stay sent).
--
-- Then remove 0049 from Prisma's history, or the next `prisma migrate deploy` skips it:
--   DELETE FROM `_prisma_migrations` WHERE `migration_name` = '0049_linkedin_inbox';
DROP TABLE IF EXISTS `linkedin_inbox_media`;
DROP TABLE IF EXISTS `linkedin_inbox_templates`;
DROP TABLE IF EXISTS `linkedin_inbox_actions`;
DROP TABLE IF EXISTS `linkedin_inbox_contacts`;
DROP TABLE IF EXISTS `linkedin_inbox_settings`;
DROP TABLE IF EXISTS `linkedin_inbox_events`;
