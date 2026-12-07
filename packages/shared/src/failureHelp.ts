// "Why it failed and what to do" (FAILURE_HELP_ENABLED, off by default; display only).
//
// One catalogue for every channel: AI calls (all languages: English, Tamil, Hindi, Kannada), WhatsApp and email.
// Each entry says, in plain words, what went wrong, the likely cause, numbered steps to fix it, who fixes it and
// whether a retry helps. explainFailure() picks an entry from what Dispatch already stores for a failed item
// (status, outcome, summary, error text, Meta error code). It reads; it never changes a status, an outcome or a
// send, and nothing here is sent anywhere.
//
// The text is fixed: no customer data, phone number, address, key or token ever goes into it. The item's own raw
// error is passed back separately (safeRawError) for the "Technical details" fold, trimmed, with phone numbers,
// email addresses and anything that looks like a key masked.
//
// WhatsApp codes were checked against Meta's error-code page
// (developers.facebook.com/docs/whatsapp/cloud-api/support/error-codes) on 2026-12-07. 131030 is NOT on that page:
// its entry is marked metaDocs: false and matched only by Meta's own error text.

export type FailureChannel = "call" | "whatsapp" | "email";

/** Who can fix it. "you" = the Dispatch admin. */
export type FailureFixer = "you" | "sarvam" | "plivo" | "meta" | "mail_provider" | "customer";

export const FAILURE_FIXER_LABELS: Record<FailureFixer, string> = {
  you: "You (admin)",
  sarvam: "Sarvam (voice provider)",
  plivo: "Plivo (phone provider)",
  meta: "Meta (WhatsApp)",
  mail_provider: "Your mail provider",
  customer: "The customer",
};

/** A link to a page that already exists. The box only shows a link; it never sends anything itself. */
export type FailureAction = "open_agent" | "ai_providers" | "whatsapp_templates" | "whatsapp_contacts" | "email_settings";

export interface FailureHelpEntry {
  code: string;
  channel: FailureChannel;
  /** Short reason, one line. */
  reason: string;
  /** Likely cause. */
  cause: string;
  /** Numbered steps to fix it (at least 2). */
  steps: string[];
  /** Who fixes it, first = most likely. */
  fixers: FailureFixer[];
  /** Retry advice. */
  retry: string;
  /** Page link to show, when such a page exists. */
  action?: FailureAction;
  /** WhatsApp only: false = the code is not on Meta's error-code page (matched by Meta's error text only). */
  metaDocs?: boolean;
}

/* ================================================================== the catalogue */

const VOICE_LOG_STEP =
  "Find this call's 'Call voice:' and 'TTS failed (…)' lines in the voice backend log (search by the call ID); they name the voice and the exact error.";
const STOCK_VOICE_STEP =
  "Open the AI agent, go to AI Voice, pick a stock voice such as Ritu, press Listen to test it, then Save and Publish the agent.";

