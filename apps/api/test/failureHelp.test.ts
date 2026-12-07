import { afterEach, describe, expect, it } from "vitest";
import {
  FAILURE_FIXER_LABELS,
  FAILURE_HELP_CATALOGUE,
  UNKNOWN_FAILURE,
  explainFailure,
  failureHelpEntry,
  isExplainableFailure,
  metaErrorCode,
  pipelineErrorCode,
  safeRawError,
  stageForCallResult,
  type FailureInput,
} from "@dispatch/shared";
import { isFailureHelpEnabled } from "../src/config/failureHelp.js";

// "Why it failed and what to do" (FAILURE_HELP_ENABLED, display only): the shared catalogue and its matcher.

const code = (input: FailureInput) => explainFailure(input)?.entry.code ?? null;

describe("catalogue", () => {
  it("every entry has a reason, a cause, at least 2 steps, who fixes it and retry advice", () => {
    for (const e of [...FAILURE_HELP_CATALOGUE, UNKNOWN_FAILURE]) {
      expect(e.reason.trim(), e.code).not.toBe("");
      expect(e.cause.trim(), e.code).not.toBe("");
      expect(e.steps.length, e.code).toBeGreaterThanOrEqual(2);
      for (const s of e.steps) expect(s.trim(), e.code).not.toBe("");
      expect(e.fixers.length, e.code).toBeGreaterThan(0);
      for (const f of e.fixers) expect(FAILURE_FIXER_LABELS[f], e.code).toBeTruthy();
      expect(e.retry.trim(), e.code).not.toBe("");
    }
  });

  it("codes are unique and cover every area asked for", () => {
    const codes = FAILURE_HELP_CATALOGUE.map((e) => e.code);
    expect(new Set(codes).size).toBe(codes.length);
    for (const c of [
      "call.tts.rate_limit", "call.tts.auth", "call.tts.voice_not_found", "call.tts.cloned_no_audio",
      "call.tts.language_mismatch", "call.tts.empty_text", "call.tts.timeout", "call.tts.failed",
      "call.stt.rate_limit", "call.stt.auth", "call.stt.bad_audio",
      "call.llm.failed", "call.llm.timeout", "call.llm.empty_reply",
      "call.phone.busy", "call.phone.no_answer", "call.phone.invalid_number", "call.phone.rejected",
      "call.phone.caller_id", "call.phone.machine", "call.phone.hung_up_early",
      "wa.131026", "wa.131047", "wa.130429", "wa.132001", "wa.132000", "wa.131030", "wa.133010", "wa.190", "wa.131049",
      "email.invalid_address", "email.hard_bounce", "email.soft_bounce", "email.blocked_spam", "email.auth_policy",
      "email.smtp_auth", "email.rate_limit", "email.suppressed",
    ]) {
      expect(failureHelpEntry(c), c).toBeDefined();
    }
  });

  it("no catalogue text holds a phone number, an email address or anything key-like", () => {
    for (const e of FAILURE_HELP_CATALOGUE) {
      const text = [e.reason, e.cause, ...e.steps, e.retry].join(" ");
      expect(text, e.code).not.toMatch(/\d{8,}/);
      expect(text, e.code).not.toMatch(/\+\d/);
      expect(text, e.code).not.toMatch(/[\w.]+@[\w.]+\.\w+/);
      expect(text, e.code).not.toMatch(/sk-|svc-|Bearer\s|EAA[A-Za-z0-9]/);
      expect(safeRawError(text), e.code).toBe(text.length > 300 ? safeRawError(text) : text); // nothing to mask
    }
  });

  it("only 131030 is marked as not on Meta's error-code page", () => {
    expect(FAILURE_HELP_CATALOGUE.filter((e) => e.metaDocs === false).map((e) => e.code)).toEqual(["wa.131030"]);
  });
});

