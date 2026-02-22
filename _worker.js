/**
 * _worker.js — PDF Platform Orchestrator
 *
 * ═══ Bindings (Pages Dashboard → Settings → Functions) ═══════
 *
 * Durable Objects:
 *   CREDIT_COUNTER   CreditCounter   src/CreditCounter.js
 *
 * D1 Databases:
 *   DB               pdf-platform-db  (schema.sql)
 *
 * R2 Buckets:
 *   PDF_R2           pdf-platform-files
 *
 * KV Namespaces:
 *   PRO_KV           (Stripe event idempotency — opsiyonel D1 yedeği)
 *
 * Secrets:
 *   CLIENT_ID_SECRET      openssl rand -base64 32
 *   STRIPE_SECRET_KEY     sk_live_...
 *   STRIPE_WEBHOOK_SECRET whsec_...
 *   PROCESSOR_URL         https://processor.example.com
 *   PROCESSOR_SECRET      openssl rand -hex 32
 *
 * Vars:
 *   ALLOWED_ORIGIN        https://pdfyeri.com
 *   FREE_DAILY_CREDITS    5
 *   PRO_DAILY_CREDITS     200
 *   JOB_TTL_SECONDS       3600
 *   MAX_UPLOAD_MB         50
 */

import { CreditCounter } from "./src/CreditCounter.js";
export { CreditCounter };

// ── Cron: KVKK R2 + D1 cleanup (her saat) ────────────────────
export const scheduled = async (event, env, ctx) => {
  ctx.waitUntil(kvkkCleanup(env));
};

// ─────────────────────────────────────────────────────────────
// CONSTANTS
// ─────────────────────────────────────────────────────────────
const ALLOWED_JOB_TOOLS = new Set(["compress-strong"]);

const VALID_TOOLS = new Set([
  "merge","compress","split","convert","watermark",
  "rotate","unlock","protect","extract","reorder",
]);
const TOOL_ALIAS = {
  "pdf-birlestir":"merge",  "pdf-sikistir":"compress", "pdf-bol":"split",
  "pdf-to-jpg":"convert",   "jpg-to-pdf":"convert",    "pdf-dondur":"rotate",
  "sayfa-sil":"extract",    "sayfa-sirala":"reorder",
  "pdf-kilitle":"protect",  "qr-kod-ekle":"watermark",
};

// ─────────────────────────────────────────────────────────────
// ROUTER
// ─────────────────────────────────────────────────────────────
export default {
  async fetch(request, env, ctx) {
    const { method, pathname: path } = Object.assign(
      {}, new URL(request.url), { pathname: new URL(request.url).pathname }
    );

    if (method === "OPTIONS")
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });

    // Job API — multipart upload, büyük boyut izinli
    if (method === "POST" && path === "/api/jobs/submit")
      return handleJobSubmit(request, env, ctx);

    // Küçük JSON endpoint'leri — body boyut koruması
    if (method === "POST" && path.startsWith("/api/") && path !== "/api/billing/webhook") {
      const cl = parseInt(request.headers.get("content-length") || "0", 10);
      if (cl > 512_000) return jsonErr("PAYLOAD_TOO_LARGE", "Request body çok büyük.", 413, request, env);
    }

    if (method === "GET"  && path.startsWith("/api/jobs/status/")) return handleJobStatus(request, env, ctx);
    if (method === "GET"  && path.startsWith("/api/jobs/result/")) return handleJobResult(request, env, ctx);
    if (method === "POST" && path === "/api/jobs/callback")           return handleJobCallback(request, env);
    if (method === "GET"  && path === "/api/credits/status")       return handleCreditStatus(request, env);
    if (method === "POST" && path === "/api/credits/consume")      return handleCreditConsume(request, env, ctx);
    if (method === "POST" && path === "/api/billing/checkout")     return handleCheckout(request, env, ctx);
    if (method === "POST" && path === "/api/billing/webhook")      return handleWebhook(request, env, ctx);
    if (method === "POST" && path === "/api/billing/portal")       return handlePortal(request, env);
    if (method === "GET"  && path === "/api/billing/status")       return handleBillingStatus(request, env);

    if (path.startsWith("/api/"))
      return jsonErr("NOT_FOUND", `Bilinmeyen endpoint: ${path}`, 404, request, env);

    return env.ASSETS.fetch(request);
  },
};

