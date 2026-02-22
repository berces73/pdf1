// src/CreditCounter.js — Durable Object
// Binding: CREDIT_COUNTER
// Routes: GET /status  |  POST /consume

export class CreditCounter {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    const { method, pathname } = { method: request.method, pathname: new URL(request.url).pathname };
    if (method === "GET"  && pathname === "/status")  return this._status();
    if (method === "POST" && pathname === "/consume") return this._consume(request);
    return this._json({ ok: false, error: { code: "NOT_FOUND" } }, 404);
  }

  // ── Tool costs (server-side only, client cannot override) ──
  static COSTS = {
    merge: 1, compress: 1, split: 1, rotate: 1,
    extract: 1, reorder: 1, watermark: 1,
    convert: 2, protect: 2, unlock: 3,
  };

  async _status() {
    const used = (await this.state.storage.get(this._usageKey())) ?? 0;
    return this._json({ ok: true, used });
  }

  async _consume(request) {
    let body;
    try { body = await request.json(); }
    catch { return this._json({ ok: false, error: { code: "BAD_REQUEST", message: "Invalid JSON" } }, 400); }

    const { tool, opId, tier, freeCap, proCap } = body ?? {};

    if (!tool || !CreditCounter.COSTS.hasOwnProperty(tool))
      return this._json({ ok: false, error: { code: "INVALID_TOOL", message: `Unknown tool: ${tool}` } }, 400);
    if (!opId || typeof opId !== "string" || opId.length < 10 || opId.length > 64)
      return this._json({ ok: false, error: { code: "INVALID_OP", message: "opId must be 10-64 chars" } }, 400);
    if (tier !== "free" && tier !== "pro")
      return this._json({ ok: false, error: { code: "INVALID_TIER", message: "tier must be free|pro" } }, 400);

    const cost  = CreditCounter.COSTS[tool];
    const limit = tier === "pro"
      ? (Number.isInteger(proCap)  && proCap  > 0 ? proCap  : 200)
      : (Number.isInteger(freeCap) && freeCap > 0 ? freeCap : 20);

    // ── Rate limit config ───────────────────────────────────
    const RL_WINDOW = 60;        // seconds
    const RL_LIMIT  = 30;        // max consume calls per window per user

    const opKey    = `op::${this._today()}::${opId}`;
    const usageKey = this._usageKey();
    const rlKey    = `rl::${this._rlWindow()}`;
    const resetAt  = this._nextMidnight();

    let result, status, rlHeaders = {};

    await this.state.storage.transaction(async (tx) => {
      // ── Yesterday cleanup (once/day) ─────────────────────
      const cleanKey = `cleanup::${this._today()}`;
      if (!(await tx.get(cleanKey))) {
        await tx.put(cleanKey, 1);
        const old = await tx.list({ prefix: `op::${this._yesterday()}::`, limit: 512 });
        if (old.size) await tx.delete([...old.keys()]);
        await tx.delete([`usage::${this._yesterday()}`, `cleanup::${this._yesterday()}`]);
      }

      // ── Rate limit check ─────────────────────────────────
      const rlCount = (await tx.get(rlKey)) ?? 0;
      const rlNext  = rlCount + 1;
      const rlReset = this._rlWindowReset();

      rlHeaders = {
        "X-RateLimit-Limit":     String(RL_LIMIT),
        "X-RateLimit-Remaining": String(Math.max(0, RL_LIMIT - rlNext)),
        "X-RateLimit-Reset":     String(rlReset),
      };

      if (rlNext > RL_LIMIT) {
        rlHeaders["Retry-After"] = String(rlReset - Math.floor(Date.now() / 1000));
        result = { ok: false, error: { code: "RATE_LIMITED", message: "Too many requests, slow down" } };
        status = 429;
        return;
      }
      await tx.put(rlKey, rlNext, { expirationTtl: RL_WINDOW + 5 });

      // ── Idempotency ──────────────────────────────────────
      const seen = await tx.get(opKey);
      if (seen) {
        if (seen.tool && seen.tool !== tool) {
          result = { ok: false, error: { code: "OP_MISMATCH", message: "opId reused with different tool" } };
          status = 409;
          return;
        }
        result = this._strip(seen);
        status  = seen.ok ? 200 : (seen._status ?? 402);
        return;
      }

      // ── Credit check ─────────────────────────────────────
      const used    = (await tx.get(usageKey)) ?? 0;
      const newUsed = used + cost;

      if (newUsed > limit) {
        // Don't store in opKey — user can upgrade and retry same opId
        result = {
          ok: false,
          error: { code: "CREDIT_EXHAUSTED", message: "Daily credit limit reached" },
          remaining: Math.max(0, limit - used),
          limit, tier, tool, cost, resetAt,
          _status: 402,
        };
        status = 402;
        return;
      }

      // ── Deduct ───────────────────────────────────────────
      await tx.put(usageKey, newUsed, { expirationTtl: 2 * 86400 });
      const ok = { ok: true, remaining: limit - newUsed, limit, tier, tool, cost, resetAt, tool };
      await tx.put(opKey, ok, { expirationTtl: 2 * 86400 });
      result = this._strip(ok);
      status = 200;
    });

    return this._json(result, status, rlHeaders);
  }

  // ── Time helpers ─────────────────────────────────────────
  _today()    { return new Date().toISOString().slice(0, 10).replace(/-/g, ""); }
  _yesterday(){ const d = new Date(); d.setUTCDate(d.getUTCDate()-1); return d.toISOString().slice(0, 10).replace(/-/g, ""); }
  _usageKey() { return `usage::${this._today()}`; }
  _nextMidnight() { const d = new Date(); d.setUTCHours(24,0,0,0); return d.getTime(); }
  _rlWindow()      { return `rl::${Math.floor(Date.now()/1000/60)}`; }
  _rlWindowReset() { return (Math.floor(Date.now()/1000/60)+1)*60; }

  _strip(obj) {
    if (!obj || typeof obj !== "object") return obj;
    const { _status, tool_stored, ...clean } = obj;
    return clean;
  }

  _json(obj, status = 200, extraHeaders = {}) {
    return new Response(JSON.stringify(obj), {
      status,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        ...extraHeaders,
      },
    });
  }
}
