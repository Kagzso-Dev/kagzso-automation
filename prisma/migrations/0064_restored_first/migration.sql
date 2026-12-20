-- Restored contacts come first in their list. ADDITIVE ONLY: one nullable column (and its index) on four tables. No row is
-- changed: every existing row stays NULL = never restored, so every list keeps its order until something is restored.
-- createdAt and every other date stay as they are. Undo: down.sql.

ALTER TABLE `Contact` ADD COLUMN `restoredAt` DATETIME(3) NULL;
CREATE INDEX `Contact_restoredAt_idx` ON `Contact`(`restoredAt`);

ALTER TABLE `whatsapp_contacts` ADD COLUMN `restoredAt` DATETIME(3) NULL;
CREATE INDEX `whatsapp_contacts_restoredAt_idx` ON `whatsapp_contacts`(`restoredAt`);

ALTER TABLE `ai_call_customers` ADD COLUMN `restoredAt` DATETIME(3) NULL;
CREATE INDEX `ai_call_customers_restoredAt_idx` ON `ai_call_customers`(`restoredAt`);

ALTER TABLE `interested_leads` ADD COLUMN `restoredAt` DATETIME(3) NULL;
CREATE INDEX `interested_leads_restoredAt_idx` ON `interested_leads`(`restoredAt`);
