-- Auto WhatsApp per call stage, the random delay, and "Add to follow-ups". ADDITIVE ONLY: no row is changed and nothing is
-- sent by this migration. The defaults keep today's behaviour: only Interested is sent, no random delay. Undo: down.sql.
--   autoStages          the ticked stages: { "FOLLOW_UP_NEEDED": the time it was turned ON, … }; NULL = Interested only
--   randomDelay…        wait a random time in this range before an automatic send (OFF; 30 to 180 seconds)
--   stage               the call's stage of a lead that is not an Interested one (NULL = Interested, as before 0067)
--   addedByEmail        the person who added the lead by hand: never sent automatically
--   sendNotBefore       the random time picked for a waiting lead

ALTER TABLE `interested_leads_settings`
    ADD COLUMN `autoStages` JSON NULL,
    ADD COLUMN `randomDelayEnabled` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `randomDelayMinSec` INTEGER NOT NULL DEFAULT 30,
    ADD COLUMN `randomDelayMaxSec` INTEGER NOT NULL DEFAULT 180;
ALTER TABLE `interested_leads`
    ADD COLUMN `stage` VARCHAR(24) NULL,
    ADD COLUMN `addedByEmail` VARCHAR(191) NULL;
ALTER TABLE `interested_leads_auto` ADD COLUMN `sendNotBefore` DATETIME(3) NULL;
CREATE INDEX `interested_leads_stage_createdAt_idx` ON `interested_leads`(`stage`, `createdAt`);