// ═════════════════════════════════════════════════════════════
// JOB SUBMIT — Dosya R2'ye yüklenir, processor tetiklenir
// ═════════════════════════════════════════════════════════════
async function handleJobSubmit(request, env, ctx) {
  // 1) Kimlik + Pro kontrolü
  const ident = await identify(request, env);
  if (!ident) return jsonErr("CONFIG_ERROR", "CLIENT_ID_SECRET eksik.", 500, request, env);
  const { clientId, tier, setCookie } = ident;

  if (tier !== "pro")
    return jsonErr("FORBIDDEN", "Güçlü sıkıştırma yalnızca Pro kullanıcılara açıktır.", 403, request, env);

  // 2) Çok katmanlı rate limit + abuse koruması
  const ip = clientIp(request);

  // 2a) IP bazlı rate limit (KV — hızlı)
  if (ip && env.PRO_KV) {
    const ipHash  = await shortHash(ip);
    const ipKey   = `rl_ip::${ipHash}::${Math.floor(Date.now() / 3_600_000)}`;
    const ipCount = parseInt(await env.PRO_KV.get(ipKey).catch(() => "0") || "0", 10);
    if (ipCount >= 30)
      return jsonErr("RATE_LIMITED", "IP başına saatte en fazla 30 job gönderilebilir.", 429, request, env,
        { "Retry-After": String(3600 - (Date.now() % 3_600_000) / 1000 | 0) });
    env.PRO_KV.put(ipKey, String(ipCount + 1), { expirationTtl: 3600 }).catch(() => {});
  }

  // 2b) Kullanıcı bazlı günlük job limiti (D1)
  if (env.DB) {
    const userJobs = await env.DB
      .prepare("SELECT COUNT(*) as c FROM jobs WHERE client_id = ? AND created_at > ? AND status != 'deleted'")
      .bind(clientId, Date.now() - 86_400_000)
      .first().catch(() => null);
    const dailyLimit = tier === "pro" ? 200 : 10;
    if ((userJobs?.c ?? 0) >= dailyLimit)
      return jsonErr("RATE_LIMITED",
        `Günlük ${dailyLimit} job limitine ulaştınız. ${tier === "free" ? "Pro'ya geçerek 200 job/gün kullanabilirsiniz." : "Yarın tekrar deneyin."}`,
        429, request, env);
  }

  // 2c) Aynı kullanıcıdan eş zamanlı aktif job limiti
  if (env.DB) {
    const activeJobs = await env.DB
      .prepare("SELECT COUNT(*) as c FROM jobs WHERE client_id = ? AND status IN ('pending','processing') AND created_at > ?")
      .bind(clientId, Date.now() - 600_000) // son 10 dakika
      .first().catch(() => null);
    if ((activeJobs?.c ?? 0) >= 3)
      return jsonErr("RATE_LIMITED",
        "Aynı anda en fazla 3 aktif job olabilir. Lütfen mevcut işlemlerin bitmesini bekleyin.",
        429, request, env);
  }

  // 3) Form parse
  let fd;
  try { fd = await request.formData(); }
  catch { return jsonErr("BAD_REQUEST", "Multipart form bekleniyor.", 400, request, env); }

  const toolRaw = fd.get("tool");
  const opId    = fd.get("opId");
  const file    = fd.get("file");

  if (!toolRaw || !ALLOWED_JOB_TOOLS.has(toolRaw))
    return jsonErr("INVALID_TOOL", `Geçersiz araç: ${toolRaw}`, 400, request, env);
  if (!safeOpId(opId))
    return jsonErr("INVALID_OP", "opId 10-64 karakter [a-zA-Z0-9_-] olmalı.", 400, request, env);
  if (!file || typeof file.arrayBuffer !== "function")
    return jsonErr("BAD_REQUEST", "Dosya alanı eksik.", 400, request, env);

  // 4) Idempotency — aynı opId ile ikinci submit → mevcut job döner
  if (env.DB) {
    const ex = await env.DB
      .prepare("SELECT id, status FROM jobs WHERE idempotency_key = ?")
      .bind(opId).first().catch(() => null);
    if (ex)
      return json({ ok: true, data: { jobId: ex.id, status: ex.status, idempotent: true } }, 200, request, env);
  }

  // 5) Dosya doğrulama
  const maxMB    = parseInt(env.MAX_UPLOAD_MB || "50", 10);
  const maxBytes = maxMB * 1024 * 1024;
  const bytes    = new Uint8Array(await file.arrayBuffer());

  if (bytes.length > maxBytes)
    return jsonErr("PAYLOAD_TOO_LARGE", `Dosya max ${maxMB} MB olabilir.`, 413, request, env);
  if (bytes.length < 5 || new TextDecoder().decode(bytes.slice(0, 5)) !== "%PDF-")
    return jsonErr("INVALID_FILE", "Geçerli bir PDF değil (%PDF- header eksik).", 400, request, env);
  if (file.type && file.type !== "application/pdf" && !file.name?.endsWith(".pdf"))
    return jsonErr("INVALID_FILE_TYPE", "Yalnızca PDF kabul edilir.", 415, request, env);

  // 6) Filename sanitize
  const safeName = (file.name || "upload.pdf")
    .replace(/[^\w.\-]/g, "_").replace(/_{2,}/g, "_").slice(0, 100);

  // Aynı dosyanın spam tekrarını engelle — içerik parmak izi
  // İlk 512 + son 512 byte + boyut → hızlı hash, RAM-safe
  const fpSlice = new Uint8Array([
    ...bytes.slice(0, 512),
    ...bytes.slice(Math.max(0, bytes.length - 512)),
    ...new Uint8Array(new Float64Array([bytes.length]).buffer),
  ]);
  const fpBuf  = await crypto.subtle.digest("SHA-256", fpSlice);
  const fpHash = Array.from(new Uint8Array(fpBuf)).slice(0, 8)
    .map(b => b.toString(16).padStart(2, "0")).join("");

  if (env.PRO_KV) {
    const fpKey  = `fp::${clientId}::${fpHash}`;
    const fpSeen = await env.PRO_KV.get(fpKey).catch(() => null);
    if (fpSeen && env.DB) {
      const cached = await env.DB
        .prepare("SELECT id, status FROM jobs WHERE id = ?")
        .bind(fpSeen).first().catch(() => null);
      if (cached)
        return json({ ok: true, data: { jobId: cached.id, status: cached.status, cached: true } }, 200, request, env);
    }
  }

  const jobId     = crypto.randomUUID();
  const ttl       = parseInt(env.JOB_TTL_SECONDS || "3600", 10);
  const now       = Date.now();
  const expiresAt = now + ttl * 1000;
  const inputKey  = `jobs/input/${jobId}/${safeName}`;

  // 7) R2'ye yükle — KVKK: sadece geçici, TTL'li
  if (!env.PDF_R2)
    return jsonErr("CONFIG_ERROR", "PDF_R2 binding eksik.", 500, request, env);

  await env.PDF_R2.put(inputKey, bytes, {
    httpMetadata:   { contentType: "application/pdf" },
    customMetadata: { clientId, jobId, expiresAt: String(expiresAt) },
  });

  // 8) D1'e job kaydı
  if (env.DB) {
    await env.DB
      .prepare(`INSERT INTO jobs
        (id, idempotency_key, client_id, tool, status,
         input_r2_key, input_bytes, options, created_at, updated_at, expires_at)
        VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`)
      .bind(
        jobId, opId, clientId, toolRaw,
        inputKey, bytes.length,
        JSON.stringify({ compression_level: fd.get("level") || "recommended" }),
        now, now, expiresAt
      ).run().catch(err => console.error("[D1 insert]", err.message));
  }

  // Dosya parmak izini jobId ile güncelle (spam koruması için)
  if (env.PRO_KV) {
    const fpKey2 = `fp::${clientId}::${fpHash}`;
    env.PRO_KV.put(fpKey2, jobId, { expirationTtl: 300 }).catch(() => {});
  }

  // 9) Processor tetikle — fire-and-forget
  if (!env.PROCESSOR_URL || !env.PROCESSOR_SECRET)
    return jsonErr("CONFIG_ERROR", "PROCESSOR_URL veya PROCESSOR_SECRET eksik.", 500, request, env);

  ctx.waitUntil(dispatchToProcessor(env, {
    jobId,
    inputKey,
    outputKey: `jobs/output/${jobId}/result.pdf`,
    tool:      toolRaw,
    options:   { compression_level: fd.get("level") || "recommended" },
  }));

  return json(
    { ok: true, data: { jobId, status: "pending" } },
    202, request, env, cookieHeader(setCookie)
  );
}

