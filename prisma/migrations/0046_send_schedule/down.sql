-- Rollback for 0046_send_schedule (not run by Prisma; apply by hand). Set ENABLE_SEND_SCHEDULE,
-- ENABLE_WHATSAPP_SCHEDULE and ENABLE_CALL_SCHEDULE to false and restart the API and the worker FIRST: with them off
-- nothing reads or writes these tables, no "Scheduled sending" card shows, and every /api/send-schedule endpoint except
-- GET /config answers 404.
--
-- Drops the run log and the "already sent" ledger (both are lost; a later re-enable would treat every contact as not
-- yet sent). Emails, WhatsApp messages and calls already made, and their Send Queue / call history, are NOT affected.
-- The saved schedules live in the Setting table; remove them only if wanted:
--   DELETE FROM `Setting` WHERE `key` LIKE 'sendSchedule%';
--
-- Then remove 0046 from Prisma's history, or the next `prisma migrate deploy` skips it:
--   DELETE FROM `_prisma_migrations` WHERE `migration_name` = '0046_send_schedule';
DROP TABLE IF EXISTS `scheduled_send_ledger`;
DROP TABLE IF EXISTS `scheduled_send_runs`;