const CALL: FailureHelpEntry[] = [
  // ---------------------------------------------------------------- voice (text-to-speech)
  {
    code: "call.tts.failed",
    channel: "call",
    reason: "The AI's voice failed, so the customer heard nothing.",
    cause:
      "The text-to-speech request (Sarvam) for the first line failed and the backup attempt failed too. Common causes: the Sarvam plan's limit was reached, the API key is wrong or expired, the chosen voice is not available (for example a cloned voice), or Sarvam was slow to answer.",
    steps: [
      "Check the Sarvam dashboard: is the API key active, and is the plan's credit or rate limit used up?",
      STOCK_VOICE_STEP,
      VOICE_LOG_STEP,
      "Make one test call to your own number before calling customers again.",
    ],
    fixers: ["you", "sarvam"],
    retry: "Retry after the voice plays with Listen. Retrying unchanged will most likely fail the same way.",
    action: "open_agent",
  },
  {
    code: "call.tts.rate_limit",
    channel: "call",
    reason: "The AI's voice was refused: too many requests (rate limit, 429).",
    cause: "The Sarvam plan's request or credit limit was reached, often because many calls or other apps share the same key.",
    steps: [
      "Check usage and limits on the Sarvam dashboard.",
      "Make sure no other process (tests, sample scripts, another server) is using the same Sarvam key.",
      "Lower the number of calls running at once or space them out.",
      "Upgrade the Sarvam plan if the limit is regularly reached.",
    ],
    fixers: ["you", "sarvam"],
    retry: "Retry in a few minutes, once usage drops.",
    action: "open_agent",
  },
  {
    code: "call.tts.auth",
    channel: "call",
    reason: "The AI's voice was refused: the Sarvam key is invalid or expired.",
    cause: "The Sarvam API key in this language's voice backend settings is wrong, expired or was revoked.",
    steps: [
      "Check the key on the Sarvam dashboard and create a new one if needed.",
      "Put the new key in this language's voice backend settings and restart that voice backend.",
      "Open the AI agent and press Listen to confirm the voice plays.",
    ],
    fixers: ["you", "sarvam"],
    retry: "Retry only after Listen works. Every call fails until the key is fixed.",
    action: "open_agent",
  },
  {
    code: "call.tts.voice_not_found",
    channel: "call",
    reason: "The AI's voice was refused: the voice is not found or not allowed on this plan.",
    cause:
      "The voice saved on the agent does not exist for this account, or the plan does not include it (cloned voices and newer voice models need their own access).",
    steps: [
      STOCK_VOICE_STEP,
      "If you need the cloned or newer voice, ask Sarvam to confirm the account has access to it.",
      VOICE_LOG_STEP,
    ],
    fixers: ["you", "sarvam"],
    retry: "Retry after switching to a voice that plays with Listen.",
    action: "open_agent",
  },
  {
    code: "call.tts.cloned_no_audio",
    channel: "call",
    reason: "The cloned voice was rejected or sent no audio in time.",
    cause: "The cloned voice did not start speaking within the time limit, and the backup stock voice did not get through either.",
    steps: [
      "Search the voice backend log for 'CLONED VOICE FALLBACK' with this call ID: it shows why the cloned voice failed.",
      STOCK_VOICE_STEP,
      "Ask Sarvam to check the cloned voice if it keeps failing.",
    ],
    fixers: ["you", "sarvam"],
    retry: "Retry with a stock voice first; go back to the cloned voice once Sarvam confirms it works.",
    action: "open_agent",
  },
  {
    code: "call.tts.language_mismatch",
    channel: "call",
    reason: "The AI's voice does not match the call's language.",
    cause: "The voice saved on the agent was made for another language, so the voice provider refused the text or could not say it.",
    steps: [
      "Open the AI agent in the same language as the call (for example the Tamil agent for a Tamil call).",
      "In AI Voice, pick a voice listed for that language, press Listen, then Save and Publish.",
      VOICE_LOG_STEP,
    ],
    fixers: ["you"],
    retry: "Retry after Listen plays the voice in the right language.",
    action: "open_agent",
  },
  {
    code: "call.tts.empty_text",
    channel: "call",
    reason: "The AI had nothing to say: the line to speak was empty.",
    cause: "The opening line or the AI's reply came out empty (for example an empty greeting, or a reply with no letters to speak).",
    steps: [
      "Open the AI agent and check that the opening line and instructions are filled in.",
      "Publish the agent again so calls use the saved text.",
      "Make one test call to your own number.",
    ],
    fixers: ["you"],
    retry: "Retry after a test call speaks the opening line.",
    action: "open_agent",
  },
  {
    code: "call.tts.timeout",
    channel: "call",
    reason: "The AI's voice took too long to answer (timeout).",
    cause: "The voice provider was slow or did not answer in time, usually a short outage or heavy load on Sarvam.",
    steps: [
      "Check Sarvam's status or dashboard for an outage.",
      "Press Listen on the AI agent to see if the voice plays now.",
      "If it keeps happening, try a stock voice such as Ritu.",
    ],
    fixers: ["sarvam", "you"],
    retry: "Usually safe to retry in a few minutes.",
    action: "open_agent",
  },
  {
    code: "call.audio_never_started",
    channel: "call",
    reason: "The call was answered, but the AI's audio never started.",
    cause: "The call's audio connection to the voice backend did not open, so no voice could be played. The voice backend may have been restarting or unreachable.",
    steps: [
      "Check that this language's voice backend is running (and was not restarted during the call).",
      "Check that the voice backend's public address is reachable by Plivo.",
      "Make one test call to your own number.",
    ],
    fixers: ["you"],
    retry: "Retry once a test call works.",
  },
  // ---------------------------------------------------------------- listening (speech-to-text)
  {
    code: "call.stt.rate_limit",
    channel: "call",
    reason: "The AI could not listen: too many requests (rate limit).",
    cause: "The Sarvam plan's speech-to-text limit was reached, often because other processes share the same key.",
    steps: [
      "Check speech-to-text usage and limits on the Sarvam dashboard.",
      "Stop other processes that use the same Sarvam key (tests, scripts, another server).",
      "Run fewer calls at the same time.",
    ],
    fixers: ["you", "sarvam"],
    retry: "Retry in a few minutes.",
  },
  {
    code: "call.stt.auth",
    channel: "call",
    reason: "The AI could not listen: the Sarvam key is invalid or expired.",
    cause: "The Sarvam API key used for speech-to-text is wrong, expired or was revoked.",
    steps: [
      "Check the key on the Sarvam dashboard and create a new one if needed.",
      "Put it in this language's voice backend settings and restart that voice backend.",
      "Make one test call to your own number.",
    ],
    fixers: ["you", "sarvam"],
    retry: "Retry only after the key is fixed.",
  },
  {
    code: "call.stt.bad_audio",
    channel: "call",
    reason: "The AI could not understand the audio (empty or garbled).",
    cause: "The customer's audio was silent, very noisy or cut up, so speech-to-text returned nothing usable.",
    steps: [
      "Listen to the call recording, if there is one, to hear what came through.",
      "Call again later; a bad line often clears up.",
      "If it happens on every call, make a test call to your own number to check the line.",
    ],
    fixers: ["customer", "plivo", "you"],
    retry: "Usually safe to retry later.",
  },
  {
    code: "call.stt.failed",
    channel: "call",
    reason: "The AI could not listen (speech-to-text error).",
    cause: "Sarvam's speech-to-text returned an error or did not answer in time.",
    steps: [
      "Check Sarvam's dashboard for limits or an outage.",
      "Check other processes sharing the same Sarvam key.",
      "Retry the call later.",
    ],
    fixers: ["sarvam", "you"],
    retry: "Usually safe to retry in a few minutes.",
  },
  // ---------------------------------------------------------------- thinking (LLM)
  {
    code: "call.llm.failed",
    channel: "call",
    reason: "The AI could not think of a reply (AI provider error).",
    cause: "The AI model provider returned an error, refused the request or ran out of quota.",
    steps: [
      "Open the AI Providers page and check the provider's key, model and status.",
      "Press Test on the provider if it offers one.",
      "If the model keeps failing, pick a different model there.",
    ],
    fixers: ["you"],
    retry: "Retry after the provider test passes.",
    action: "ai_providers",
  },
  {
    code: "call.llm.timeout",
    channel: "call",
    reason: "The AI took too long to think of a reply (timeout).",
    cause: "The AI model provider was slow or overloaded.",
    steps: [
      "Open the AI Providers page and check the provider's status.",
      "If it is often slow, pick a faster model there.",
      "Retry the call later.",
    ],
    fixers: ["you"],
    retry: "Usually safe to retry in a few minutes.",
    action: "ai_providers",
  },
  {
    code: "call.llm.empty_reply",
    channel: "call",
    reason: "The AI returned an empty reply.",
    cause: "The AI model answered with no usable text (for example it was blocked by its own safety filter).",
    steps: [
      "Open the AI Providers page and run the provider test.",
      "Check the AI agent's instructions for anything the model may refuse.",
      "If it continues, pick a different model on the AI Providers page.",
    ],
    fixers: ["you"],
    retry: "Retry after a test call gets replies.",
    action: "ai_providers",
  },
  // ---------------------------------------------------------------- phone (Plivo)
  {
    code: "call.phone.busy",
    channel: "call",
    reason: "The line was busy.",
    cause: "The customer was on another call or declined while ringing.",
    steps: ["Add a 'Call again' follow-up for a later time.", "Try a different time of day."],
    fixers: ["customer"],
    retry: "Safe to retry later.",
  },
  {
    code: "call.phone.no_answer",
    channel: "call",
    reason: "No one answered.",
    cause: "The phone rang but nobody picked up, or it was switched off or out of coverage.",
    steps: ["Add a 'Call again' follow-up for a later time.", "If several calls go unanswered, send a WhatsApp message first (with opt-in)."],
    fixers: ["customer"],
    retry: "Safe to retry later.",
  },
  {
    code: "call.phone.invalid_number",
    channel: "call",
    reason: "The phone number is not valid.",
    cause: "The number does not exist, has missing or extra digits, or has the wrong country code.",
    steps: [
      "Check the number on the customer's record (country code and digit count).",
      "Fix it, or remove the customer if the number is wrong.",
    ],
    fixers: ["you"],
    retry: "Do not retry until the number is corrected.",
  },
  {
    code: "call.phone.rejected",
    channel: "call",
    reason: "The call was rejected by the network or the customer.",
    cause: "The customer's phone or network refused the call (for example call barring or do-not-disturb).",
    steps: ["Wait a day before calling again.", "Reach the customer another way (WhatsApp with opt-in, or email)."],
    fixers: ["customer", "plivo"],
    retry: "Retry later; repeated rejections mean they should not be called again.",
  },
  {
    code: "call.phone.caller_id",
    channel: "call",
    reason: "The call was blocked because of the caller ID (the number calls come from).",
    cause: "The calling number is not set up, not verified, or not allowed for this destination in Plivo.",
    steps: [
      "Check in Plivo that the calling number is active and allowed to call this country.",
      "Check the calling number set for this language's voice backend.",
      "Make one test call to your own number.",
    ],
    fixers: ["you", "plivo"],
    retry: "Do not retry until a test call goes through.",
  },
  {
    code: "call.phone.machine",
    channel: "call",
    reason: "An answering machine or voicemail picked up.",
    cause: "The call reached voicemail, so the AI did not talk to a person.",
    steps: ["Add a 'Call again' follow-up for a different time.", "Consider a WhatsApp message (with opt-in) instead."],
    fixers: ["customer"],
    retry: "Safe to retry later.",
  },
  {
    code: "call.phone.hung_up_early",
    channel: "call",
    reason: "The customer hung up before talking.",
    cause: "The customer ended the call before the AI spoke, or right after the first line without saying anything.",
    steps: [
      "Listen to the recording, if there is one, to hear how the call opened.",
      "Check that the AI agent's opening line is short and clear.",
      "Add a 'Call again' follow-up for another time.",
    ],
    fixers: ["customer", "you"],
    retry: "Safe to retry later.",
    action: "open_agent",
  },
  {
    code: "call.phone.failed",
    channel: "call",
    reason: "The call could not be placed.",
    cause: "The phone provider or the voice backend refused or dropped the call before it connected.",
    steps: [
      "Check that this language's voice backend is running.",
      "Check the Plivo dashboard for errors on this call and for account balance.",
      "Make one test call to your own number.",
    ],
    fixers: ["you", "plivo"],
    retry: "Retry after a test call works.",
  },
  {
    code: "call.no_final_status",
    channel: "call",
    reason: "No result came back from the voice backend in time.",
    cause: "The voice backend did not report how the call ended, often because it was restarted or unreachable during the call.",
    steps: [
      "Check that this language's voice backend is running and was not restarted during the call.",
      "Look up the call in the voice backend log by its time and number.",
    ],
    fixers: ["you"],
    retry: "Safe to retry once the voice backend is running.",
  },
  {
    code: "call.skipped",
    channel: "call",
    reason: "The call was skipped, not placed.",
    cause: "The number is on the do-not-call list, or calling was paused or stopped before this call.",
    steps: [
      "Read the technical details for which one it was.",
      "Only remove a do-not-call block if the customer asked to be called again.",
    ],
    fixers: ["you"],
    retry: "Retry only if the reason no longer applies.",
  },
];

