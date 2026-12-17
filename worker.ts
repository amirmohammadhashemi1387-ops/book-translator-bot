/**
 * worker.ts - Worker entry point (fetch + cron), maintenance/recovery jobs and the admin web panel.
 *
 * (Merged from several small modules so the project needs only a few files. Each section below is marked with
 *  "=== module: <name> ===" - this is the original module boundary.)
 */
import { getConfig, type Env, PROVIDER_IDS, type ProviderId } from "./config";
import { listExpiredJobs, listStaleDrafts, listStalledIntake, pruneOldRows, updateUser, getStats, getUsageSummary, listBenchmarkSummary, listJobsByStatus, recentErrors, updateProviderConfig, ensureSchema } from "./database";
import { deleteJob, markTerminal, retryPendingUpdates, handleWebhook } from "./bot";
import { TelegramClient, t } from "./telegram";
import { logger, escapeHtml } from "./utils";
import { csrfToken, safeEqual, verifyBasicAuth } from "./security";
import { runBenchmark } from "./translation";
import { loadRegistry } from "./providers";
export { BookWorkflow } from "./workflows";

// ============================================================================
// === module: maintenance ===
// ============================================================================
/** Hourly cron: enforce file retention, drop abandoned wizard drafts, prune counters. */
export async function runMaintenance(env: Env): Promise<{ expired: number; drafts: number }> {
  const cfg = getConfig(env);
  const expired = await listExpiredJobs(env.DB, new Date().toISOString());
  for (const job of expired) {
    try {
      await deleteJob(env, job);
    } catch (e) {
      logger.error("retention delete failed", { job: job.job_id, err: String(e).slice(0, 100) });
    }
  }
  const drafts = await listStaleDrafts(env.DB, new Date(Date.now() - cfg.draftTtlHours * 3600_000).toISOString());
  for (const job of drafts) {
    try {
      await deleteJob(env, job);
    } catch (e) {
      logger.error("draft cleanup failed", { job: job.job_id, err: String(e).slice(0, 100) });
    }
  }
  await pruneOldRows(env.DB);
  logger.info("maintenance done", { expired: expired.length, drafts: drafts.length });
  return { expired: expired.length, drafts: drafts.length };
}

/**
 * Cron every 5 minutes: (1) retries Telegram updates that FAILED or whose invocation died,
 * (2) fails jobs whose intake (PDF download/validation) was interrupted, so users can simply resend the file.
 * Translation jobs themselves are durable Cloudflare Workflows and need no help here.
 */
export async function runRecovery(env: Env): Promise<{ retried: number; stalled: number }> {
  let retried = 0;
  try {
    retried = await retryPendingUpdates(env);
  } catch (e) {
    logger.error("update retry failed", { err: String(e).slice(0, 150) });
  }
  const stalledJobs = await listStalledIntake(env.DB, new Date(Date.now() - 10 * 60_000).toISOString());
  const tg = new TelegramClient(env.TELEGRAM_BOT_TOKEN);
  for (const job of stalledJobs) {
    try {
      await markTerminal(env, job.job_id, "FAILED", { error_code: "INTAKE_STALLED", error_message: "download_failed" });
      if (job.status_message_id) await tg.editMessage(job.chat_id, job.status_message_id, t(job.ui_lang, "download_failed"));
    } catch (e) {
      logger.error("stalled intake cleanup failed", { job: job.job_id, err: String(e).slice(0, 100) });
    }
  }
  return { retried, stalled: stalledJobs.length };
}

// ============================================================================
// === module: admin-dashboard ===
// ============================================================================
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const isProviderId = (s: unknown): s is ProviderId => typeof s === "string" && (PROVIDER_IDS as readonly string[]).includes(s);

