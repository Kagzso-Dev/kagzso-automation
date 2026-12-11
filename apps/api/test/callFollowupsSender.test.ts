import { beforeEach, describe, expect, it, vi } from "vitest";

// Call follow-ups, Phase C — the SEPARATE sender. It writes exactly what the existing WhatsApp send path writes for
// one recipient (one batch + one QUEUED message, the template's delays from the WhatsApp config) and hands the batch
// to the SAME queue; only the placeholder values are this feature's own, positional {"1": …} like the existing path.
// The existing send path (domain/whatsappSend.ts) is not imported, called or changed.

const created: any[] = [];
const enqueued: any[] = [];
vi.mock("../src/prisma.js", () => ({
  prisma: {
    whatsAppSendBatch: {
      create: vi.fn(async (args: any) => {
        created.push(args);
        return { id: "batch-1" };
      }),
    },
  },
}));
vi.mock("../src/queue/queues.js", () => ({ enqueueWhatsAppBulkSend: vi.fn(async (job: any) => enqueued.push(job)) }));

describe("createFollowUpBatch", () => {
  beforeEach(() => {
    created.length = 0;
    enqueued.length = 0;
  });

  it("one batch with one QUEUED message in the send log, the values in placeholder order, then the existing queue", async () => {
    const { createFollowUpBatch } = await import("../src/domain/callFollowups/sender.js");
    const { whatsappConfig } = await import("../src/config/whatsapp.js");
    const id = await createFollowUpBatch({
      templateId: "tpl-flat",
      phone: "919876500001",
      whatsappContactId: "wc-1",
      name: "Ravi Kumar",
      businessName: null,
      body: "வணக்கம் Ravi, 2BHK Adyar: https://cdn.example.com/a.jpg",
      placeholders: ["first_name", "title", "photo"],
      values: { photo: "https://cdn.example.com/a.jpg", first_name: "Ravi", title: "2BHK Adyar" },
    });
    expect(id).toBe("batch-1");
    expect(created).toEqual([
      {
        data: {
          templateId: "tpl-flat",
          minDelaySec: whatsappConfig.minDelaySec,
          maxDelaySec: whatsappConfig.maxDelaySec,
          total: 1,
          items: {
            create: [
              {
                templateId: "tpl-flat",
                whatsappContactId: "wc-1",
                phone: "919876500001",
                name: "Ravi Kumar",
                businessName: null,
                body: "வணக்கம் Ravi, 2BHK Adyar: https://cdn.example.com/a.jpg",
                // The photo goes in as a LINK in a body placeholder — never an image header.
                contentVariables: { "1": "Ravi", "2": "2BHK Adyar", "3": "https://cdn.example.com/a.jpg" },
                status: "QUEUED",
                error: null,
              },
            ],
          },
        },
      },
    ]);
    expect(enqueued).toEqual([{ batchId: "batch-1" }]);
  });

  it("contentVariablesFor matches the existing worker's input (bodyComponentsFromVariables)", async () => {
    const { contentVariablesFor } = await import("../src/domain/callFollowups/sender.js");
    const { bodyComponentsFromVariables } = await import("../src/services/whatsapp.js");
    const vars = contentVariablesFor(["a", "b"], { a: "x", b: "y" });
    expect(bodyComponentsFromVariables(vars)).toEqual([{ type: "body", parameters: [{ type: "text", text: "x" }, { type: "text", text: "y" }] }]);
  });
});
