import type { Contact } from "@prisma/client";
import { cleanIndustry, displayIndustry, greetingFor, titleFor } from "@dispatch/shared";
import type { RenderVars } from "../render/render.js";

/** Flattens a contact + optional event payload into template variables. */
export function buildVars(contact: Contact, payload?: Record<string, unknown>): RenderVars {
  const custom = (contact.customFields ?? {}) as Record<string, unknown>;
  const vars: RenderVars = {
    email: contact.email,
    first_name: contact.firstName ?? "",
    last_name: contact.lastName ?? "",
    full_name: [contact.firstName, contact.lastName].filter(Boolean).join(" "),
    phone: contact.phone ?? "",
    business_name: displayIndustry(contact) ?? "", // the industry when there is one (shared industry.ts)
    status: contact.status,
    // "Hi Priya Mam", "Hi Karthik Sir", "Hi Alex" (gender not known), "Hello" (no name); {{title}} = Sir / Mam / nothing.
    greeting: greetingFor({ name: contact.firstName || contact.lastName, gender: contact.gender }),
    title: titleFor(contact.gender),
  };
  for (const [k, v] of Object.entries(custom)) {
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") vars[k] = v;
  }
  if (payload) {
    for (const [k, v] of Object.entries(payload)) {
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
        vars[`payload.${k}`] = v;
        if (!(k in vars)) vars[k] = v;
      }
    }
  }
  // {{industry}}: the saved industry, before a file's "industry" column kept as a custom field; else whatever is shown.
  // Not set when there is none, so a template that declares it is refused as before, never sent with a gap.
  const industry = cleanIndustry(contact.industry) ?? (vars.industry ? null : displayIndustry(contact));
  if (industry) vars.industry = industry;
  // Other ways a template may ask for the name. A custom field or event value with the same name keeps priority.
  for (const k of NAME_ALIASES) if (!(k in vars)) vars[k] = vars.full_name!;
  return vars;
}

const NAME_ALIASES = ["name", "Name", "customer_name", "Customer_Name", "contact_name"];
