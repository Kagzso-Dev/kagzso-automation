-- Automation → LinkedIn Inbox → Settings → Run DM: Run DM's own settings (on/off, helper address, helper token hash,
-- caps, gap, working hours, time zone, fallback company / position). ADDS 16 columns, each with a safe default, to the
-- Inbox's own table linkedin_inbox_settings; no existing column is changed and no other table is touched. Run DM
-- starts OFF (runDmEnabled = false) until an admin turns it on. Written only by /api/automation/linkedin-inbox.
-- Undo: down.sql.

-- AlterTable
ALTER TABLE `linkedin_inbox_settings` ADD COLUMN `runDmDailyDmCap` INTEGER NOT NULL DEFAULT 20,
    ADD COLUMN `runDmDailyRequestCap` INTEGER NOT NULL DEFAULT 10,
    ADD COLUMN `runDmEnabled` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `runDmEndTime` VARCHAR(5) NOT NULL DEFAULT '18:00',
    ADD COLUMN `runDmFallbackCompany` VARCHAR(100) NULL,
    ADD COLUMN `runDmFallbackPosition` VARCHAR(100) NULL,
    ADD COLUMN `runDmGapMaxSeconds` INTEGER NOT NULL DEFAULT 180,
    ADD COLUMN `runDmGapMinSeconds` INTEGER NOT NULL DEFAULT 60,
    ADD COLUMN `runDmHelperTokenAt` DATETIME(3) NULL,
    ADD COLUMN `runDmHelperTokenBy` VARCHAR(191) NULL,
    ADD COLUMN `runDmHelperTokenHash` VARCHAR(64) NULL,
    ADD COLUMN `runDmHelperTokenHint` VARCHAR(4) NULL,
    ADD COLUMN `runDmHelperUrl` VARCHAR(200) NULL,
    ADD COLUMN `runDmStartTime` VARCHAR(5) NOT NULL DEFAULT '10:00',
    ADD COLUMN `runDmTimezone` VARCHAR(64) NOT NULL DEFAULT 'Asia/Kolkata',
    ADD COLUMN `runDmWeeklyRequestCap` INTEGER NOT NULL DEFAULT 60;

