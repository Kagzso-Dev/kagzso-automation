-- Reverse 0064 (run by hand). Stop the API and worker first, with the code before 0064 deployed. Only the times contacts
-- were restored are lost (the lists go back to their order by date added).
ALTER TABLE `interested_leads` DROP INDEX `interested_leads_restoredAt_idx`, DROP COLUMN `restoredAt`;
ALTER TABLE `ai_call_customers` DROP INDEX `ai_call_customers_restoredAt_idx`, DROP COLUMN `restoredAt`;
ALTER TABLE `whatsapp_contacts` DROP INDEX `whatsapp_contacts_restoredAt_idx`, DROP COLUMN `restoredAt`;
ALTER TABLE `Contact` DROP INDEX `Contact_restoredAt_idx`, DROP COLUMN `restoredAt`;
-- Then: DELETE FROM `_prisma_migrations` WHERE `migration_name` = '0064_restored_first';