describe("calls (every language: the matcher reads only status / outcome / summary / error)", () => {
  it("the call in the screenshot: voice_error with the text-to-speech summary → voice (TTS) failed", () => {
    const help = explainFailure({
      channel: "call",
      status: "COMPLETED",
      outcome: "voice_error",
      summary: "The AI's voice failed (text-to-speech error), so the customer heard nothing before the call ended.",
      error: null,
    });
    expect(help?.entry.code).toBe("call.tts.failed");
    expect(help?.entry.steps.some((s) => /Ritu/.test(s) && /Listen/.test(s))).toBe(true);
    expect(help?.entry.action).toBe("open_agent");
    expect(help?.unknown).toBe(false);
  });

  it("voice_error with no media session → audio never started", () => {
    expect(code({ channel: "call", status: "COMPLETED", outcome: "voice_error",
      summary: "The call was answered, but the AI's audio never started, so the customer heard nothing." })).toBe("call.audio_never_started");
  });

  it("the voice backend's own log wording picks the exact entry", () => {
    const at = (error: string) => code({ channel: "call", status: "COMPLETED", outcome: "voice_error", error });
    expect(at("TTS failed (rate_limit): 429 Too Many Requests")).toBe("call.tts.rate_limit");
    expect(at("TTS failed (auth): invalid key")).toBe("call.tts.auth");
    expect(at("TTS failed (timeout): read timed out")).toBe("call.tts.timeout");
    expect(at("TTS failed (invalid_request): speaker not allowed")).toBe("call.tts.voice_not_found");
    expect(at("STT failed (rate_limit): 429")).toBe("call.stt.rate_limit");
    expect(at("LLM failed (provider): 500")).toBe("call.llm.failed");
    expect(at("CLONED VOICE FALLBACK (call x): opening the stream with cloned voice failed (provider: no audio)")).toBe("call.tts.cloned_no_audio");
  });

  it("voice_error text clues", () => {
    const at = (error: string) => code({ channel: "call", status: "COMPLETED", outcome: "voice_error", error });
    expect(at("HTTP 429 rate limit")).toBe("call.tts.rate_limit");
    expect(at("403 Forbidden")).toBe("call.tts.auth");
    expect(at("language mismatch: voice not supported")).toBe("call.tts.language_mismatch");
    expect(at("empty text")).toBe("call.tts.empty_text");
    expect(at("request timed out")).toBe("call.tts.timeout");
  });

  it("call_events pipeline_error {stage, kind} → entry, for every kind the voice backend uses", () => {
    expect(pipelineErrorCode("tts", "rate_limit")).toBe("call.tts.rate_limit");
    expect(pipelineErrorCode("tts", "auth")).toBe("call.tts.auth");
    expect(pipelineErrorCode("tts", "not_configured")).toBe("call.tts.auth");
    expect(pipelineErrorCode("tts", "timeout")).toBe("call.tts.timeout");
    expect(pipelineErrorCode("tts", "invalid_request")).toBe("call.tts.voice_not_found");
    expect(pipelineErrorCode("tts", "provider")).toBe("call.tts.failed");
    expect(pipelineErrorCode("stt", "invalid_audio")).toBe("call.stt.bad_audio");
    expect(pipelineErrorCode("stt", "provider")).toBe("call.stt.failed");
    expect(pipelineErrorCode("llm", "timeout")).toBe("call.llm.timeout");
    expect(pipelineErrorCode("llm", "blocked")).toBe("call.llm.failed");
    expect(pipelineErrorCode("unknown", "TypeError")).toBe("call.tts.failed");
    for (const s of ["tts", "stt", "llm"]) {
      for (const k of ["auth", "rate_limit", "timeout", "invalid_request", "provider", "not_configured", "invalid_audio", "blocked"]) {
        expect(failureHelpEntry(pipelineErrorCode(s, k)), `${s}/${k}`).toBeDefined();
      }
    }
  });

  it("phone outcomes and statuses", () => {
    expect(code({ channel: "call", status: "BUSY" })).toBe("call.phone.busy");
    expect(code({ channel: "call", status: "NO_ANSWER" })).toBe("call.phone.no_answer");
    expect(code({ channel: "call", status: "COMPLETED", outcome: "voicemail" })).toBe("call.phone.machine");
    expect(code({ channel: "call", status: "COMPLETED", outcome: "hung_up_early" })).toBe("call.phone.hung_up_early");
    expect(code({ channel: "call", status: "FAILED", error: "UNALLOCATED_NUMBER" })).toBe("call.phone.invalid_number");
    expect(code({ channel: "call", status: "FAILED", error: "Call Rejected" })).toBe("call.phone.rejected");
    expect(code({ channel: "call", status: "FAILED", error: "caller id not verified" })).toBe("call.phone.caller_id");
    expect(code({ channel: "call", status: "FAILED", error: "Plivo error 500" })).toBe("call.phone.failed");
    expect(code({ channel: "call", status: "FAILED", error: "Skipped — number is on the do-not-call list" })).toBe("call.skipped");
    expect(code({ channel: "call", status: "FAILED", error: "No final status from the voice backend within 900s" })).toBe("call.no_final_status");
  });

  it("successful and running calls get no box", () => {
    for (const s of ["COMPLETED", "IN_PROGRESS", "RINGING", "QUEUED", "DIALING"]) {
      for (const o of [null, "interested", "not_interested", "callback_requested", "completed", "wrong_person", "do_not_call", "unknown"]) {
        expect(explainFailure({ channel: "call", status: s, outcome: o }), `${s}/${o}`).toBeNull();
      }
    }
  });

  it("FAILED with no error text at all → Unknown, never a crash", () => {
    const help = explainFailure({ channel: "call", status: "FAILED", error: null });
    expect(help?.unknown).toBe(true);
    expect(help?.entry.reason).toBe("Unknown");
    expect(help?.raw).toBeNull();
  });
});

