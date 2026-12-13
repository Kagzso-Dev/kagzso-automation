-- WhatsApp LOCATION header templates. All three columns are nullable with no default: every existing template and
-- batch reads NULL, which means "no location header", so they send exactly as before.
--   whatsapp_templates.headerType      Meta header format (TEXT | IMAGE | VIDEO | DOCUMENT | LOCATION), NULL = none / unknown
--   whatsapp_templates.headerLocation  LOCATION only: default { latitude, longitude, name, address } for every send
--   whatsapp_send_batches.headerLocation  the location the send form gave for that batch (NULL = template default)
ALTER TABLE `whatsapp_templates`
    ADD COLUMN `headerType` VARCHAR(16) NULL,
    ADD COLUMN `headerLocation` JSON NULL;

ALTER TABLE `whatsapp_send_batches`
    ADD COLUMN `headerLocation` JSON NULL;
