// LinkedIn Inbox helper → the orchestrator. Only the runner key goes over the wire (header X-Runner-Key); never a
// LinkedIn password, cookie or anything from the browser profile.

export class KeyRefused extends Error {}

/**
 * @param {string} apiBase  the orchestrator address, e.g. https://orchestrator.example.com
 * @param {string} key      the runner key from LinkedIn Automation → Inbox (Queue tab → Run DM → helper)
 * @param {typeof fetch} [fetchImpl]
 */
export function createApi(apiBase, key, fetchImpl = fetch, wait = (ms) => new Promise((r) => setTimeout(r, ms))) {
  const BASE = `${apiBase.replace(/\/+$/, "")}/api/automation/linkedin-inbox/runner`;

  async function call(method, path, body) {
    let res;
    // The server's own rate limit (429): the request was NOT processed, so waiting and asking again is safe. At most
    // 3 tries. (This is about the orchestrator only; an action on LinkedIn is never retried.)
    for (let attempt = 1; ; attempt++) {
      res = await fetchImpl(`${BASE}${path}`, {
        method,
        headers: { "x-runner-key": key, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      if (res.status !== 429 || attempt >= 3) break;
      const after = Number(res.headers.get("retry-after") ?? res.headers.get("ratelimit-reset") ?? "10");
      await wait(Math.min(Math.max(Number.isFinite(after) ? after : 10, 1), 60) * 1000);
    }
    if (res.status === 401) throw new KeyRefused("The server refused the runner key (wrong, expired or cancelled, or the page is back in Assisted mode). Create a new key on the page.");
    if (res.status === 404 && path === "/heartbeat") throw new KeyRefused("Run DM is off on the server (LINKEDIN_FULL_AUTO_ENABLED / ENABLE_LINKEDIN_INBOX).");
    const type = res.headers.get("content-type") ?? "";
    if (!res.ok) {
      const text = type.includes("json") ? ((await res.json()).error ?? "") : (await res.text()).slice(0, 300);
      throw new Error(`Server answered ${res.status}: ${text}`);
    }
    return type.includes("json") ? res.json() : Buffer.from(await res.arrayBuffer());
  }

  const enc = encodeURIComponent;
  return {
    poll: (loggedIn) => call("POST", "/heartbeat", { loggedIn }),
    state: (runId) => call("GET", `/runs/${enc(runId)}`),
    step: (runId, body) => call("POST", `/runs/${enc(runId)}/step`, body),
    next: (runId, from = "next") => call("GET", `/runs/${enc(runId)}/next?from=${enc(from)}`),
    check: (runId, actionId, kind) => call("POST", `/runs/${enc(runId)}/check`, { actionId, kind }),
    result: (runId, body) => call("POST", `/runs/${enc(runId)}/result`, body),
    end: (runId, reason, message) => call("POST", `/runs/${enc(runId)}/end`, { reason, message: message ?? null }),
    warning: (runId, kind, text, actionId) => call("POST", "/warning", { runId, kind, text, actionId }),
    media: (mediaId) => call("GET", `/media/${enc(mediaId)}`),
  };
}
