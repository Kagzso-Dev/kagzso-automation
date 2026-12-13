-- Reverse 0060_whatsapp_template_location (run by hand). Stop the API and worker first, with the code before 0060
-- deployed. Stored header types, default locations and per-batch locations are lost; LOCATION templates can't be sent.
ALTER TABLE `whatsapp_send_batches` DROP COLUMN `headerLocation`;
ALTER TABLE `whatsapp_templates` DROP COLUMN `headerType`, DROP COLUMN `headerLocation`;
-- Then: DELETE FROM `_prisma_migrations` WHERE `migration_name` = '0060_whatsapp_template_location';
