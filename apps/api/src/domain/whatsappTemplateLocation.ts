// LOCATION header templates (migration 0060). Meta's template has a location
// header with no location of its own: every send supplies latitude, longitude,
// name and address. The location comes from the batch (the send form's
// override), else from the template's default (WhatsApp Templates page →
// Header). A template that isn't LOCATION and a batch with no override send
// exactly as before (this returns null and the media / body path runs).

import { parseTemplateLocation, type TemplateLocation } from "@dispatch/shared";
import { headerLocationComponent, WhatsAppSendError, type TemplateComponent } from "../services/whatsapp.js";

export const LOCATION_MISSING =
  "This template has a location header but no location is set — set a default location on the WhatsApp Templates page (Header column) or enter one when sending";

/** Is this template row a LOCATION header template? */
export function isLocationTemplate(t: { headerType?: string | null }): boolean {
  return t.headerType === "LOCATION";
}

/** The location a send uses: the batch's own, else the template's default. Null when neither is complete and valid. */
export function resolveSendLocation(
  template: { headerLocation?: unknown },
  batch: { headerLocation?: unknown } | null | undefined,
): TemplateLocation | null {
  return parseTemplateLocation(batch?.headerLocation) ?? parseTemplateLocation(template.headerLocation);
}

/**
 * The header component for one message of a batch, or null when the message
 * has no location header. Throws a non-retryable WhatsAppSendError (the item
 * is marked FAILED and Meta is never called) for a LOCATION template with no
 * valid location.
 */
export function locationHeaderForSend(
  template: { headerType?: string | null; headerLocation?: unknown },
  batch: { headerLocation?: unknown },
): TemplateComponent | null {
  const loc = resolveSendLocation(template, batch);
  if (isLocationTemplate(template)) {
    if (!loc) throw new WhatsAppSendError(LOCATION_MISSING, false);
    return headerLocationComponent(loc);
  }
  // A row registered before 0060 whose Meta header is LOCATION: the send form checked Meta and stored the location
  // on the batch. Only a batch's own location counts here, never a stale template default.
  const own = parseTemplateLocation(batch.headerLocation);
  return own ? headerLocationComponent(own) : null;
}
