-- Rollback for 0053_interested_leads (not run by Prisma; apply by hand). FIRST set the mode to Off in Settings →
-- Interested leads, unset INTERESTED_LEADS_CONSENT_QUESTION (and republish any agent that got the question) and
-- restart the API and the worker: with the tables gone the Interested leads page and Settings section show "run migration 0053", the worker's
-- Interested leads tick logs one warning and does nothing.
--
-- Drops the five Interested leads tables (its leads, analyses and consent evidence, send log, Shadow decisions,
-- settings and audit log are lost). No other table is touched: calls, WhatsApp contacts, templates, sends and the WhatsApp Inbox are not affected,
-- and messages already sent stay in the Send Queue history.
--
-- Then remove 0053 from Prisma's history, or the next `prisma migrate deploy` skips it:
--   DELETE FROM `_prisma_migrations` WHERE `migration_name` = '0053_interested_leads';
DROP TABLE IF EXISTS `interested_leads_events`;
DROP TABLE IF EXISTS `interested_leads_shadow`;
DROP TABLE IF EXISTS `interested_leads_sends`;
DROP TABLE IF EXISTS `interested_leads`;
DROP TABLE IF EXISTS `interested_leads_settings`;