export const BOT_COMMANDS = {
  fa: [
    { command: "start", description: "منوی اصلی" },
    { command: "help", description: "راهنما" },
    { command: "status", description: "وضعیت پردازش" },
    { command: "cancel", description: "لغو ترجمه جاری" },
    { command: "language", description: "زبان ربات و زبان مقصد" },
    { command: "settings", description: "تنظیمات" },
    { command: "history", description: "تاریخچه ترجمه‌ها" },
  ],
  en: [
    { command: "start", description: "Main menu" },
    { command: "help", description: "Help" },
    { command: "status", description: "Processing status" },
    { command: "cancel", description: "Cancel current job" },
    { command: "language", description: "Bot language & target language" },
    { command: "settings", description: "Settings" },
    { command: "history", description: "Translation history" },
  ],
};

/**
 * Admin panel (HTTP Basic auth with ADMIN_PANEL_TOKEN). State-changing requests need a CSRF token (forms) or the custom
 * header `X-Admin-Action` (API/curl) which browsers cannot add cross-site. No filenames or user content are displayed.
 */
export async function handleAdmin(request: Request, env: Env): Promise<Response> {
  if (!(await verifyBasicAuth(request, env.ADMIN_PANEL_TOKEN))) {
    return new Response("Unauthorized", { status: 401, headers: { "www-authenticate": 'Basic realm="admin", charset="UTF-8"' } });
  }
  const url = new URL(request.url);
  const token = env.ADMIN_PANEL_TOKEN!;

  if (request.method === "GET" && url.pathname === "/admin/api/stats") {
    return json({ stats: await getStats(env.DB), usage: await getUsageSummary(env.DB, 7), benchmark: await listBenchmarkSummary(env.DB) });
  }
  if (request.method === "GET" && url.pathname === "/admin/webhook-info") {
    try {
      const info = await new TelegramClient(env.TELEGRAM_BOT_TOKEN).getWebhookInfo();
      return json({ ok: true, expected_url: `${url.origin}/telegram/webhook`, webhook: info });
    } catch (e) {
      return json({ ok: false, error: e instanceof Error ? e.message.replace(env.TELEGRAM_BOT_TOKEN, "***") : "failed" }, 502);
    }
  }
  if (request.method === "GET") return html(await renderDashboard(env, await csrfToken(token), url.origin));

  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
  const form = await request.formData().catch(() => null);
  const csrf = form?.get("csrf");
  const headerOk = request.headers.get("x-admin-action") === "1";
  if (!headerOk && !(typeof csrf === "string" && (await safeEqual(csrf, await csrfToken(token))))) return new Response("Forbidden (CSRF)", { status: 403 });

  const field = (k: string) => {
    const v = form?.get(k);
    return typeof v === "string" ? v.trim() : "";
  };

  switch (url.pathname) {
    case "/admin/provider": {
      const id = field("id");
      if (!isProviderId(id)) return new Response("Bad provider", { status: 400 });
      const action = field("action");
      const value = field("value");
      const n = Number(value);
      if (action === "enable" || action === "disable") await updateProviderConfig(env.DB, id, { enabled: action === "enable" ? 1 : 0, disabled_until: null, consecutive_failures: 0, health_status: "unknown" });
      else if (action === "priority" && Number.isFinite(n)) await updateProviderConfig(env.DB, id, { priority: n });
      else if (action === "model" && value && value.length <= 120) await updateProviderConfig(env.DB, id, { model: value, health_status: "unknown", disabled_until: null });
      else if (action === "rpm" && Number.isFinite(n) && n >= 0) await updateProviderConfig(env.DB, id, { rpm_limit: Math.floor(n) });
      else if (action === "daily" && Number.isFinite(n) && n >= 0) await updateProviderConfig(env.DB, id, { daily_request_limit: Math.floor(n) });
      else if (action === "retries" && Number.isFinite(n) && n >= 0 && n <= 6) await updateProviderConfig(env.DB, id, { max_retries: Math.floor(n) });
      else if (action === "timeout" && Number.isFinite(n) && n >= 5000) await updateProviderConfig(env.DB, id, { timeout_ms: Math.floor(n) });
      else if (action === "cost" && /^\d+(\.\d+)?\/\d+(\.\d+)?$/.test(value)) {
        const [i, o] = value.split("/").map(Number);
        await updateProviderConfig(env.DB, id, { cost_in_per_m: i, cost_out_per_m: o });
      } else return new Response("Bad request", { status: 400 });
      return redirect();
    }
    case "/admin/benchmark": {
      const id = field("id");
      if (!isProviderId(id)) return new Response("Bad provider", { status: 400 });
      try {
        await runBenchmark({ db: env.DB, registry: await loadRegistry(env) }, id, { targets: ["fa"] });
      } catch (e) {
        return new Response(`Benchmark failed: ${(e as Error).message}`, { status: 500 });
      }
      return redirect();
    }
    case "/admin/health": {
      const reg = await loadRegistry(env);
      const result: Record<string, unknown> = {};
      for (const [id, p] of reg.providers) {
        if (!p.validateConfiguration().ok) {
          result[id] = { ok: false, detail: "not configured" };
          continue;
        }
        const h = await p.healthCheck();
        await updateProviderConfig(env.DB, id, { health_status: h.ok ? "healthy" : "down", health_checked_at: new Date().toISOString(), consecutive_failures: h.ok ? 0 : 1 });
        result[id] = h;
      }
      return headerOk ? json(result) : redirect();
    }
    case "/admin/ban": {
      const uid = Number(field("user_id"));
      if (!Number.isInteger(uid)) return new Response("Bad user id", { status: 400 });
      await updateUser(env.DB, uid, { banned: field("action") === "unban" ? 0 : 1 });
      return redirect();
    }
    case "/admin/setup-webhook": {
      const base = field("url") || `${url.origin}/telegram/webhook`;
      if (!/^https:\/\//.test(base)) return json({ ok: false, error: "webhook url must be https" }, 400);
      const tg = new TelegramClient(env.TELEGRAM_BOT_TOKEN);
      try {
        await tg.setWebhook(base, env.TELEGRAM_WEBHOOK_SECRET);
        await tg.setMyCommands(BOT_COMMANDS.en);
        await tg.setMyCommands(BOT_COMMANDS.fa, "fa");
      } catch (e) {
        const msg = e instanceof Error ? e.message.replace(env.TELEGRAM_BOT_TOKEN, "***") : "failed";
        return headerOk ? json({ ok: false, error: msg }, 502) : html(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font:16px system-ui;margin:20px"><h2>❌ Webhook setup failed</h2><p>${escapeHtml(msg)}</p><p><a href="/admin">Back</a></p>`);
      }
      return headerOk
        ? json({ ok: true, webhook: base })
        : html(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font:16px system-ui;margin:20px"><h2>✅ Webhook registered</h2><p>${escapeHtml(base)}</p><p>Bot commands menu updated (fa + en).</p><p><a href="/admin/webhook-info">Check webhook status</a> · <a href="/admin">Back</a></p>`);
    }
  }
  return new Response("Not Found", { status: 404 });
}

const redirect = () => new Response(null, { status: 303, headers: { location: "/admin" } });
const html = (body: string) => new Response(body, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'" } });

async function renderDashboard(env: Env, csrf: string, cfgOrigin: string): Promise<string> {
  const [stats, reg, usage, bench, failed, active, errors] = await Promise.all([
    getStats(env.DB),
    loadRegistry(env),
    getUsageSummary(env.DB, 7),
    listBenchmarkSummary(env.DB),
    listJobsByStatus(env.DB, "FAILED", 15),
    listJobsByStatus(env.DB, "TRANSLATING", 15),
    recentErrors(env.DB, 20),
  ]);
  const cfg = getConfig(env);
  const form = (id: string, action: string, input: string, label: string) =>
    `<form method="post" action="/admin/provider" class="inline"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="id" value="${id}"><input type="hidden" name="action" value="${action}">${input}<button>${label}</button></form>`;
  const providerRows = [...reg.providers.values()]
    .map((p) => {
      const c = p.config;
      const ok = p.validateConfiguration();
      return `<tr><td><b>${c.provider_id}</b><br><small>${c.kind}</small></td>
<td>${c.enabled ? "🟢" : "⚫️"} ${ok.ok ? "key ok" : `<span class="bad">${escapeHtml(ok.problems.join(", "))}</span>`}<br><small>health: ${c.health_status}${c.disabled_until ? ` · paused until ${escapeHtml(c.disabled_until.slice(11, 16))}Z` : ""}</small></td>
<td>${form(c.provider_id, "priority", `<input name="value" size="3" value="${c.priority}">`, "prio")}</td>
<td>${form(c.provider_id, "model", `<input name="value" size="26" value="${escapeHtml(c.model)}">`, "set")}</td>
<td>${form(c.provider_id, "rpm", `<input name="value" size="3" value="${c.rpm_limit}">`, "rpm")}${form(c.provider_id, "daily", `<input name="value" size="5" value="${c.daily_request_limit}">`, "daily")}</td>
<td>${form(c.provider_id, "cost", `<input name="value" size="9" value="${c.cost_in_per_m}/${c.cost_out_per_m}">`, "$/1M")}<small>${c.is_free ? "free tier" : "paid"} · retries ${c.max_retries} · timeout ${c.timeout_ms}ms</small></td>
<td>${form(c.provider_id, c.enabled ? "disable" : "enable", "", c.enabled ? "disable" : "enable")}
<form method="post" action="/admin/benchmark" class="inline"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="id" value="${c.provider_id}"><button>benchmark</button></form></td></tr>`;
    })
    .join("");
  const usageRows = usage.map((u) => `<tr><td>${u.day}</td><td>${u.provider_id}</td><td>${u.requests}</td><td>${u.errors}</td><td>${u.rate_limited}</td><td>${u.input_tokens}</td><td>${u.output_tokens}</td><td>$${u.cost_usd.toFixed(3)}</td></tr>`).join("");
  const benchRows = bench.map((b) => `<tr><td>${b.provider_id}</td><td>${escapeHtml(b.model)}</td><td>${b.samples}</td><td>${b.semantic?.toFixed(0) ?? "—"}</td><td>${b.fluency?.toFixed(0) ?? "—"}</td><td>${b.terminology?.toFixed(0) ?? "—"}</td><td>${b.tone?.toFixed(0) ?? "—"}</td><td>${b.completeness?.toFixed(0) ?? "—"}</td><td><b>${b.overall?.toFixed(1) ?? "—"}</b></td></tr>`).join("");
  const jobRows = (rows: typeof failed) => rows.map((j) => `<tr><td>${j.job_id}</td><td>${j.status}</td><td>${escapeHtml(j.error_code ?? "")}</td><td>${j.completed_chunks}/${j.total_chunks}</td><td>${j.updated_at.slice(0, 16)}</td></tr>`).join("");
  const errRows = errors.map((e) => `<tr><td>${e.created_at.slice(0, 16)}</td><td>${escapeHtml(e.scope)}</td><td>${escapeHtml(e.code)}</td><td>${escapeHtml(e.job_id ?? "")}</td></tr>`).join("");

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Book Translator – Admin</title>
<style>body{font:14px system-ui,sans-serif;margin:20px;color:#1b1b1b;background:#fafafa}table{border-collapse:collapse;width:100%;margin:8px 0 24px;background:#fff}td,th{border:1px solid #ddd;padding:6px 8px;text-align:left;vertical-align:top}th{background:#f0f0f0}h1{margin-top:0}h2{margin:24px 0 4px}.cards{display:flex;gap:12px;flex-wrap:wrap}.card{background:#fff;border:1px solid #ddd;border-radius:8px;padding:10px 16px}.card b{font-size:22px;display:block}.inline{display:inline-flex;gap:4px;margin:2px 0}.bad{color:#b00020}small{color:#666}button{cursor:pointer}</style></head><body>
<h1>📚 Book Translator – Admin</h1>
<div class="cards"><div class="card"><b>${stats.users}</b>users</div><div class="card"><b>${stats.jobsTotal}</b>jobs</div><div class="card"><b>${stats.active}</b>active</div><div class="card"><b>${stats.completed}</b>completed</div><div class="card"><b>${stats.failed}</b>failed</div></div>
<h2>Providers</h2><table><tr><th>Provider</th><th>Status</th><th>Priority</th><th>Model</th><th>Limits</th><th>Cost / config</th><th>Actions</th></tr>${providerRows}</table>
<h2>Usage (7 days)</h2><table><tr><th>Day</th><th>Provider</th><th>Req</th><th>Err</th><th>429</th><th>In tok</th><th>Out tok</th><th>Cost</th></tr>${usageRows}</table>
<h2>Benchmark (60 days, estimates)</h2><table><tr><th>Provider</th><th>Model</th><th>n</th><th>Sem</th><th>Flu</th><th>Term</th><th>Tone</th><th>Compl</th><th>Overall</th></tr>${benchRows}</table>
<h2>Failed jobs</h2><table><tr><th>Job</th><th>Status</th><th>Code</th><th>Chunks</th><th>Updated</th></tr>${jobRows(failed)}</table>
<h2>Translating now</h2><table><tr><th>Job</th><th>Status</th><th>Code</th><th>Chunks</th><th>Updated</th></tr>${jobRows(active)}</table>
<h2>Recent errors</h2><table><tr><th>Time</th><th>Scope</th><th>Code</th><th>Job</th></tr>${errRows}</table>
<h2>Limits &amp; retention (from environment variables)</h2><table><tr><td>Retention</td><td>${cfg.retentionHours} h</td><td>Max pages</td><td>${cfg.maxPages}</td><td>Download limit</td><td>${(cfg.maxDownloadBytes / 1048576).toFixed(0)} MB</td></tr>
<tr><td>Jobs/user active</td><td>${cfg.maxActiveJobsPerUser}</td><td>Jobs/user/day</td><td>${cfg.dailyJobsPerUser}</td><td>Global active</td><td>${cfg.maxActiveJobsGlobal}</td></tr>
<tr><td>Budget ECONOMY</td><td>$${cfg.budgetEconomyUsd}</td><td>Budget QUALITY</td><td>$${cfg.budgetQualityUsd}</td><td>Chunk tokens</td><td>${cfg.maxChunkTokens}</td></tr></table>
<h2>Telegram webhook</h2>
<form method="post" action="/admin/setup-webhook" class="inline"><input type="hidden" name="csrf" value="${csrf}"><button>Register webhook + bot commands (${escapeHtml(cfgOrigin)}/telegram/webhook)</button></form>
<a href="/admin/webhook-info">Check webhook status</a>
<h2>Maintenance</h2>
<form method="post" action="/admin/health" class="inline"><input type="hidden" name="csrf" value="${csrf}"><button>Run health check on all providers</button></form>
<form method="post" action="/admin/ban" class="inline"><input type="hidden" name="csrf" value="${csrf}"><input name="user_id" placeholder="telegram user id"><select name="action"><option value="ban">ban</option><option value="unban">unban</option></select><button>apply</button></form>
</body></html>`;
}

// ============================================================================
// === module: worker ===
// ============================================================================
const RECOVERY_CRON = "*/5 * * * *";


export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);
    try {
      if (pathname !== "/" && pathname !== "/health") await ensureSchema(env.DB);
      if (pathname === "/telegram/webhook") return await handleWebhook(request, env, ctx);
      if (pathname === "/admin" || pathname.startsWith("/admin/")) return await handleAdmin(request, env);
      if (pathname === "/") return new Response("Book Translator Bot is running. Telegram webhook: /telegram/webhook · Admin: /admin · Health: /health", { headers: { "content-type": "text/plain; charset=utf-8" } });
      if (pathname === "/health") return Response.json({ ok: true, service: "book-translator-bot" });
      return new Response("Not Found", { status: 404 });
    } catch (e) {
      logger.error("unhandled fetch error", { path: pathname, err: e instanceof Error ? e.message : String(e) });
      return new Response("Internal Server Error", { status: 500 });
    }
  },

  /** Two cron triggers (see wrangler.jsonc): every 5 minutes = recovery, hourly (minute 17) = maintenance. */
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    await ensureSchema(env.DB);
    if (event.cron === RECOVERY_CRON) ctx.waitUntil(runRecovery(env));
    else ctx.waitUntil(runMaintenance(env));
  },
} satisfies ExportedHandler<Env>;
