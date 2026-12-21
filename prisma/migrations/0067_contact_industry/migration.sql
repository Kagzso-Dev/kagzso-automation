-- One "Industry" field for contacts. ADDITIVE ONLY: one nullable column on the three contact tables. No row is changed and
-- businessName stays exactly as it is: a contact without an industry keeps showing its business name. Undo: down.sql.

ALTER TABLE `Contact` ADD COLUMN `industry` VARCHAR(191) NULL;

ALTER TABLE `whatsapp_contacts` ADD COLUMN `industry` VARCHAR(191) NULL;

ALTER TABLE `ai_call_customers` ADD COLUMN `industry` VARCHAR(160) NULL;