describe("WhatsApp (Meta codes as Dispatch stores them)", () => {
  it("reads the code from the webhook form, the send form and the stored errorCode", () => {
    expect(metaErrorCode({ error: "Meta 131026: Message undeliverable" })).toBe("131026");
    expect(metaErrorCode({ error: "Meta 400 (#132001): Template name does not exist in the translation [fbtrace_id Ab12]" })).toBe("132001");
    expect(metaErrorCode({ error: "Meta 401 (#190): Error validating access token" })).toBe("190");
    expect(metaErrorCode({ error: "anything", errorCode: "131049" })).toBe("131049");
    expect(metaErrorCode({ error: "Meta 500: down" })).toBeNull(); // an HTTP status, not a Meta code
  });

  it("maps each code", () => {
    const at = (error: string) => code({ channel: "whatsapp", status: "FAILED", error });
    expect(at("Meta 131026: Message undeliverable")).toBe("wa.131026");
    expect(at("Meta 400 (#131047): Re-engagement message")).toBe("wa.131047");
    expect(at("Meta 429 (#130429): Rate limit hit")).toBe("wa.130429");
    expect(at("Meta 400 (#132001): Template name does not exist")).toBe("wa.132001");
    expect(at("Meta 400 (#132000): Number of parameters does not match")).toBe("wa.132000");
    expect(at("Meta 400 (#131030): Recipient phone number not in allowed list")).toBe("wa.131030");
    expect(at("Recipient phone number not in allowed list")).toBe("wa.131030");
    expect(at("Meta 400 (#133010): Phone number not registered")).toBe("wa.133010");
    expect(at("Meta 401 (#190): Error validating access token: Session has expired")).toBe("wa.190");
    expect(at("Meta 131049: This message was not delivered to maintain healthy ecosystem engagement.")).toBe("wa.131049");
    expect(at("no value for {{2}} — WhatsApp templates can't send an empty variable")).toBe("wa.132000");
  });

  it("an unlisted code → Unknown with the raw text", () => {
    const help = explainFailure({ channel: "whatsapp", status: "FAILED", error: "Meta 400 (#999999): Something new" });
    expect(help?.unknown).toBe(true);
    expect(help?.entry.channel).toBe("whatsapp");
    expect(help?.raw).toContain("#999999");
  });

  it("sent / delivered / read / skipped messages get no box", () => {
    for (const s of ["SENT", "DELIVERED", "READ", "QUEUED", "SENDING", "SKIPPED", "CANCELLED", null]) {
      expect(explainFailure({ channel: "whatsapp", status: s, error: "Meta 131026: x" })).toBeNull();
    }
  });
});

describe("email (SMTP errors as Dispatch stores them)", () => {
  const at = (error: string) => code({ channel: "email", status: "FAILED", error });
  it("maps each kind", () => {
    expect(at("SMTP rejected (EAUTH): Invalid login: 535-5.7.8 Username and Password not accepted")).toBe("email.smtp_auth");
    expect(at("SMTP rejected (550): 550 5.1.1 The email account that you tried to reach does not exist")).toBe("email.hard_bounce");
    expect(at("SMTP transient (452): 452 4.2.2 The email account that you tried to reach is over quota")).toBe("email.soft_bounce");
    expect(at("SMTP rejected (550): 550 5.7.1 Message rejected as spam")).toBe("email.blocked_spam");
    expect(at("SMTP rejected (550): 5.7.26 Unauthenticated email is not accepted: DMARC policy")).toBe("email.auth_policy");
    expect(at("SMTP transient (421): 421 4.7.0 Too many messages, try again later")).toBe("email.rate_limit");
    expect(at("SMTP rejected (EENVELOPE): No recipients defined")).toBe("email.invalid_address");
    expect(at("SMTP transient (ECONNECTION): connection refused")).toBe("email.connection");
    expect(at("contact is unsubscribed, bounced or complained")).toBe("email.suppressed");
    expect(at("domain not approved")).toBe("email.domain_not_allowed");
  });
  it("unrecognised → Unknown; not failed → no box", () => {
    expect(explainFailure({ channel: "email", status: "FAILED", error: "Interrupted while sending (worker restarted)" })?.unknown).toBe(true);
    for (const s of ["SENT", "PENDING", "SENDING", "SKIPPED", "CANCELLED"]) expect(explainFailure({ channel: "email", status: s, error: "x" })).toBeNull();
  });
});

