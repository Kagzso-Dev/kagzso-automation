-- No answer retry for AI call customers (every call language). ADDITIVE ONLY: nothing is dropped or renamed.
--   * no_answer_count  : no-answers counted from call results (default 0).
--   * last_attempt_at  : when the last counted no-answer came in; the schedule's retry gap runs from it (NULL = none).
--   * no_answer_log_id : the call last counted, so one call is never counted twice (NULL = none).
-- Existing "No answer" customers get no_answer_count = 1 (their one known no-answer) and last_attempt_at = their
-- lastCalledAt, so the retry gap applies to them too. No other row is touched; updatedAt is not changed.
-- Undo: down.sql.

-- AlterTable
ALTER TABLE `ai_call_customers` ADD COLUMN `no_answer_count` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `last_attempt_at` DATETIME(3) NULL,
    ADD COLUMN `no_answer_log_id` VARCHAR(191) NULL;

-- Backfill: existing No answer customers only
UPDATE `ai_call_customers` SET `no_answer_count` = 1, `last_attempt_at` = `lastCalledAt` WHERE `stage` = 'NO_ANSWER';