// ─────────────────────────────────────────────────────────────
// Processor çağrısı — Worker binary çalıştırmaz,
// sadece HTTP ile ayrı container'a iş gönderir
// ─────────────────────────────────────────────────────────────
async function dispatchToProcessor(env, payload) {
  try {
    // D1: pending → processing
    if (env.DB) {
      await env.DB
        .prepare("UPDATE jobs SET status='processing', updated_at=?, processor_ack=1 WHERE id=?")
        .bind(Date.now(), payload.jobId).run();
    }

    const resp = await fetch(`${env.PROCESSOR_URL}/process/compress`, {
      method:  "POST",
      headers: {
        "Content-Type":  "application/json",
        "Authorization": `Bearer ${env.PROCESSOR_SECRET}`,
      },
      body: JSON.stringify(payload),
      // CF Workers default: 30s timeout — processor hızlı dönmeli
    });

    if (!resp.ok) {
      const msg = await resp.text().catch(() => "");
      throw new Error(`Processor ${resp.status}: ${msg.slice(0, 200)}`);
    }

    // Processor sync dönüş yapıyorsa body'de status gelebilir;
    // async dönüşte processor /api/jobs/callback'i çağırır.
    const data = await resp.json().catch(() => null);
    if (data?.status === "done" && data?.outputKey && env.DB) {
      await env.DB
        .prepare("UPDATE jobs SET status='done', output_r2_key=?, output_bytes=?, updated_at=? WHERE id=?")
        .bind(data.outputKey, data.outputBytes || 0, Date.now(), payload.jobId).run();
    }

  } catch (err) {
    console.error(`[processor] Job ${payload.jobId}:`, err.message);
    if (env.DB) {
      await env.DB
        .prepare("UPDATE jobs SET status='failed', error_message=?, updated_at=? WHERE id=?")
        .bind(err.message.slice(0, 500), Date.now(), payload.jobId).run();
    }
  }
}