const WHATSAPP: FailureHelpEntry[] = [
  {
    code: "wa.131026",
    channel: "whatsapp",
    reason: "The message could not be delivered (Meta 131026).",
    cause:
      "The number may not have WhatsApp, the customer may not have accepted WhatsApp's latest Terms of Service, or their WhatsApp app is too old.",
    steps: [
      "Check that the number is correct and has WhatsApp.",
      "Ask the customer (by phone or email) to update WhatsApp and accept the latest terms.",
      "Send again after they confirm.",
    ],
    fixers: ["customer", "you"],
    retry: "Retrying straight away will fail the same way.",
    action: "whatsapp_contacts",
  },
  {
    code: "wa.131047",
    channel: "whatsapp",
    reason: "More than 24 hours since the customer last replied: a template is needed (Meta 131047).",
    cause: "Free-form messages can only be sent within 24 hours of the customer's last message.",
    steps: ["Send an approved template message instead.", "Once the customer replies, free-form messages work again for 24 hours."],
    fixers: ["you"],
    retry: "Do not retry as free text; send a template.",
    action: "whatsapp_templates",
  },
  {
    code: "wa.130429",
    channel: "whatsapp",
    reason: "Too many messages at once: rate limit hit (Meta 130429).",
    cause: "The WhatsApp sending speed limit for this number was reached.",
    steps: ["Wait a few minutes.", "Send in smaller batches or with a longer gap between messages."],
    fixers: ["you"],
    retry: "Safe to retry later.",
    action: "whatsapp_contacts",
  },
  {
    code: "wa.131056",
    channel: "whatsapp",
    reason: "Too many messages to the same customer in a short time (Meta 131056).",
    cause: "Several messages went to this one number too quickly.",
    steps: ["Wait before messaging this customer again.", "Messages to other numbers are not affected."],
    fixers: ["you"],
    retry: "Retry to this number later.",
  },
  {
    code: "wa.80007",
    channel: "whatsapp",
    reason: "The WhatsApp Business Account reached its rate limit (Meta 80007).",
    cause: "The account made too many requests in a short time.",
    steps: ["Wait and try again later.", "Send in smaller batches."],
    fixers: ["you", "meta"],
    retry: "Safe to retry later.",
  },
  {
    code: "wa.132001",
    channel: "whatsapp",
    reason: "The template does not exist in this language or is not approved (Meta 132001).",
    cause: "The template name, its language, or its approval status does not match what Meta has.",
    steps: [
      "Open WhatsApp Templates and use Sync / Verify with Meta.",
      "Check the template is Approved and in the language being sent.",
      "Send again with an approved template.",
    ],
    fixers: ["you", "meta"],
    retry: "Do not retry until the template shows as approved.",
    action: "whatsapp_templates",
  },
  {
    code: "wa.132000",
    channel: "whatsapp",
    reason: "The template's variables do not match (Meta 132000).",
    cause: "The number of values sent does not match the template's {{1}}, {{2}}… variables.",
    steps: [
      "Open the template and count its variables.",
      "Make sure every variable has a value for each contact (no empty fields).",
      "Send again.",
    ],
    fixers: ["you"],
    retry: "Retry after the values are fixed.",
    action: "whatsapp_templates",
  },
  {
    code: "wa.132012",
    channel: "whatsapp",
    reason: "A template variable is in the wrong format (Meta 132012).",
    cause: "A value does not match the format the template expects (for example a header image or a number).",
    steps: ["Open the template and check each variable's expected format.", "Fix the values and send again."],
    fixers: ["you"],
    retry: "Retry after the values are fixed.",
    action: "whatsapp_templates",
  },
  {
    code: "wa.132015",
    channel: "whatsapp",
    reason: "The template is paused for low quality (Meta 132015).",
    cause: "Meta paused the template because recipients blocked or reported it.",
    steps: ["Edit the template to improve it.", "Send again once Meta approves it."],
    fixers: ["you", "meta"],
    retry: "Do not retry until the template is active again.",
    action: "whatsapp_templates",
  },
  {
    code: "wa.132016",
    channel: "whatsapp",
    reason: "The template is permanently disabled (Meta 132016).",
    cause: "Meta paused the template too many times for low quality.",
    steps: ["Create a new template with different content.", "Send with the new template once it is approved."],
    fixers: ["you"],
    retry: "Never retry with this template.",
    action: "whatsapp_templates",
  },
  {
    code: "wa.131030",
    channel: "whatsapp",
    reason: "The number is not in the allowed test list (Meta 131030).",
    cause: "The WhatsApp number is still in test mode, which can only message numbers added to its allowed list.",
    steps: [
      "Add the number to the allowed list in Meta's WhatsApp setup, or finish moving to a live business number.",
      "Send again.",
    ],
    fixers: ["you", "meta"],
    retry: "Retry after the number is allowed.",
    metaDocs: false,
  },
  {
    code: "wa.133010",
    channel: "whatsapp",
    reason: "Your sending number is not registered on the WhatsApp Business Platform (Meta 133010).",
    cause: "The business phone number used to send has not been registered (this is about your number, not the customer's).",
    steps: [
      "In Meta's WhatsApp Manager, register the business phone number.",
      "Check the phone number ID in Dispatch's WhatsApp settings matches it.",
      "Send again.",
    ],
    fixers: ["you", "meta"],
    retry: "Every message fails until the number is registered.",
  },
  {
    code: "wa.190",
    channel: "whatsapp",
    reason: "The WhatsApp access token expired or is invalid (Meta 190).",
    cause: "The token Dispatch uses to send has expired or was revoked.",
    steps: [
      "Create a new permanent (system user) access token in Meta Business settings.",
      "Put it in Dispatch's WhatsApp settings.",
      "Send one test message.",
    ],
    fixers: ["you"],
    retry: "Every message fails until the token is replaced.",
  },
  {
    code: "wa.131049",
    channel: "whatsapp",
    reason: "Meta held back this marketing message to protect the customer's experience (Meta 131049).",
    cause: "The customer has received many marketing messages recently; Meta limits how many each person gets.",
    steps: [
      "Wait at least 24 hours before sending a marketing template to this customer again.",
      "Send fewer marketing messages to the same customers.",
    ],
    fixers: ["meta"],
    retry: "Retry after 24 hours or more; even then delivery is not guaranteed.",
  },
  {
    code: "wa.131050",
    channel: "whatsapp",
    reason: "The customer chose to stop receiving marketing messages (Meta 131050).",
    cause: "The customer turned off marketing messages from your business in WhatsApp.",
    steps: ["Do not send marketing messages to this customer.", "Remove them from marketing lists."],
    fixers: ["customer"],
    retry: "Do not retry.",
  },
  {
    code: "wa.131048",
    channel: "whatsapp",
    reason: "Sending is restricted on your number because of spam reports (Meta 131048).",
    cause: "Too many earlier messages were blocked or reported by recipients.",
    steps: [
      "Check the number's quality rating in WhatsApp Manager.",
      "Send fewer messages and only to customers who opted in.",
    ],
    fixers: ["you", "meta"],
    retry: "Retry later, once quality improves.",
  },
  {
    code: "wa.131042",
    channel: "whatsapp",
    reason: "There is a problem with the WhatsApp payment method (Meta 131042).",
    cause: "No valid payment method is attached to the WhatsApp Business Account, or its credit line is over limit.",
    steps: ["Check billing in Meta Business settings.", "Fix the payment method, then send again."],
    fixers: ["you", "meta"],
    retry: "Every message fails until billing is fixed.",
  },
  {
    code: "wa.131000",
    channel: "whatsapp",
    reason: "Meta could not send the message (unknown error, Meta 131000).",
    cause: "Something failed on Meta's side.",
    steps: ["Try again later.", "If it keeps happening, open a support ticket with Meta and quote the fbtrace_id from the technical details."],
    fixers: ["meta"],
    retry: "Safe to retry later.",
  },
];

