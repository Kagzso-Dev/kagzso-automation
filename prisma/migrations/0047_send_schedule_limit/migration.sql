-- Scheduled sending, WhatsApp card upgrade (ENABLE_WHATSAPP_SCHEDULE). ADDITIVE ONLY: nothing is dropped or renamed.
--   * scheduled_send_runs.stopReason: why a run ended (limit | deadline | completed | paused | cancelled | ...).
--   * scheduled_send_runs.runLimit: the "Contacts per run" the run was started with (null = no limit).
--   * whatsapp_contacts.status gets a 4th value, PAUSED ("Pause contact"): a paused contact gets no WhatsApp message
--     (scheduled or manual) until resumed. Appending an ENUM value keeps every existing row as it is.
-- Undo: down.sql.

-- AlterTable
ALTER TABLE `scheduled_send_runs` ADD COLUMN `stopReason` VARCHAR(16) NULL,
    ADD COLUMN `runLimit` INTEGER NULL;

-- AlterTable
ALTER TABLE `whatsapp_contacts` MODIFY `status` ENUM('ACTIVE', 'UNSUBSCRIBED', 'BLOCKED', 'PAUSED') NOT NULL DEFAULT 'ACTIVE';