// ─────────────────────────────────────────────────────────────
// Processor callback — processor işi bitince bunu çağırır
// POST /api/jobs/callback  (PROCESSOR_SECRET ile korunur)
// ─────────────────────────────────────────────────────────────
async function handleJobCallback(request, env) {
  const auth = (request.headers.get("Authorization") || "").replace("Bearer ", "");
  if (!env.PROCESSOR_SECRET || !timingSafeEq(auth, env.PROCESSOR_SECRET))
    return new Response("Unauthorized", { status: 401 });

  let body;
  try { body = await request.json(); }
  catch { return new Response("Bad JSON", { status: 400 }); }

  const { jobId, status, outputKey, outputBytes, errorMessage } = body || {};
  if (!jobId || !status) return new Response("jobId + status gerekli", { status: 400 });

  if (env.DB) {
    if (status === "done") {
      await env.DB
        .prepare("UPDATE jobs SET status='done', output_r2_key=?, output_bytes=?, updated_at=? WHERE id=?")
        .bind(outputKey || null, outputBytes || 0, Date.now(), jobId).run();
    } else {
      await env.DB
        .prepare("UPDATE jobs SET status='failed', error_message=?, updated_at=? WHERE id=?")
        .bind((errorMessage || "").slice(0, 500), Date.now(), jobId).run();
    }
  }

  return new Response(JSON.stringify({ ok: true }), {
    headers: { "Content-Type": "application/json" },
  });
}

// ─────────────────────────────────────────────────────────────
// JOB STATUS
// ─────────────────────────────────────────────────────────────
async function handleJobStatus(request, env) {
  const jobId = new URL(request.url).pathname.split("/").pop();
  if (!jobId || !/^[0-9a-f-]{36}$/.test(jobId))
    return jsonErr("BAD_REQUEST", "Geçersiz jobId.", 400, request, env);

  const ident = await identify(request, env);
  if (!ident) return jsonErr("CONFIG_ERROR", "CLIENT_ID_SECRET eksik.", 500, request, env);

  if (!env.DB) return jsonErr("CONFIG_ERROR", "DB binding eksik.", 500, request, env);

  const row = await env.DB
    .prepare("SELECT id, client_id, status, error_message, updated_at FROM jobs WHERE id=?")
    .bind(jobId).first().catch(() => null);

  if (!row) return jsonErr("NOT_FOUND", "Job bulunamadı veya süresi doldu.", 404, request, env);
  if (row.client_id !== ident.clientId)
    return jsonErr("FORBIDDEN", "Bu job'a erişim yetkiniz yok.", 403, request, env);

  return json({
    ok:   true,
    data: { jobId: row.id, status: row.status, message: row.error_message || null },
  }, 200, request, env, { "Cache-Control": "no-store" });
}