const EMAIL: FailureHelpEntry[] = [
  {
    code: "email.invalid_address",
    channel: "email",
    reason: "The email address is not valid.",
    cause: "The address is badly formed or its domain does not exist.",
    steps: ["Check the address on the contact for typos.", "Correct it, or remove the contact."],
    fixers: ["you"],
    retry: "Do not retry until the address is fixed.",
  },
  {
    code: "email.hard_bounce",
    channel: "email",
    reason: "The mailbox does not exist (hard bounce).",
    cause: "The receiving server said this address does not exist.",
    steps: ["Check the address for typos.", "If it is correct, stop emailing this contact."],
    fixers: ["you"],
    retry: "Do not retry.",
  },
  {
    code: "email.soft_bounce",
    channel: "email",
    reason: "The mailbox is full or temporarily unavailable (soft bounce).",
    cause: "The receiving server accepted the address but could not take the message right now.",
    steps: ["Wait a few hours or a day.", "Retry the failed recipients."],
    fixers: ["customer"],
    retry: "Safe to retry later.",
    action: "email_settings",
  },
  {
    code: "email.blocked_spam",
    channel: "email",
    reason: "The message was blocked as spam.",
    cause: "The receiving server or a blocklist rejected the message because of its content or the sender's reputation.",
    steps: [
      "Check your sending domain against public blocklists.",
      "Remove spam-like wording and large images from the template.",
      "Send to fewer people at once.",
    ],
    fixers: ["you", "mail_provider"],
    retry: "Retry only after fixing the cause; repeated attempts can make it worse.",
  },
  {
    code: "email.auth_policy",
    channel: "email",
    reason: "The message failed sender checks (SPF, DKIM or DMARC).",
    cause: "Your domain's DNS records do not authorise the server sending the mail.",
    steps: [
      "Check your domain's SPF, DKIM and DMARC records with your mail provider's setup guide.",
      "Make sure the From address uses the domain those records cover.",
      "Send a test email to yourself.",
    ],
    fixers: ["you", "mail_provider"],
    retry: "Retry after the DNS records are fixed.",
    action: "email_settings",
  },
  {
    code: "email.smtp_auth",
    channel: "email",
    reason: "Dispatch could not log in to the mail server (SMTP login failed).",
    cause: "The SMTP username or password is wrong, expired, or the account needs an app password.",
    steps: [
      "Open Settings → Email (SMTP) and check the username and password.",
      "Create an app password if your mail provider needs one.",
      "Send a test email.",
    ],
    fixers: ["you", "mail_provider"],
    retry: "Every email fails until the login works.",
    action: "email_settings",
  },
  {
    code: "email.rate_limit",
    channel: "email",
    reason: "The mail server refused: too many emails (rate limit).",
    cause: "The mail provider's sending limit per minute or per day was reached.",
    steps: ["Wait and retry later.", "Lower the daily cap or increase the gap between emails.", "Ask your mail provider for a higher limit if needed."],
    fixers: ["you", "mail_provider"],
    retry: "Safe to retry later.",
  },
  {
    code: "email.connection",
    channel: "email",
    reason: "Dispatch could not reach the mail server.",
    cause: "The SMTP server did not answer (wrong host or port, or a network problem).",
    steps: ["Open Settings → Email (SMTP) and check the host and port.", "Send a test email."],
    fixers: ["you", "mail_provider"],
    retry: "Safe to retry once a test email works.",
    action: "email_settings",
  },
  {
    code: "email.suppressed",
    channel: "email",
    reason: "Not sent: the contact unsubscribed, bounced before or complained.",
    cause: "Dispatch never emails contacts on the suppression list.",
    steps: ["Leave it: this protects your sender reputation.", "Only re-enable the contact if they ask to be emailed again."],
    fixers: ["customer"],
    retry: "Do not retry.",
  },
  {
    code: "email.domain_not_allowed",
    channel: "email",
    reason: "Not sent: the email's domain is not allowed.",
    cause: "The address's domain is not on the approved sending list, or it is on the blocklist.",
    steps: ["Check the sending domain list in Settings.", "Add the domain only if you are sure it should receive email."],
    fixers: ["you"],
    retry: "Retry only after the domain is allowed.",
  },
];

