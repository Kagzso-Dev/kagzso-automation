// The request log (pino-http) writes every request's headers. Secrets in headers must come out as "[redacted]":
// the session token, cookies, and the LinkedIn Inbox helper's token / runner key (x-runner-key).
import express from "express";
import type { AddressInfo } from "node:net";
import { Writable } from "node:stream";
import pino from "pino";
import { pinoHttp } from "pino-http";
import { describe, expect, it } from "vitest";
import { LOG_REDACT } from "../src/logger.js";

describe("request log redaction", () => {
  it("never writes the helper token (x-runner-key), the Authorization header or cookies", async () => {
    let written = "";
    const sink = new Writable({
      write(chunk, _enc, done) {
        written += chunk.toString();
        done();
      },
    });
    const app = express();
    // The same redact settings and the same pino-http middleware as the app's own logger.
    app.use(pinoHttp({ logger: pino({ level: "info", redact: LOG_REDACT }, sink) }));
    app.post("/api/automation/linkedin-inbox/runner/heartbeat", (_req, res) => res.json({ ok: true }));
    const server = app.listen(0);
    try {
      const { port } = server.address() as AddressInfo;
      const key = "lir_ThisIsTheHelperTokenThatMustNotBeLogged123";
      const res = await fetch(`http://127.0.0.1:${port}/api/automation/linkedin-inbox/runner/heartbeat`, {
        method: "POST",
        headers: { "x-runner-key": key, Authorization: "Bearer session-token-secret", Cookie: "refresh=cookie-secret" },
      });
      expect(res.status).toBe(200);
      await new Promise((r) => setImmediate(r));

      const line = JSON.parse(written.trim().split("\n").at(-1)!);
      expect(line.req.headers["x-runner-key"]).toBe("[redacted]");
      expect(line.req.headers.authorization).toBe("[redacted]");
      expect(line.req.headers.cookie).toBe("[redacted]");
      expect(written).not.toContain(key);
      expect(written).not.toContain("session-token-secret");
      expect(written).not.toContain("cookie-secret");
    } finally {
      server.close();
    }
  });
});
