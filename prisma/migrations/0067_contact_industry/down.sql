-- Undo 0067. Run only after the API, worker and web are back on the previous version. The industries saved since are lost;
-- business names are not touched.
ALTER TABLE `ai_call_customers` DROP COLUMN `industry`;
ALTER TABLE `whatsapp_contacts` DROP COLUMN `industry`;
ALTER TABLE `Contact` DROP COLUMN `industry`;
-- Then: DELETE FROM `_prisma_migrations` WHERE `migration_name` = '0067_contact_industry';