/** Shown when nothing in the catalogue matches; the raw error goes with it. */
export const UNKNOWN_FAILURE: FailureHelpEntry = {
  code: "unknown",
  channel: "call",
  reason: "Unknown",
  cause: "This error is not in the list yet. The technical details below show what the system reported.",
  steps: [
    "Read the technical details for a code or a clue.",
    "Try again once; if it fails again, share the technical details with your developer.",
  ],
  fixers: ["you"],
  retry: "Retry once; stop if it fails the same way.",
};

export const FAILURE_HELP_CATALOGUE: readonly FailureHelpEntry[] = [...CALL, ...WHATSAPP, ...EMAIL];

const BY_CODE = new Map(FAILURE_HELP_CATALOGUE.map((e) => [e.code, e]));

export function failureHelpEntry(code: string): FailureHelpEntry | undefined {
  return BY_CODE.get(code);
}

/* ================================================================== raw text, made safe */

const RAW_MAX = 300;

/**
 * The item's own error text for "Technical details": trimmed to RAW_MAX characters, phone numbers, email addresses
 * and anything that looks like a key or token masked. Null when there is no text.
 */
export function safeRawError(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let s = String(raw).replace(/\s+/g, " ").trim();
  if (!s) return null;
  s = s
    // Bearer / key / token values.
    .replace(/\b(bearer|basic)\s+[^\s",;)]+/gi, "$1 [hidden]")
    .replace(/\b(token|access_token|api[_-]?key|apikey|key|password|pass|secret|authorization)(\s*[:=]\s*)("?)[^\s",;)]+/gi, "$1$2$3[hidden]")
    // Long key-like strings (letters and digits mixed, 24+ chars) — Meta's fbtrace_id is shorter and kept.
    .replace(/\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{24,}\b/g, "[hidden]")
    // Email addresses: keep the domain (it helps with bounces), hide the person.
    .replace(/[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, "***@$1")
    // Phone numbers: 8+ digits, optionally with +, spaces or dashes.
    .replace(/\+?\d[\d\s-]{6,}\d/g, (m) => (m.replace(/\D/g, "").length >= 8 ? "[number]" : m));
  return s.length > RAW_MAX ? `${s.slice(0, RAW_MAX - 1)}…` : s;
}

/* ================================================================== matching */

export interface FailureInput {
  channel: FailureChannel;
  /** Dispatch status as stored (AiCallStatus, WhatsAppSendStatus, email item status). */
  status?: string | null;
  /** AI call outcome as stored (voice_error, hung_up_early, voicemail, …). */
  outcome?: string | null;
  /** AI call one-line summary. */
  summary?: string | null;
  /** The stored error text. */
  error?: string | null;
  /** WhatsApp: Meta's error code when stored separately. */
  errorCode?: string | null;
}

export interface FailureExplanation {
  entry: FailureHelpEntry;
  /** True when nothing matched: the entry is UNKNOWN_FAILURE. */
  unknown: boolean;
  /** safeRawError of the item's error text (or summary), for "Technical details". */
  raw: string | null;
}

/** The AI call outcomes that are failures worth explaining (existing values only; none is added or changed). */
const CALL_FAILURE_OUTCOMES = new Set(["voice_error", "call_failed", "hung_up_early", "voicemail", "busy", "no_answer"]);
const CALL_FAILURE_STATUSES = new Set(["FAILED", "NO_ANSWER", "BUSY"]);

/** Is this item a failure that gets a "Why it failed" box? Successful and in-progress items never do. */
export function isExplainableFailure(input: FailureInput): boolean {
  const status = (input.status ?? "").toUpperCase();
  if (input.channel === "call") {
    return CALL_FAILURE_STATUSES.has(status) || CALL_FAILURE_OUTCOMES.has((input.outcome ?? "").toLowerCase());
  }
  return status === "FAILED";
}

/** A voice backend pipeline error ({stage, kind} as in its call_events 'pipeline_error' payload) → entry code. */
export function pipelineErrorCode(stage: string, kind: string): string {
  const k = kind.toLowerCase();
  if (stage === "tts") {
    if (k === "rate_limit") return "call.tts.rate_limit";
    if (k === "auth" || k === "not_configured") return "call.tts.auth";
    if (k === "timeout") return "call.tts.timeout";
    if (k === "invalid_request") return "call.tts.voice_not_found";
    return "call.tts.failed";
  }
  if (stage === "stt") {
    if (k === "rate_limit") return "call.stt.rate_limit";
    if (k === "auth" || k === "not_configured") return "call.stt.auth";
    if (k === "invalid_audio") return "call.stt.bad_audio";
    return "call.stt.failed";
  }
  if (stage === "llm") return k === "timeout" ? "call.llm.timeout" : "call.llm.failed";
  return "call.tts.failed";
}

function callCode(input: FailureInput): string | null {
  const status = (input.status ?? "").toUpperCase();
  const outcome = (input.outcome ?? "").toLowerCase();
  const error = input.error ?? "";
  const summary = input.summary ?? "";
  const text = `${error} ${summary}`;

  // The voice backend's own log wording ("TTS failed (rate_limit): …"), when it is in the text.
  const logLine = /\b(TTS|STT|LLM) failed \((\w+)\)/i.exec(text);
  if (logLine) return pipelineErrorCode(logLine[1]!.toLowerCase(), logLine[2]!);
  if (/CLONED VOICE FALLBACK|cloned voice/i.test(text) && /fail|no audio|reject/i.test(text)) return "call.tts.cloned_no_audio";

  if (outcome === "voice_error") {
    if (/audio never started|media session/i.test(summary)) return "call.audio_never_started";
    if (/\b429\b|rate.?limit|too many requests/i.test(text)) return "call.tts.rate_limit";
    if (/\b(401|403)\b|invalid (api )?key|unauthori[sz]ed|expired key|forbidden/i.test(text)) return "call.tts.auth";
    if (/speaker|voice (id )?not found|not allowed|not available for/i.test(text)) return "call.tts.voice_not_found";
    if (/language/i.test(text) && /mismatch|not supported|unsupported/i.test(text)) return "call.tts.language_mismatch";
    if (/empty text|no reply text|nothing to say/i.test(text)) return "call.tts.empty_text";
    if (/time.?out|timed out/i.test(text)) return "call.tts.timeout";
    return "call.tts.failed";
  }
  if (/^Skipped\b/i.test(error)) return "call.skipped";
  if (/No final status from the voice backend/i.test(error)) return "call.no_final_status";
  if (outcome === "hung_up_early") return "call.phone.hung_up_early";
  if (outcome === "voicemail" || /machine|voicemail/i.test(error)) return "call.phone.machine";
  if (status === "BUSY" || outcome === "busy" || /\bbusy\b/i.test(error)) return "call.phone.busy";
  if (status === "NO_ANSWER" || outcome === "no_answer" || /no.?answer|not answered|ring ?timeout/i.test(error)) return "call.phone.no_answer";
  if (/caller.?id|from.?number|\bCLI\b|not verified|source number/i.test(error)) return "call.phone.caller_id";
  if (/invalid (destination|number)|unallocated|does not exist|not a valid (phone )?number|invalid.?number/i.test(error)) return "call.phone.invalid_number";
  if (/reject|declin|barred/i.test(error)) return "call.phone.rejected";
  if (status === "FAILED" || outcome === "call_failed") return error.trim() || outcome === "call_failed" ? "call.phone.failed" : null;
  return null;
}

/** Meta's error code: the stored errorCode, else "(#131030)" or "Meta 131026:" in the text. */
export function metaErrorCode(input: Pick<FailureInput, "error" | "errorCode">): string | null {
  const stored = (input.errorCode ?? "").trim();
  if (/^\d+$/.test(stored)) return stored;
  const text = input.error ?? "";
  const hashed = /\(#(\d+)\)/.exec(text);
  if (hashed) return hashed[1]!;
  const plain = /\bMeta (\d{4,6}):/.exec(text);
  return plain ? plain[1]! : null;
}

function whatsappCode(input: FailureInput): string | null {
  const code = metaErrorCode(input);
  if (code && BY_CODE.has(`wa.${code}`)) return `wa.${code}`;
  if (code === "4") return "wa.130429"; // app-level API rate limit: same advice
  const text = input.error ?? "";
  if (/not in (the )?allowed list/i.test(text)) return "wa.131030";
  if (/access token (has )?expired|session has expired|invalid oauth/i.test(text)) return "wa.190";
  if (/rate limit/i.test(text)) return "wa.130429";
  if (/no value for \{\{/i.test(text)) return "wa.132000";
  return null;
}

function emailCode(input: FailureInput): string | null {
  const t = input.error ?? "";
  if (!t.trim()) return null;
  if (/unsubscribed|bounced or complained|\bsuppress/i.test(t)) return "email.suppressed";
  if (/domain (is )?(not approved|blocked|blocklisted)|approved sending list/i.test(t)) return "email.domain_not_allowed";
  if (/EAUTH|invalid login|authentication (failed|unsuccessful)|\b535\b|username and password not accepted/i.test(t)) return "email.smtp_auth";
  if (/\bSPF\b|\bDKIM\b|\bDMARC\b|5\.7\.(23|25|26|27)/i.test(t)) return "email.auth_policy";
  if (/rate limit|too many (messages|emails|connections)|\b421\b|4\.7\.0|\b454\b|sending limit|daily (user )?sending quota/i.test(t)) return "email.rate_limit";
  if (/spam|blocked|blacklist|blocklist|policy rejection|5\.7\.1\b/i.test(t)) return "email.blocked_spam";
  if (/mailbox (is )?full|quota exceeded|over quota|\b452\b|4\.2\.2|5\.2\.2/i.test(t)) return "email.soft_bounce";
  if (/user unknown|no such user|does not exist|mailbox unavailable|recipient (address )?rejected|5\.1\.1|\b550\b/i.test(t)) return "email.hard_bounce";
  if (/EENVELOPE|invalid (email|address|recipient)|5\.1\.3|no recipients|bad recipient/i.test(t)) return "email.invalid_address";
  if (/ECONNECTION|ETIMEDOUT|ESOCKET|EDNS|ECONNRESET|connection (refused|timed out)/i.test(t)) return "email.connection";
  return null;
}

/**
 * Why a failed item failed and what to do. Null for an item that is not a failure (sent, delivered, completed,
 * still in progress). Never throws: anything unrecognised is the "Unknown" entry with the raw text.
 */
export function explainFailure(input: FailureInput): FailureExplanation | null {
  if (!isExplainableFailure(input)) return null;
  let code: string | null = null;
  try {
    code = input.channel === "call" ? callCode(input) : input.channel === "whatsapp" ? whatsappCode(input) : emailCode(input);
  } catch {
    code = null;
  }
  const entry = code ? BY_CODE.get(code) : undefined;
  const raw = safeRawError(input.error || (input.channel === "call" ? input.summary : null));
  return entry ? { entry, unknown: false, raw } : { entry: { ...UNKNOWN_FAILURE, channel: input.channel }, unknown: true, raw };
}
