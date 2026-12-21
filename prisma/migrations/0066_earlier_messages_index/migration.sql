-- "Already received" check: find every WhatsApp message of a number and every email of an address without reading the
-- whole table. Indexes only: no data and no column is changed.
CREATE INDEX `whatsapp_sends_phone_idx` ON `whatsapp_sends`(`phone`);
CREATE INDEX `ManualSendBatchItem_email_idx` ON `ManualSendBatchItem`(`email`);
