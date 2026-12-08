// Auto-remove finished contacts (migration 0048): the pure rules. The database behaviour (archive on send, failed send
// stays, re-import skipped, Restore) is checked end to end against a throwaway database, not here.
import { describe, expect, it } from "vitest";
import {
  ARCHIVE_REASONS,
  archiveReasonForCallStage,
  archiveReasonLabel,
  listAiCallCustomersQuery,
  listContactsQuery,
  listWhatsAppContactsQuery,
  removeAfterSendLabel,
  sendScheduleInputSchema,
} from "@dispatch/shared";

const base = {
  frequency: "daily",
  windowStart: "09:00",
  windowEnd: "17:00",
  timezone: "Asia/Kolkata",
  templateId: "t1",
};

describe("Remove contact from list after send: the switch", () => {
  it("is OFF by default, so a schedule saved without it changes nothing", () => {
    expect(sendScheduleInputSchema.parse(base).removeAfterSend).toBe(false);
  });

  it("can be turned on per schedule", () => {
    expect(sendScheduleInputSchema.parse({ ...base, removeAfterSend: true }).removeAfterSend).toBe(true);
  });

  it("has the call wording for call schedules", () => {
    expect(removeAfterSendLabel(false)).toBe("Remove contact from list after send");
    expect(removeAfterSendLabel(true)).toBe("Remove contact after Interested / Not interested");
  });
});

describe("calls: which results archive", () => {
  it("Interested and Not interested leave the list", () => {
    expect(archiveReasonForCallStage("INTERESTED")).toBe("interested");
    expect(archiveReasonForCallStage("NOT_INTERESTED")).toBe("not_interested");
  });

  it.each(["NO_ANSWER", "FAILED", "CALLBACK_REQUESTED", "FOLLOW_UP_NEEDED", "NOT_CALLED", "QUEUED", "CALLING", "DO_NOT_CALL", null])(
    "%s stays in the list (retried by the next run)",
    (stage) => {
      expect(archiveReasonForCallStage(stage)).toBeNull();
    },
  );
});

describe("reasons and filters", () => {
  it("the three reasons have labels", () => {
    expect(ARCHIVE_REASONS).toEqual(["sent", "interested", "not_interested"]);
    expect(archiveReasonLabel("sent")).toBe("Sent");
    expect(archiveReasonLabel("not_interested")).toBe("Not interested");
    expect(archiveReasonLabel(null)).toBe("Archived");
  });

  it("each page's status filter accepts ARCHIVED and still the old values", () => {
    expect(listContactsQuery.parse({ status: "ARCHIVED" }).status).toBe("ARCHIVED");
    expect(listContactsQuery.parse({ status: "BOUNCED" }).status).toBe("BOUNCED");
    expect(listWhatsAppContactsQuery.parse({ status: "ARCHIVED" }).status).toBe("ARCHIVED");
    expect(listWhatsAppContactsQuery.parse({ status: "PAUSED" }).status).toBe("PAUSED");
    expect(listAiCallCustomersQuery.parse({ stage: "ARCHIVED" }).stage).toBe("ARCHIVED");
    expect(listAiCallCustomersQuery.parse({ stage: "INTERESTED" }).stage).toBe("INTERESTED");
    expect(() => listContactsQuery.parse({ status: "NOPE" })).toThrow();
  });
});