// ─────────────────────────────────────────────────────────────
// JOB RESULT — R2'den indir
// ─────────────────────────────────────────────────────────────
async function handleJobResult(request, env) {
  const jobId = new URL(request.url).pathname.split("/").pop();
  if (!jobId || !/^[0-9a-f-]{36}$/.test(jobId))
    return jsonErr("BAD_REQUEST", "Geçersiz jobId.", 400, request, env);

  const ident = await identify(request, env);
  if (!ident) return jsonErr("CONFIG_ERROR", "CLIENT_ID_SECRET eksik.", 500, request, env);

  if (!env.DB)    return jsonErr("CONFIG_ERROR", "DB binding eksik.", 500, request, env);
  if (!env.PDF_R2) return jsonErr("CONFIG_ERROR", "PDF_R2 binding eksik.", 500, request, env);

  const row = await env.DB
    .prepare("SELECT client_id, status, output_r2_key FROM jobs WHERE id=?")
    .bind(jobId).first().catch(() => null);

  if (!row) return jsonErr("NOT_FOUND", "Job bulunamadı.", 404, request, env);
  if (row.client_id !== ident.clientId)
    return jsonErr("FORBIDDEN", "Erişim yetkisi yok.", 403, request, env);
  if (row.status !== "done")
    return jsonErr("NOT_READY", `İşlem henüz bitmedi (${row.status}).`, 409, request, env);
  if (!row.output_r2_key)
    return jsonErr("NOT_FOUND", "Çıktı dosyası kaydedilmemiş.", 404, request, env);

  const obj = await env.PDF_R2.get(row.output_r2_key);
  if (!obj) return jsonErr("NOT_FOUND", "Dosya süresi dolmuş olabilir.", 404, request, env);

  const buf      = await obj.arrayBuffer();
  const filename = row.output_r2_key.split("/").pop() || "result.pdf";

  return new Response(buf, {
    status:  200,
    headers: {
      "Content-Type":        "application/pdf",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control":       "no-store",
      "X-Robots-Tag":        "noindex",
    },
  });
}

// ═════════════════════════════════════════════════════════════
// CREDIT HANDLERS
// ═════════════════════════════════════════════════════════════
async function handleCreditStatus(request, env) {
  const ident = await identify(request, env);
  if (!ident) return jsonErr("CONFIG_ERROR", "CLIENT_ID_SECRET eksik.", 500, request, env);

  const { clientId, tier, setCookie } = ident;
  const { freeCap, proCap } = caps(env);
  const limit   = tier === "pro" ? proCap : freeCap;
  const resetAt = nextMidnight();

  const stub = doStub(env, clientId);
  const r    = await stub.fetch("https://do/status").catch(() => null);
  const used = r ? Number((await r.json().catch(() => ({}))).used ?? 0) : 0;

  return json(
    { ok: true, tier, used, remaining: Math.max(0, limit - used), limit, resetAt },
    200, request, env, cookieHeader(setCookie)
  );
}

async function handleCreditConsume(request, env, ctx) {
  let body;
  try { body = await request.json(); }
  catch { return jsonErr("BAD_REQUEST", "Geçersiz JSON.", 400, request, env); }

  const tool = normalizeTool(body?.tool);
  const opId = safeOpId(body?.opId);

  if (!tool) return jsonErr("INVALID_TOOL", `Bilinmeyen araç: ${body?.tool}`, 400, request, env);
  if (!opId) return jsonErr("INVALID_OP", "opId 10-64 karakter [a-zA-Z0-9_-] olmalı.", 400, request, env);

  const ident = await identify(request, env);
  if (!ident) return jsonErr("CONFIG_ERROR", "CLIENT_ID_SECRET eksik.", 500, request, env);
  const { clientId, tier, setCookie } = ident;
  const { freeCap, proCap } = caps(env);

  const stub   = doStub(env, clientId);
  const doResp = await stub.fetch("https://do/consume", {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify({ tool, opId, tier, freeCap, proCap }),
  });

  const data  = await doResp.json().catch(() => ({ ok: false, error: { code: "PARSE_ERROR" } }));
  const extra = { ...rlHeaders(doResp), ...cookieHeader(setCookie) };
  return json(data, doResp.status, request, env, extra);
}

