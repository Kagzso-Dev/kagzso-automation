-- Interested leads (Interested customer → WhatsApp; Settings → Interested leads, default Off). PHASE 1: one settings
-- row (mode Off / Review first / Shadow / Full auto, the limits, the sending window 9:00-21:00 IST, the Shadow → Full
-- auto requirement), the leads found in finished AI calls (with the AI analysis and the CONSENT EVIDENCE: the exact
-- transcript lines, the call id and the times), a send log (one row per WhatsApp send attempt and its result), Shadow
-- mode's "would send" decisions, and an audit log (mode and settings changes: who, when, old → new).
-- FIVE NEW tables only: no existing table is altered or dropped, and there are no foreign keys to or from any other
-- table (ai_call_logs, whatsapp_templates and whatsapp_sends are only referenced by id and read). Written only by
-- apps/api/src/domain/interestedLeads. Undo: down.sql.

-- CreateTable
CREATE TABLE `interested_leads_settings` (
    `id` VARCHAR(16) NOT NULL,
    `mode` VARCHAR(16) NOT NULL DEFAULT 'off',
    `confidenceThreshold` DOUBLE NOT NULL DEFAULT 0.85,
    `dailyCap` INTEGER NOT NULL DEFAULT 50,
    `gapMinSec` INTEGER NOT NULL DEFAULT 20,
    `gapMaxSec` INTEGER NOT NULL DEFAULT 60,
    `startTime` VARCHAR(5) NOT NULL DEFAULT '09:00',
    `endTime` VARCHAR(5) NOT NULL DEFAULT '21:00',
    `timezone` VARCHAR(64) NOT NULL DEFAULT 'Asia/Kolkata',
    `fields` JSON NULL,
    `templateMap` JSON NULL,
    `optOutPausePct` DOUBLE NOT NULL DEFAULT 3,
    `failurePauseCount` INTEGER NOT NULL DEFAULT 3,
    `shadowMinDays` INTEGER NOT NULL DEFAULT 7,
    `shadowMinDecisions` INTEGER NOT NULL DEFAULT 50,
    `shadowStartedAt` DATETIME(3) NULL,
    `shadowEndedAt` DATETIME(3) NULL,
    `scanFrom` DATETIME(3) NULL,
    `scanCursor` DATETIME(3) NULL,
    `updatedByEmail` VARCHAR(191) NULL,
    `updatedAt` DATETIME(3) NOT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `interested_leads` (
    `id` VARCHAR(191) NOT NULL,
    `callLogId` VARCHAR(191) NOT NULL,
    `phone` VARCHAR(20) NOT NULL,
    `waPhone` VARCHAR(20) NULL,
    `customerName` VARCHAR(160) NULL,
    `language` VARCHAR(8) NOT NULL DEFAULT 'en',
    `callDate` DATETIME(3) NOT NULL,
    `callOutcome` VARCHAR(32) NULL,
    `status` VARCHAR(20) NOT NULL DEFAULT 'analysing',
    `reason` VARCHAR(300) NULL,
    `interested` BOOLEAN NULL,
    `whatsappConsent` BOOLEAN NULL,
    `confidence` DOUBLE NULL,
    `field` VARCHAR(60) NULL,
    `snippet` VARCHAR(500) NULL,
    `analysisError` VARCHAR(300) NULL,
    `analysedAt` DATETIME(3) NULL,
    `consentLines` JSON NULL,
    `consentCallId` VARCHAR(191) NULL,
    `consentAt` DATETIME(3) NULL,
    `consentSavedAt` DATETIME(3) NULL,
    `consentSource` VARCHAR(8) NULL,
    `consentByEmail` VARCHAR(191) NULL,
    `templateId` VARCHAR(191) NULL,
    `sentVia` VARCHAR(8) NULL,
    `sendAttempts` INTEGER NOT NULL DEFAULT 0,
    `whatsappSendId` VARCHAR(191) NULL,
    `sentAt` DATETIME(3) NULL,
    `result` VARCHAR(16) NULL,
    `resultAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `interested_leads_callLogId_key`(`callLogId`),
    INDEX `interested_leads_status_createdAt_idx`(`status`, `createdAt`),
    INDEX `interested_leads_waPhone_idx`(`waPhone`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `interested_leads_sends` (
    `id` VARCHAR(191) NOT NULL,
    `leadId` VARCHAR(191) NOT NULL,
    `attempt` INTEGER NOT NULL,
    `via` VARCHAR(8) NOT NULL,
    `templateId` VARCHAR(191) NOT NULL,
    `batchId` VARCHAR(191) NULL,
    `whatsappSendId` VARCHAR(191) NULL,
    `status` VARCHAR(16) NOT NULL DEFAULT 'queued',
    `error` VARCHAR(500) NULL,
    `errorCode` VARCHAR(32) NULL,
    `sentAt` DATETIME(3) NULL,
    `deliveredAt` DATETIME(3) NULL,
    `readAt` DATETIME(3) NULL,
    `repliedAt` DATETIME(3) NULL,
    `optedOutAt` DATETIME(3) NULL,
    `createdByEmail` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `interested_leads_sends_leadId_idx`(`leadId`),
    INDEX `interested_leads_sends_via_createdAt_idx`(`via`, `createdAt`),
    INDEX `interested_leads_sends_status_idx`(`status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `interested_leads_shadow` (
    `id` VARCHAR(191) NOT NULL,
    `leadId` VARCHAR(191) NOT NULL,
    `decision` VARCHAR(16) NOT NULL,
    `code` VARCHAR(32) NULL,
    `reason` VARCHAR(300) NOT NULL,
    `waPhone` VARCHAR(20) NULL,
    `customerName` VARCHAR(160) NULL,
    `field` VARCHAR(60) NULL,
    `language` VARCHAR(8) NOT NULL,
    `templateId` VARCHAR(191) NULL,
    `confidence` DOUBLE NULL,
    `threshold` DOUBLE NOT NULL,
    `decidedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `interested_leads_shadow_leadId_key`(`leadId`),
    INDEX `interested_leads_shadow_decidedAt_idx`(`decidedAt`),
    INDEX `interested_leads_shadow_decision_decidedAt_idx`(`decision`, `decidedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `interested_leads_events` (
    `id` VARCHAR(191) NOT NULL,
    `type` VARCHAR(32) NOT NULL,
    `leadId` VARCHAR(191) NULL,
    `oldValue` VARCHAR(64) NULL,
    `newValue` VARCHAR(64) NULL,
    `detail` VARCHAR(500) NULL,
    `userId` VARCHAR(191) NULL,
    `userEmail` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `interested_leads_events_createdAt_idx`(`createdAt`),
    INDEX `interested_leads_events_type_createdAt_idx`(`type`, `createdAt`),
    INDEX `interested_leads_events_leadId_idx`(`leadId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

