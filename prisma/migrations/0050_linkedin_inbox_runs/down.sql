-- Rollback for 0050_linkedin_inbox_runs (not run by Prisma; apply by hand). Set LINKEDIN_FULL_AUTO_ENABLED=false and
-- restart the API FIRST: with the flag off nothing reads or writes these tables and Run DM is hidden.
--
-- Drops the two Run DM tables (the history of runs and their step logs is lost). The queue, its results and every
-- other LinkedIn Inbox table (0049) are untouched, and so is every other table. Nothing on LinkedIn is affected.
--
-- Then remove 0050 from Prisma's history, or the next `prisma migrate deploy` skips it:
--   DELETE FROM `_prisma_migrations` WHERE `migration_name` = '0050_linkedin_inbox_runs';
DROP TABLE IF EXISTS `linkedin_inbox_run_steps`;
DROP TABLE IF EXISTS `linkedin_inbox_runs`;
