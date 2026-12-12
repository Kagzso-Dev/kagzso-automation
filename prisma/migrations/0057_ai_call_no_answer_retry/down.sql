-- Rollback for 0057_ai_call_no_answer_retry (not run by Prisma; apply by hand, with the code before 0057 deployed).
-- Customers moved to Not interested by the retry limit stay Not interested (their stage is kept).
ALTER TABLE `ai_call_customers` DROP COLUMN `no_answer_count`, DROP COLUMN `last_attempt_at`, DROP COLUMN `no_answer_log_id`;
-- Then: DELETE FROM `_prisma_migrations` WHERE `migration_name` = '0057_ai_call_no_answer_retry';
