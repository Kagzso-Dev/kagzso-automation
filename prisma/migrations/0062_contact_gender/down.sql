-- Reverse 0062_contact_gender (run by hand). Stop the API and worker first, with the code before 0062 deployed. Every
-- gender set or guessed on email, WhatsApp and LinkedIn contacts is lost. Voicecall Contacts: guessed genders go back to
-- Not specified; the ones a person set are kept.
UPDATE `ai_call_customers` SET `gender` = 'unspecified' WHERE `genderSource` = 'llm';
DROP INDEX `ai_call_customers_genderSource_idx` ON `ai_call_customers`;
ALTER TABLE `ai_call_customers` DROP COLUMN `genderSource`, DROP COLUMN `genderConfidence`;
DROP INDEX `linkedin_assistant_contacts_genderSource_idx` ON `linkedin_assistant_contacts`;
ALTER TABLE `linkedin_assistant_contacts` DROP COLUMN `gender`, DROP COLUMN `genderSource`, DROP COLUMN `genderConfidence`;
DROP INDEX `linkedin_inbox_contacts_genderSource_idx` ON `linkedin_inbox_contacts`;
ALTER TABLE `linkedin_inbox_contacts` DROP COLUMN `gender`, DROP COLUMN `genderSource`, DROP COLUMN `genderConfidence`;
DROP INDEX `whatsapp_contacts_genderSource_idx` ON `whatsapp_contacts`;
ALTER TABLE `whatsapp_contacts` DROP COLUMN `gender`, DROP COLUMN `genderSource`, DROP COLUMN `genderConfidence`;
DROP INDEX `Contact_genderSource_idx` ON `Contact`;
ALTER TABLE `Contact` DROP COLUMN `gender`, DROP COLUMN `genderSource`, DROP COLUMN `genderConfidence`;
ALTER TABLE `ai_agents` ALTER COLUMN `contactGender` SET DEFAULT 'male';
DROP TABLE `name_genders`;
-- Then: DELETE FROM `_prisma_migrations` WHERE `migration_name` = '0062_contact_gender';
