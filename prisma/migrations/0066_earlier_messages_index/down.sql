-- Reverse 0066 (run by hand). Only the two indexes go; the app works without them, slower.
DROP INDEX `whatsapp_sends_phone_idx` ON `whatsapp_sends`;
DROP INDEX `ManualSendBatchItem_email_idx` ON `ManualSendBatchItem`;
-- Then: DELETE FROM `_prisma_migrations` WHERE `migration_name` = '0066_earlier_messages_index';
