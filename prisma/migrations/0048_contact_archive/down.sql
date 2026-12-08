-- Rollback for 0048_contact_archive (not run by Prisma; apply by hand, with the code before 0048 deployed).
-- Archived contacts simply reappear in their lists (nothing was deleted).
DROP INDEX `Contact_archivedAt_idx` ON `Contact`;
DROP INDEX `whatsapp_contacts_archivedAt_idx` ON `whatsapp_contacts`;
DROP INDEX `ai_call_customers_language_archivedAt_idx` ON `ai_call_customers`;
ALTER TABLE `Contact` DROP COLUMN `archivedAt`, DROP COLUMN `archiveReason`;
ALTER TABLE `whatsapp_contacts` DROP COLUMN `archivedAt`, DROP COLUMN `archiveReason`;
ALTER TABLE `ai_call_customers` DROP COLUMN `archivedAt`, DROP COLUMN `archiveReason`;
-- Then: DELETE FROM `_prisma_migrations` WHERE `migration_name` = '0048_contact_archive';