describe("raw error text is made safe", () => {
  it("masks phone numbers, email addresses, keys and tokens, and trims to 300 characters", () => {
    const raw = safeRawError(
      "to +91 73971 11142 and 917397111142 for karthick@example.com Authorization: Bearer EAAGm0PX4ZCpsBAKey123abc api_key=sk_live_abc123 token: abcdef1234567890abcdef1234567890",
    )!;
    expect(raw).not.toMatch(/73971|7397111142|karthick@|EAAGm0|sk_live|abcdef1234567890/);
    expect(raw).toContain("[number]");
    expect(raw).toContain("***@example.com");
    expect(raw).toContain("[hidden]");
    expect(safeRawError("x".repeat(5000))!.length).toBeLessThanOrEqual(300);
  });
  it("keeps short Meta codes, HTTP statuses and SMTP codes readable", () => {
    expect(safeRawError("Meta 400 (#131026): undeliverable [subcode 2494010]")).toBe("Meta 400 (#131026): undeliverable [subcode 2494010]");
    expect(safeRawError("SMTP rejected (550): 550 5.1.1 user unknown")).toBe("SMTP rejected (550): 550 5.1.1 user unknown");
  });
  it("the box's raw text never carries the phone number of the call in the screenshot", () => {
    const help = explainFailure({ channel: "call", status: "FAILED", error: "Plivo: call to +917397111142 failed" });
    expect(help?.raw).not.toContain("7397111142");
  });
  it("empty → null; odd input never throws", () => {
    expect(safeRawError(null)).toBeNull();
    expect(safeRawError("   ")).toBeNull();
    expect(() => explainFailure({ channel: "call", status: "FAILED", error: "(((((" + "\\".repeat(1000) })).not.toThrow();
    expect(() => explainFailure({ channel: "whatsapp", status: "FAILED", error: undefined, errorCode: "abc" })).not.toThrow();
  });
});

describe("nothing existing changes", () => {
  it("explainFailure never edits what it is given", () => {
    const input = Object.freeze({ channel: "call" as const, status: "COMPLETED", outcome: "voice_error", summary: "text-to-speech error", error: null });
    expect(() => explainFailure(input)).not.toThrow();
    expect(input.outcome).toBe("voice_error");
  });
  it("call stages for every outcome are what they were (the catalogue adds no outcome and changes none)", () => {
    const stages = Object.fromEntries(
      ["interested", "not_interested", "callback_requested", "do_not_call", "wrong_person", "busy", "voicemail", "no_answer",
        "call_failed", "completed", "unknown", "hung_up_early", "voice_error"].map((o) => [o, stageForCallResult("COMPLETED", o)]),
    );
    expect(stages).toEqual({
      interested: "INTERESTED", not_interested: "NOT_INTERESTED", callback_requested: "CALLBACK_REQUESTED",
      do_not_call: "DO_NOT_CALL", wrong_person: "FOLLOW_UP_NEEDED", busy: "NO_ANSWER", voicemail: "NO_ANSWER",
      no_answer: "NO_ANSWER", call_failed: "FAILED", completed: "FOLLOW_UP_NEEDED", unknown: "FOLLOW_UP_NEEDED",
      hung_up_early: "FOLLOW_UP_NEEDED", voice_error: "FAILED",
    });
  });
  it("isExplainableFailure only reads", () => {
    expect(isExplainableFailure({ channel: "call", status: "COMPLETED", outcome: "voice_error" })).toBe(true);
    expect(isExplainableFailure({ channel: "call", status: "COMPLETED", outcome: "interested" })).toBe(false);
  });
});

describe("FAILURE_HELP_ENABLED", () => {
  const before = process.env.FAILURE_HELP_ENABLED;
  afterEach(() => {
    if (before === undefined) delete process.env.FAILURE_HELP_ENABLED;
    else process.env.FAILURE_HELP_ENABLED = before;
  });
  it("is off unless it says on", () => {
    delete process.env.FAILURE_HELP_ENABLED;
    expect(isFailureHelpEnabled()).toBe(false);
    for (const v of ["", "false", "0", "no", "off", "maybe"]) {
      process.env.FAILURE_HELP_ENABLED = v;
      expect(isFailureHelpEnabled(), v).toBe(false);
    }
    for (const v of ["true", "1", "yes", "on", " TRUE "]) {
      process.env.FAILURE_HELP_ENABLED = v;
      expect(isFailureHelpEnabled(), v).toBe(true);
    }
  });
});