// ═════════════════════════════════════════════════════════════
// BILLING — Stripe (no SDK, raw fetch)
// ═════════════════════════════════════════════════════════════
async function handleCheckout(request, env) {
  if (!env.STRIPE_SECRET_KEY)
    return jsonErr("CONFIG_ERROR", "Stripe yapılandırılmamış.", 500, request, env);

  let body;
  try { body = await request.json(); }
  catch { return jsonErr("BAD_REQUEST", "Geçersiz JSON.", 400, request, env); }

  const priceId = body?.priceId;
  if (!priceId || typeof priceId !== "string" || !priceId.startsWith("price_"))
    return jsonErr("BAD_REQUEST", "Geçerli priceId gerekli (price_...).", 400, request, env);

  const ident = await identify(request, env);
  if (!ident) return jsonErr("CONFIG_ERROR", "CLIENT_ID_SECRET eksik.", 500, request, env);

  const origin  = new URL(request.url).origin;
  const session = await stripePost(env, "/v1/checkout/sessions", {
    mode:                      "subscription",
    payment_method_types:      ["card"],
    "line_items[0][price]":    priceId,
    "line_items[0][quantity]": "1",
    success_url:               `${origin}/pricing.html?success=1&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url:                `${origin}/pricing.html?cancelled=1`,
    "metadata[clientId]":      ident.clientId,
  });

  if (!session.ok) {
    console.error("[checkout] Stripe:", session.status, session.body?.error?.message);
    return jsonErr("STRIPE_ERROR", "Checkout oturumu oluşturulamadı.", 502, request, env);
  }
  return json({ ok: true, url: session.body.url }, 200, request, env);
}

async function handleWebhook(request, env, ctx) {
  if (!env.STRIPE_SECRET_KEY || !env.STRIPE_WEBHOOK_SECRET)
    return new Response("Stripe yapılandırılmamış.", { status: 500 });

  const sig = request.headers.get("stripe-signature");
  if (!sig) return new Response("stripe-signature eksik.", { status: 400 });

  const rawBody = await request.text();
  let event;
  try {
    event = await verifyStripeWebhook(rawBody, sig, env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error("[webhook] İmza hatası:", err.message);
    return new Response(JSON.stringify({ ok: false, error: "Geçersiz imza." }),
      { status: 400, headers: { "Content-Type": "application/json" } });
  }

  // Idempotency — D1 önce, KV fallback
  if (env.DB) {
    try {
      await env.DB
        .prepare("INSERT OR IGNORE INTO stripe_events (event_id, processed, created_at) VALUES (?,1,?)")
        .bind(event.id, Date.now()).run();
      const row = await env.DB
        .prepare("SELECT processed FROM stripe_events WHERE event_id=?")
        .bind(event.id).first();
      if (row?.processed > 1)
        return new Response(JSON.stringify({ ok: true, skipped: true }),
          { status: 200, headers: { "Content-Type": "application/json" } });
      await env.DB
        .prepare("UPDATE stripe_events SET processed=processed+1 WHERE event_id=?")
        .bind(event.id).run();
    } catch { /* D1 yoksa devam */ }
  }

  ctx.waitUntil(processStripeEvent(event, env));
  return new Response(JSON.stringify({ ok: true, received: true }),
    { status: 200, headers: { "Content-Type": "application/json" } });
}

async function processStripeEvent(event, env) {
  try {
    switch (event.type) {
      case "checkout.session.completed": {
        const s        = event.data.object;
        const clientId = s.metadata?.clientId;
        if (!clientId) { console.error("[webhook] clientId yok"); return; }
        if (env.DB) {
          await env.DB.prepare(`
            INSERT INTO pro_plans (client_id, stripe_customer, stripe_sub, active, activated_at)
            VALUES (?, ?, ?, 1, ?)
            ON CONFLICT(client_id) DO UPDATE SET
              stripe_customer=excluded.stripe_customer,
              stripe_sub=excluded.stripe_sub,
              active=1, activated_at=excluded.activated_at, cancelled_at=NULL
          `).bind(clientId, s.customer, s.subscription, Date.now()).run();
        }
        // KV fallback
        if (env.PRO_KV) {
          await env.PRO_KV.put(`pro::${clientId}`,
            JSON.stringify({ pro: true, customerId: s.customer, subscriptionId: s.subscription, activatedAt: Date.now() }),
            { expirationTtl: 400 * 86400 });
        }
        console.log("[webhook] Pro aktif:", clientId);
        break;
      }
      case "invoice.payment_succeeded": {
        const cid = await customerToClient(env, event.data.object.customer);
        if (cid && env.DB)
          await env.DB.prepare("UPDATE pro_plans SET renewed_at=?, active=1 WHERE client_id=?")
            .bind(Date.now(), cid).run();
        break;
      }
      case "customer.subscription.deleted":
      case "invoice.payment_failed": {
        const cid = await customerToClient(env, event.data.object.customer);
        if (cid) {
          if (env.DB)
            await env.DB.prepare("UPDATE pro_plans SET active=0, cancelled_at=? WHERE client_id=?")
              .bind(Date.now(), cid).run();
          if (env.PRO_KV) await env.PRO_KV.delete(`pro::${cid}`);
          console.log("[webhook] Pro iptal:", cid);
        }
        break;
      }
    }
  } catch (err) {
    console.error("[webhook] processStripeEvent:", err.message);
  }
}

async function customerToClient(env, customerId) {
  if (!customerId) return null;
  if (env.DB) {
    const row = await env.DB
      .prepare("SELECT client_id FROM pro_plans WHERE stripe_customer=? LIMIT 1")
      .bind(customerId).first().catch(() => null);
    if (row?.client_id) return row.client_id;
  }
  if (env.PRO_KV) {
    const d = await env.PRO_KV.get(`cust::${customerId}`, { type: "json" }).catch(() => null);
    return d?.clientId || null;
  }
  return null;
}

async function handlePortal(request, env) {
  if (!env.STRIPE_SECRET_KEY)
    return jsonErr("CONFIG_ERROR", "Stripe yapılandırılmamış.", 500, request, env);

  const ident = await identify(request, env);
  if (!ident) return jsonErr("CONFIG_ERROR", "CLIENT_ID_SECRET eksik.", 500, request, env);

  const plan = await getProPlan(env, ident.clientId);
  if (!plan?.stripe_customer)
    return jsonErr("NOT_FOUND", "Aktif abonelik bulunamadı.", 404, request, env);

  const origin = new URL(request.url).origin;
  const portal = await stripePost(env, "/v1/billing_portal/sessions", {
    customer:   plan.stripe_customer,
    return_url: `${origin}/pricing.html`,
  });

  if (!portal.ok) return jsonErr("STRIPE_ERROR", "Portal oturumu oluşturulamadı.", 502, request, env);
  return json({ ok: true, url: portal.body.url }, 200, request, env);
}

async function handleBillingStatus(request, env) {
  const ident = await identify(request, env);
  if (!ident) return jsonErr("CONFIG_ERROR", "CLIENT_ID_SECRET eksik.", 500, request, env);

  const plan = await getProPlan(env, ident.clientId);
  return json({
    ok:          true,
    isPro:       !!(plan?.active),
    activatedAt: plan?.activated_at || null,
  }, 200, request, env);
}

// ═════════════════════════════════════════════════════════════
// KVKK CLEANUP CRON — R2 + D1 geçici dosyaları temizle
// ═════════════════════════════════════════════════════════════
async function kvkkCleanup(env) {
  if (!env.DB || !env.PDF_R2) return;
  try {
    const expired = await env.DB
      .prepare("SELECT id, input_r2_key, output_r2_key FROM jobs WHERE expires_at < ? AND status != 'deleted'")
      .bind(Date.now()).all().catch(() => ({ results: [] }));

    for (const row of expired.results || []) {
      if (row.input_r2_key)  await env.PDF_R2.delete(row.input_r2_key).catch(() => {});
      if (row.output_r2_key) await env.PDF_R2.delete(row.output_r2_key).catch(() => {});

      await env.DB.prepare("UPDATE jobs SET status='deleted', updated_at=? WHERE id=?")
        .bind(Date.now(), row.id).run().catch(() => {});
      await env.DB.prepare("INSERT INTO cleanup_log (job_id, deleted_at, reason) VALUES (?,?,'expired')")
        .bind(row.id, Date.now()).run().catch(() => {});

      console.log(`[cleanup] Silindi: ${row.id}`);
    }
  } catch (err) {
    console.error("[cleanup] Hata:", err.message);
  }
}

// ═════════════════════════════════════════════════════════════
// IDENTITY — HMAC-signed cookie + D1 pro plan kontrolü
// ═════════════════════════════════════════════════════════════
async function identify(request, env) {
  if (!env.CLIENT_ID_SECRET) return null;

  const cookies = parseCookies(request.headers.get("Cookie") || "");
  const packed  = cookies["__cid"] || null;

  let clientId = null;
  if (packed) {
    const dot = packed.indexOf(".");
    if (dot > 0) {
      const cid = packed.slice(0, dot);
      const sig = packed.slice(dot + 1);
      if (await verifyHmac(cid, sig, env.CLIENT_ID_SECRET)) clientId = cid;
    }
  }

  const isNew = !clientId;
  if (isNew) clientId = crypto.randomUUID();

  // Pro kontrolü: D1 önce, KV fallback
  let isPro = false;
  const plan = await getProPlan(env, clientId);
  isPro = !!(plan?.active);

  const tier      = isPro ? "pro" : "free";
  const sig       = isNew ? await signHmac(clientId, env.CLIENT_ID_SECRET) : null;
  const setCookie = isNew
    ? `__cid=${clientId}.${sig}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax`
    : null;

  return { clientId, tier, setCookie };
}

async function getProPlan(env, clientId) {
  if (env.DB) {
    const row = await env.DB
      .prepare("SELECT active, stripe_customer, activated_at FROM pro_plans WHERE client_id=?")
      .bind(clientId).first().catch(() => null);
    if (row) return row;
  }
  // KV fallback
  if (env.PRO_KV) {
    const d = await env.PRO_KV.get(`pro::${clientId}`, { type: "json" }).catch(() => null);
    if (d) return { active: d.pro ? 1 : 0, stripe_customer: d.customerId, activated_at: d.activatedAt };
  }
  return null;
}

// ═════════════════════════════════════════════════════════════
// STRIPE HELPERS
// ═════════════════════════════════════════════════════════════
async function stripePost(env, path, params) {
  const resp = await fetch(`https://api.stripe.com${path}`, {
    method:  "POST",
    headers: {
      Authorization:  `Bearer ${env.STRIPE_SECRET_KEY}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(params).toString(),
  });
  const body = await resp.json().catch(() => ({}));
  return { ok: resp.ok, status: resp.status, body };
}

async function verifyStripeWebhook(rawBody, sigHeader, secret) {
  const parts     = Object.fromEntries(sigHeader.split(",").map(p => p.split("=")));
  const timestamp = parts["t"];
  const v1        = parts["v1"];
  if (!timestamp || !v1) throw new Error("Malformed stripe-signature");

  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300)
    throw new Error("Webhook timestamp çok eski (>5 dakika)");

  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const mac      = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${rawBody}`));
  const expected = Array.from(new Uint8Array(mac)).map(b => b.toString(16).padStart(2, "0")).join("");

  if (!timingSafeEq(expected, v1)) throw new Error("İmza eşleşmiyor");
  return JSON.parse(rawBody);
}

// ═════════════════════════════════════════════════════════════
// RESPONSE HELPERS
// ═════════════════════════════════════════════════════════════
function corsHeaders(request, env, extra = {}) {
  const allowed = (env.ALLOWED_ORIGIN || "").trim() || new URL(request.url).origin;
  const origin  = request.headers.get("Origin") || "";
  const h = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age":       "86400",
    "Vary":                         "Origin",
    ...extra,
  };
  if (origin === allowed) {
    h["Access-Control-Allow-Origin"]      = origin;
    h["Access-Control-Allow-Credentials"] = "true";
  }
  return h;
}

