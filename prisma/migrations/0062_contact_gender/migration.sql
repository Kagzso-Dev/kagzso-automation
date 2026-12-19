-- Contact gender guessed from the name, and where it came from. ADDITIVE only: no column or row is removed and no saved
-- gender changes. Nothing is sent or called by this migration.
--   Contact, whatsapp_contacts, linkedin_inbox_contacts, linkedin_assistant_contacts: gender (default Not specified),
--     genderSource, genderConfidence.
--   ai_call_customers (has gender already): genderSource, genderConfidence. Saved Male / Female count as set by a person
--     ("manual"), so the AI never changes them; Not specified stays to be guessed (genderSource NULL).
--   ai_agents.contactGender: new agents start as Not specified instead of Male. Saved agents keep theirs.
--   name_genders: the AI's answer per name (hashed), so no name is asked twice.
-- The worker fills genderSource NULL rows in the background (GENDER_GUESS_ENABLED). Undo: down.sql.

ALTER TABLE `Contact`
    ADD COLUMN `gender` VARCHAR(16) NOT NULL DEFAULT 'unspecified',
    ADD COLUMN `genderSource` VARCHAR(16) NULL,
    ADD COLUMN `genderConfidence` DOUBLE NULL;
CREATE INDEX `Contact_genderSource_idx` ON `Contact`(`genderSource`);

ALTER TABLE `whatsapp_contacts`
    ADD COLUMN `gender` VARCHAR(16) NOT NULL DEFAULT 'unspecified',
    ADD COLUMN `genderSource` VARCHAR(16) NULL,
    ADD COLUMN `genderConfidence` DOUBLE NULL;
CREATE INDEX `whatsapp_contacts_genderSource_idx` ON `whatsapp_contacts`(`genderSource`);

ALTER TABLE `linkedin_inbox_contacts`
    ADD COLUMN `gender` VARCHAR(16) NOT NULL DEFAULT 'unspecified',
    ADD COLUMN `genderSource` VARCHAR(16) NULL,
    ADD COLUMN `genderConfidence` DOUBLE NULL;
CREATE INDEX `linkedin_inbox_contacts_genderSource_idx` ON `linkedin_inbox_contacts`(`genderSource`);

ALTER TABLE `linkedin_assistant_contacts`
    ADD COLUMN `gender` VARCHAR(16) NOT NULL DEFAULT 'unspecified',
    ADD COLUMN `genderSource` VARCHAR(16) NULL,
    ADD COLUMN `genderConfidence` DOUBLE NULL;
CREATE INDEX `linkedin_assistant_contacts_genderSource_idx` ON `linkedin_assistant_contacts`(`genderSource`);

ALTER TABLE `ai_call_customers`
    ADD COLUMN `genderSource` VARCHAR(16) NULL,
    ADD COLUMN `genderConfidence` DOUBLE NULL;
CREATE INDEX `ai_call_customers_genderSource_idx` ON `ai_call_customers`(`genderSource`);
UPDATE `ai_call_customers` SET `genderSource` = 'manual' WHERE `gender` IN ('male', 'female');

ALTER TABLE `ai_agents` ALTER COLUMN `contactGender` SET DEFAULT 'unspecified';

-- CreateTable
CREATE TABLE `name_genders` (
    `nameKey` VARCHAR(64) NOT NULL,
    `gender` VARCHAR(16) NOT NULL,
    `confidence` DOUBLE NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    PRIMARY KEY (`nameKey`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
