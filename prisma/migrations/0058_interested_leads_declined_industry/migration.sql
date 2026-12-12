-- Interested leads: a plain "no" to WhatsApp, a stop request on the call, and the business the customer named on the call.
-- ADDITIVE: four nullable columns on this feature's own table (0053). Nothing else changes; existing rows stay NULL.
--   whatsappDeclined  true = WhatsApp was offered and the customer said no; false = the AI reported it offered, not refused;
--                     NULL = never offered, or analysed before 0058.
--   stopRequested     true = the customer asked on the call not to be messaged / contacted (a verified transcript line).
--   stopLine          that line, exactly as in the transcript.
--   statedBusiness    the business the customer said they run, in English, as the AI read it (never written anywhere else).
-- Reverse: down.sql (run by hand).

-- AlterTable
ALTER TABLE `interested_leads` ADD COLUMN `whatsappDeclined` BOOLEAN NULL,
    ADD COLUMN `stopRequested` BOOLEAN NULL,
    ADD COLUMN `stopLine` VARCHAR(300) NULL,
    ADD COLUMN `statedBusiness` VARCHAR(60) NULL;