function json(obj, status, request, env, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: corsHeaders(request, env, {
      "Content-Type":  "application/json",
      "Cache-Control": "no-store",
      ...extra,
    }),
  });
}

function jsonErr(code, message, status, request, env, extra = {}) {
  return json({ ok: false, error: { code, message } }, status, request, env, extra);
}

// ═════════════════════════════════════════════════════════════
// UTILITY
// ═════════════════════════════════════════════════════════════
function caps(env) {
  return {
    freeCap: parseInt(env.FREE_DAILY_CREDITS || "5",   10),
    proCap:  parseInt(env.PRO_DAILY_CREDITS  || "200", 10),
  };
}

function doStub(env, clientId) {
  return env.CREDIT_COUNTER.get(env.CREDIT_COUNTER.idFromName(clientId));
}

function nextMidnight() {
  const d = new Date(); d.setUTCHours(24, 0, 0, 0); return d.getTime();
}

function clientIp(request) {
  return (request.headers.get("CF-Connecting-IP") ||
          request.headers.get("X-Forwarded-For")  || "").split(",")[0].trim() || null;
}

function rlHeaders(resp) {
  const h = {};
  for (const k of ["X-RateLimit-Limit", "X-RateLimit-Remaining", "X-RateLimit-Reset", "Retry-After"]) {
    const v = resp.headers?.get?.(k);
    if (v) h[k] = v;
  }
  return h;
}

function cookieHeader(setCookie) {
  return setCookie ? { "Set-Cookie": setCookie } : {};
}

async function shortHash(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf)).slice(0, 8).map(b => b.toString(16).padStart(2, "0")).join("");
}

async function signHmac(msg, secret) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const buf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg));
  return b64url(new Uint8Array(buf));
}

async function verifyHmac(msg, sig, secret) {
  try { return timingSafeEq(await signHmac(msg, secret), sig); }
  catch { return false; }
}

function timingSafeEq(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

function b64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function normalizeTool(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const v = raw.trim().toLowerCase();
  const c = TOOL_ALIAS[v] ?? v;
  return VALID_TOOLS.has(c) ? c : null;
}

function safeOpId(opId) {
  if (typeof opId !== "string") return null;
  const v = opId.trim();
  return v.length >= 10 && v.length <= 64 && /^[a-zA-Z0-9\-_]+$/.test(v) ? v : null;
}

function parseCookies(header) {
  const out = {};
  for (const part of (header || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx < 1) continue;
    out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return out;
}
