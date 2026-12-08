-- Auto-remove finished contacts (archive, never a hard delete). ADDITIVE ONLY: nothing is dropped or renamed.
--   * archivedAt / archiveReason on Contact (email), whatsapp_contacts and ai_call_customers.
--   * Every existing row stays NULL = not archived, so nothing changes until a schedule's
--     "Remove contact from list after send" switch (default OFF) archives someone.
-- Undo: down.sql.

-- AlterTable
ALTER TABLE `Contact` ADD COLUMN `archivedAt` DATETIME(3) NULL,
    ADD COLUMN `archiveReason` VARCHAR(16) NULL;

-- AlterTable
ALTER TABLE `whatsapp_contacts` ADD COLUMN `archivedAt` DATETIME(3) NULL,
    ADD COLUMN `archiveReason` VARCHAR(16) NULL;

-- AlterTable
ALTER TABLE `ai_call_customers` ADD COLUMN `archivedAt` DATETIME(3) NULL,
    ADD COLUMN `archiveReason` VARCHAR(16) NULL;

-- CreateIndex
CREATE INDEX `Contact_archivedAt_idx` ON `Contact`(`archivedAt`);

-- CreateIndex
CREATE INDEX `whatsapp_contacts_archivedAt_idx` ON `whatsapp_contacts`(`archivedAt`);

-- CreateIndex
CREATE INDEX `ai_call_customers_language_archivedAt_idx` ON `ai_call_customers`(`language`, `archivedAt`);
