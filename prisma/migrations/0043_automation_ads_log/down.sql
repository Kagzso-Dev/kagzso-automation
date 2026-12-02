-- Rollback for 0043_automation_ads_log (not run by Prisma; apply by hand). Set ENABLE_AD_CREATION=false and restart
-- the API FIRST: with the flag off nothing reads or writes this table, the Instagram Automation page has no
-- "Create ad" / "Add ad" / Ads section, and every /api/automation/instagram/ads endpoint answers 404.
--
-- Drops the ad creation log (it is lost). No other table is touched. Ad sets, creatives and ads already made on Meta
-- are NOT affected — they live in the ad account; manage them in Ads Manager.
--
-- Then remove 0043 from Prisma's history, or the next `prisma migrate deploy` skips it:
--   DELETE FROM `_prisma_migrations` WHERE `migration_name` = '0043_automation_ads_log';
DROP TABLE IF EXISTS `automation_ads_log`;
