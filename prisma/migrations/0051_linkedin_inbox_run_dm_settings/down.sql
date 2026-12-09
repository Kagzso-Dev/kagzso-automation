-- Rollback for 0051_linkedin_inbox_run_dm_settings (not run by Prisma; apply by hand). Set
-- LINKEDIN_FULL_AUTO_ENABLED=false and restart the API FIRST, and deploy code from before 0051 (the 0051 code reads
-- these columns).
--
-- Drops only the 16 Run DM settings columns (their values, including the helper token hash, are lost). Every other
-- column of linkedin_inbox_settings, every other LinkedIn Inbox table and every other table is untouched.
--
-- Then remove 0051 from Prisma's history, or the next `prisma migrate deploy` skips it:
--   DELETE FROM `_prisma_migrations` WHERE `migration_name` = '0051_linkedin_inbox_run_dm_settings';
ALTER TABLE `linkedin_inbox_settings`
    DROP COLUMN `runDmEnabled`,
    DROP COLUMN `runDmHelperUrl`,
    DROP COLUMN `runDmHelperTokenHash`,
    DROP COLUMN `runDmHelperTokenHint`,
    DROP COLUMN `runDmHelperTokenAt`,
    DROP COLUMN `runDmHelperTokenBy`,
    DROP COLUMN `runDmDailyDmCap`,
    DROP COLUMN `runDmDailyRequestCap`,
    DROP COLUMN `runDmWeeklyRequestCap`,
    DROP COLUMN `runDmGapMinSeconds`,
    DROP COLUMN `runDmGapMaxSeconds`,
    DROP COLUMN `runDmStartTime`,
    DROP COLUMN `runDmEndTime`,
    DROP COLUMN `runDmTimezone`,
    DROP COLUMN `runDmFallbackCompany`,
    DROP COLUMN `runDmFallbackPosition`;
