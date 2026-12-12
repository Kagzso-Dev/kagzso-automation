-- Reverse 0059_interested_leads_soft_delete (run by hand). Stop the API and worker first, with the code before 0059
-- deployed. Deleted leads become visible again.
ALTER TABLE `interested_leads` DROP COLUMN `deletedAt`, DROP COLUMN `deletedByEmail`;
-- Then: DELETE FROM `_prisma_migrations` WHERE `migration_name` = '0059_interested_leads_soft_delete';
