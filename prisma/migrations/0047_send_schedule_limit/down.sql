-- Rollback for 0047_send_schedule_limit (not run by Prisma; apply by hand, with the code before 0047 deployed).
-- Paused WhatsApp contacts go back to ACTIVE first, or the ENUM change below fails for them.
UPDATE `whatsapp_contacts` SET `status` = 'ACTIVE' WHERE `status` = 'PAUSED';
ALTER TABLE `whatsapp_contacts` MODIFY `status` ENUM('ACTIVE', 'UNSUBSCRIBED', 'BLOCKED') NOT NULL DEFAULT 'ACTIVE';
ALTER TABLE `scheduled_send_runs` DROP COLUMN `stopReason`, DROP COLUMN `runLimit`;
-- Then: DELETE FROM `_prisma_migrations` WHERE `migration_name` = '0047_send_schedule_limit';
