-- "Default message" for automatic WhatsApp and Email follow-ups. ADDITIVE ONLY: seven nullable columns, no row is changed
-- and nothing is sent by this migration. Every option starts OFF (NULL); a date = ON since then, and only calls analysed
-- from that moment on may get the default message. Undo: down.sql.
--   waDefaultCopies             the WhatsApp default per call language: { "ta": followup_template_copies.id, … }
--   …DefaultMissingFromAt       send the default when the industry has no approved template of its own
--   …DefaultUnclearFromAt       send the default when the industry is unclear (Manual Check)
--   defaultUsed                 why the default was used: missing | unclear (NULL = the industry's own template)

ALTER TABLE `interested_leads_settings`
    ADD COLUMN `waDefaultCopies` JSON NULL,
    ADD COLUMN `waDefaultMissingFromAt` DATETIME(3) NULL,
    ADD COLUMN `waDefaultUnclearFromAt` DATETIME(3) NULL,
    ADD COLUMN `emailDefaultMissingFromAt` DATETIME(3) NULL,
    ADD COLUMN `emailDefaultUnclearFromAt` DATETIME(3) NULL;
ALTER TABLE `interested_leads_auto` ADD COLUMN `defaultUsed` VARCHAR(16) NULL;
ALTER TABLE `interested_leads_emails` ADD COLUMN `defaultUsed` VARCHAR(16) NULL;
