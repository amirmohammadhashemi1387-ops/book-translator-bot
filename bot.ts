/**
 * bot.ts - Bot logic: job lifecycle, result delivery, admin commands, PDF intake, update handlers and the recoverable webhook.
 *
 * (Merged from several small modules so the project needs only a few files. Each section below is marked with
 *  "=== module: <name> ===" - this is the original module boundary.)
 */
import { getConfig, type Env, type JobRow, type JobStatus, PROVIDER_IDS, type ProviderId, type UserRow, adminIds, budgetFor, defaultCostModeFor, type AppConfig, languageName } from "./config";
import { deleteJobData, getJob, updateJob, updateUser, getStats, getUsageSummary, listBenchmarkSummary, recentErrors, updateProviderConfig, createJob, findActiveDuplicate, logError, countActiveJobs, countJobsSince, getAwaitingJob, getJobForUser, listActiveJobs, listHistory, upsertUser, claimUpdate, completeUpdate, failUpdate, listRetryableUpdates, reclaimUpdate, buryExpiredUpdates, type ClaimedUpdate } from "./database";
import { deletePrefix, keys, nowIso, logger, getBytes, getJson, AppError, escapeHtml, putBytes, errorCode, newJobId, cleanFilename } from "./utils";
import { TelegramClient, t, TelegramApiError, type TgMessage, renderDraft, type TgCallbackQuery, type TgUpdate, previousStep, historyKeyboard, languageSettingsKeyboard, mainMenu, settingsKeyboard, failedKeyboard, isUiLanguage, renderStatusText, updateStatusMessage } from "./telegram";
import { runBenchmark, ModelRouter } from "./translation";
import { loadRegistry } from "./providers";
import { analyzePdf, closePdf, openPdf, validateFilename, validatePdf, getOcrProvider } from "./pdf";
import { consume, isLanguageCode, parseCostMode, parseGenre, parseOutputMode, parseProfile, parseStyle, parseTermLines, sanitizeUserText, isJobId, verifyTelegramSecret } from "./security";

// ============================================================================
// === module: jobs-lifecycle ===
// ============================================================================
const iso = (ms: number) => new Date(ms).toISOString();

/** Moves a job to a terminal state and starts its retention clock (files are purged by the hourly cron). */
export async function markTerminal(env: Env, jobId: string, status: Extract<JobStatus, "COMPLETED" | "FAILED" | "CANCELLED">, patch: Record<string, unknown> = {}): Promise<void> {
  const cfg = getConfig(env);
  await updateJob(env.DB, jobId, { status, expires_at: iso(Date.now() + cfg.retentionHours * 3600_000), awaiting_input: null, blocked_reason: null, ...patch });
}

export async function terminateWorkflow(env: Env, job: JobRow): Promise<void> {
  if (!job.workflow_instance_id) return;
  try {
    await (await env.BOOK_WORKFLOW.get(job.workflow_instance_id)).terminate();
  } catch (e) {
    logger.debug("terminate workflow ignored", { job: job.job_id, err: String(e).slice(0, 100) });
  }
}

/** User cancel: stops the workflow (if any) and schedules file deletion. */
export async function cancelJob(env: Env, job: JobRow): Promise<void> {
  await markTerminal(env, job.job_id, "CANCELLED");
  await terminateWorkflow(env, job);
  if (!job.confirmed_at) await deletePrefix(env.BUCKET, keys.prefix(job.job_id)); // draft: nothing worth keeping
}

/** Hard delete requested by the user (or retention): removes R2 objects and derived rows, anonymises the job row. */
export async function deleteJob(env: Env, job: JobRow): Promise<void> {
  const fresh = (await getJob(env.DB, job.job_id)) ?? job;
  if (!["COMPLETED", "FAILED", "CANCELLED"].includes(fresh.status)) await terminateWorkflow(env, fresh);
  await deletePrefix(env.BUCKET, keys.prefix(job.job_id));
  await deleteJobData(env.DB, job.job_id);
  await updateJob(env.DB, job.job_id, {
    original_filename: "[deleted]",
    file_id: null,
    file_unique_id: null,
    input_r2_key: null,
    output_r2_key: null,
    specialist_terms: null,
    specialist_topic: null,
    style_notes: null,
    deleted_at: nowIso(),
    status: ["COMPLETED", "FAILED", "CANCELLED"].includes(fresh.status) ? fresh.status : "CANCELLED",
  });
}

/** Starts (or restarts after a failure) the Cloudflare Workflow for a job. Steps are idempotent, so reruns resume. */
export async function launchWorkflow(env: Env, job: JobRow, restart = false): Promise<string> {
  const id = restart ? `${job.job_id}-r${Date.now().toString(36)}` : job.job_id;
  await env.BOOK_WORKFLOW.create({ id, params: { jobId: job.job_id } });
  await updateJob(env.DB, job.job_id, { workflow_instance_id: id });
  return id;
}

export async function sendWorkflowEvent(env: Env, job: JobRow, type: string, payload: unknown): Promise<boolean> {
  if (!job.workflow_instance_id) return false;
  try {
    await (await env.BOOK_WORKFLOW.get(job.workflow_instance_id)).sendEvent({ type, payload });
    return true;
  } catch (e) {
    logger.warn("sendEvent failed", { job: job.job_id, err: String(e).slice(0, 100) });
    return false;
  }
}

// ============================================================================
// === module: workflows-delivery ===
// ============================================================================
export interface OutputManifest {
  files: { key: string; filename: string; part: number; parts: number; variant: string }[];
  summary: { score: number | null; low: number; model: string };
}

/**
 * Sends the generated PDF(s) to the user who owns the job (always `job.chat_id`). The first file carries the
 * completion summary (with the honest "estimate only" disclaimer); later files only a part caption.
 */
export async function deliverOutput(env: Env, job: JobRow, tg: TelegramClient, _opts: { resend?: boolean } = {}): Promise<void> {
  const cfg = getConfig(env);
  if (!job.output_r2_key) throw new AppError("DELIVERY_FAILED", "No output available");
  const manifest = await getJson<OutputManifest>(env.BUCKET, job.output_r2_key);
  if (!manifest) throw new AppError("DELIVERY_FAILED", "Output manifest missing");
  const lang = job.ui_lang;
  const summary = t(lang, "completed", {
    name: escapeHtml(job.original_filename),
    score: manifest.summary.score ?? "—",
    low: manifest.summary.low,
    model: escapeHtml(manifest.summary.model || "—"),
  });
  let first = true;
  for (const f of manifest.files) {
    const bytes = await getBytes(env.BUCKET, f.key);
    if (!bytes) throw new AppError("DELIVERY_FAILED", "Output file missing");
    if (bytes.length > cfg.maxUploadBytes) throw new AppError("OUTPUT_TOO_LARGE", "Output exceeds Telegram upload limit");
    const partCaption = f.parts > 1 ? t(lang, "part_caption", { i: f.part, n: f.parts }) : "";
    const caption = first ? (summary.length <= 1000 ? `${summary}${partCaption ? `\n${partCaption}` : ""}` : partCaption) : partCaption;
    await tg.sendDocument(job.chat_id, bytes, f.filename, caption || undefined);
    if (first && summary.length > 1000) await tg.sendMessage(job.chat_id, summary);
    first = false;
  }
}

// ============================================================================
// === module: admin-commands ===
// ============================================================================
const isProviderId = (s: string | undefined): s is ProviderId => !!s && (PROVIDER_IDS as readonly string[]).includes(s);

const HELP = `<b>Admin commands</b>
/admin stats
/admin providers
/admin enable|disable &lt;provider&gt;
/admin priority &lt;provider&gt; &lt;n&gt;  (lower = preferred)
/admin model &lt;provider&gt; &lt;model-id&gt;
/admin limit &lt;provider&gt; rpm|daily &lt;n&gt;
/admin health &lt;provider|all&gt;
/admin benchmark &lt;provider&gt;  (3 samples; full run: admin panel)
/admin bench-results
/admin errors
/admin ban|unban &lt;telegramUserId&gt;
/admin config`;

/** Admin-only Telegram commands. Callers must have verified the sender against ADMIN_TELEGRAM_IDS. */
export async function handleAdminCommand(argString: string, deps: { env: Env; tg: TelegramClient }, chatId: number): Promise<void> {
  const { env, tg } = deps;
  const [sub, a1, a2, a3] = argString.trim().split(/\s+/);
  const reply = (s: string) => tg.sendMessage(chatId, s);

  switch (sub) {
    case "stats": {
      const s = await getStats(env.DB);
      await reply(`<b>Stats</b>\nUsers: ${s.users}\nJobs: ${s.jobsTotal}\nActive: ${s.active}\nCompleted: ${s.completed}\nFailed: ${s.failed}`);
      return;
    }
    case "providers": {
      const reg = await loadRegistry(env);
      const usage = new Map((await getUsageSummary(env.DB, 1)).map((u) => [u.provider_id, u]));
      const lines = [...reg.providers.values()].map((p) => {
        const c = p.config;
        const v = p.validateConfiguration();
        const u = usage.get(c.provider_id);
        return `${c.enabled ? "🟢" : "⚫️"} <b>${c.provider_id}</b> (${c.kind}) prio ${c.priority}\n   model: <code>${escapeHtml(c.model)}</code>\n   key: ${v.ok ? "ok" : "missing"} · health: ${c.health_status} · today: ${u?.requests ?? 0} req / ${u?.errors ?? 0} err`;
      });
      await reply(lines.join("\n"));
      return;
    }
    case "enable":
    case "disable":
      if (!isProviderId(a1)) return void (await reply("Unknown provider"));
      await updateProviderConfig(env.DB, a1, { enabled: sub === "enable" ? 1 : 0, disabled_until: null, consecutive_failures: 0 });
      await reply(`${a1}: ${sub}d`);
      return;
    case "priority":
      if (!isProviderId(a1) || !Number.isFinite(Number(a2))) return void (await reply("Usage: /admin priority <provider> <n>"));
      await updateProviderConfig(env.DB, a1, { priority: Number(a2) });
      await reply("saved");
      return;
    case "model":
      if (!isProviderId(a1) || !a2 || a2.length > 120) return void (await reply("Usage: /admin model <provider> <model-id>"));
      await updateProviderConfig(env.DB, a1, { model: a2, health_status: "unknown", consecutive_failures: 0, disabled_until: null });
      await reply("saved (re-run /admin health to verify the model id)");
      return;
    case "limit":
      if (!isProviderId(a1) || !["rpm", "daily"].includes(a2 ?? "") || !Number.isFinite(Number(a3))) return void (await reply("Usage: /admin limit <provider> rpm|daily <n>"));
      await updateProviderConfig(env.DB, a1, a2 === "rpm" ? { rpm_limit: Number(a3) } : { daily_request_limit: Number(a3) });
      await reply("saved");
      return;
    case "health": {
      const reg = await loadRegistry(env);
      const targets = a1 === "all" ? [...reg.providers.keys()] : isProviderId(a1) ? [a1] : [];
      if (!targets.length) return void (await reply("Usage: /admin health <provider|all>"));
      const out: string[] = [];
      for (const id of targets) {
        const p = reg.providers.get(id)!;
        if (!p.validateConfiguration().ok) {
          out.push(`${id}: not configured`);
          continue;
        }
        const h = await p.healthCheck();
        await updateProviderConfig(env.DB, id, { health_status: h.ok ? "healthy" : "down", health_checked_at: new Date().toISOString(), consecutive_failures: h.ok ? 0 : 1 });
        out.push(`${id}: ${h.ok ? "✅" : "❌"} ${h.latencyMs}ms ${escapeHtml(h.detail ?? "")}`);
      }
      await reply(out.join("\n"));
      return;
    }
    case "benchmark": {
      if (!isProviderId(a1)) return void (await reply("Usage: /admin benchmark <provider>"));
      await reply(`Benchmark started for ${a1}…`);
      try {
        const s = await runBenchmark({ db: env.DB, registry: await loadRegistry(env) }, a1, { limitSamples: 3 });
        await reply(`Benchmark ${a1}: avg ${s.average ?? "n/a"} (judge: ${s.judge ?? "none"})\n${s.results.map((r) => `${r.sampleId}: ${r.overall ?? escapeHtml(r.error ?? "?")}`).join("\n")}`);
      } catch (e) {
        await reply(`Benchmark failed: ${escapeHtml((e as Error).message)}`);
      }
      return;
    }
    case "bench-results": {
      const rows = await listBenchmarkSummary(env.DB);
      await reply(rows.length ? rows.map((r) => `${r.provider_id} · ${escapeHtml(r.model)} · n=${r.samples} · overall ${r.overall?.toFixed(1) ?? "—"}`).join("\n") : "No benchmark results yet.");
      return;
    }
    case "errors": {
      const rows = await recentErrors(env.DB, 10);
      await reply(rows.length ? rows.map((r) => `${r.created_at.slice(5, 16)} [${r.scope}] ${r.code}${r.job_id ? ` job ${r.job_id}` : ""}`).join("\n") : "No errors logged.");
      return;
    }
    case "ban":
    case "unban": {
      const id = Number(a1);
      if (!Number.isInteger(id)) return void (await reply("Usage: /admin ban <telegramUserId>"));
      await updateUser(env.DB, id, { banned: sub === "ban" ? 1 : 0 });
      await reply("done");
      return;
    }
    case "config": {
      const c = getConfig(env);
      const { profiles: _p, ...flat } = c;
      void _p;
      await reply(`<pre>${escapeHtml(JSON.stringify(flat, null, 1))}</pre>`);
      return;
    }
    default:
      await reply(HELP);
  }
}

// ============================================================================
// === module: telegram-intake ===
// ============================================================================
const ERROR_KEYS: Record<string, string> = {
  NOT_A_PDF: "not_pdf",
  EMPTY_FILE: "pdf_corrupt",
  FILE_TOO_LARGE: "file_too_large",
  PDF_CORRUPT: "pdf_corrupt",
  PDF_ENCRYPTED: "pdf_encrypted",
  PDF_ACTIVE_CONTENT: "pdf_active",
  TOO_MANY_PAGES: "too_many_pages",
};

/**
 * PDF received: validate (extension, MIME, real signature, size, integrity), store privately in R2, create the job row,
 * analyse the first pages (page count, scanned?, source language) and open the selection wizard.
 */
export async function handleDocument(deps: HandlerDeps, msg: TgMessage, user: UserRow): Promise<void> {
  const { env, tg, cfg } = deps;
  const lang = user.ui_lang;
  const doc = msg.document!;
  const chatId = msg.chat.id;
  const maxMb = Math.floor(cfg.maxDownloadBytes / 1048576);

  try {
    validateFilename(doc.file_name, doc.mime_type);
  } catch {
    await tg.sendMessage(chatId, t(lang, "not_pdf"));
    return;
  }
  if (doc.file_size && doc.file_size > cfg.maxDownloadBytes) {
    await tg.sendMessage(chatId, t(lang, "file_too_large", { maxMb }));
    return;
  }
  const up = await consume(env.DB, `upload:${user.telegram_user_id}`, cfg.userUploadsPerHour, 3600);
  if (!up.allowed) {
    await tg.sendMessage(chatId, t(lang, "upload_limited"));
    return;
  }
  if (await findActiveDuplicate(env.DB, user.telegram_user_id, doc.file_unique_id)) {
    await tg.sendMessage(chatId, t(lang, "duplicate_job"));
    return;
  }

  const jobId = newJobId();
  const filename = cleanFilename(doc.file_name ?? "book.pdf");
  await createJob(env.DB, {
    jobId,
    userId: user.telegram_user_id,
    chatId,
    filename,
    fileId: doc.file_id,
    fileUniqueId: doc.file_unique_id,
    fileSize: doc.file_size ?? 0,
    uiLang: lang,
    outputMode: user.output_mode,
    allowMt: !!user.allow_mt,
  });
  const status = await tg.sendMessage(chatId, t(lang, "downloading"));
  await updateJob(env.DB, jobId, { status_message_id: status.message_id });

  const fail = async (key: string, params: Record<string, string | number> = {}, code = "INTAKE_FAILED") => {
    await markTerminal(env, jobId, "FAILED", { error_code: code, error_message: key });
    await tg.editMessage(chatId, status.message_id, t(lang, key, params));
  };

  try {
    const file = await tg.getFile(doc.file_id);
    if (!file.file_path) return fail("download_failed");
    const bytes = await tg.downloadFile(file.file_path, cfg.maxDownloadBytes);
    const { pageCount } = await validatePdf(bytes, cfg);
    const key = keys.input(jobId);
    await putBytes(env.BUCKET, key, bytes, "application/pdf", { owner: String(user.telegram_user_id) });

    const pdf = await openPdf(bytes);
    const analysis = await analyzePdf(pdf);
    await closePdf(pdf);

    await updateJob(env.DB, jobId, {
      status: "PENDING",
      draft_step: "target",
      page_count: pageCount,
      scanned: analysis.scanned ? 1 : 0,
      source_language_auto: analysis.detectedLanguage,
      source_language: analysis.detectedLanguage,
      input_r2_key: key,
      file_size: bytes.length,
    });
    const job = (await getJob(env.DB, jobId))!;
    const view = renderDraft(job, env);
    await tg.editMessage(chatId, status.message_id, view.text, view.keyboard);
  } catch (e) {
    const code = errorCode(e);
    logger.warn("intake failed", { job: jobId, code });
    if (e instanceof AppError && ERROR_KEYS[e.code]) {
      await fail(ERROR_KEYS[e.code]!, { maxMb, max: cfg.maxPages }, e.code);
    } else if (e instanceof TelegramApiError && e.fileTooBig) {
      await fail("file_too_large", { maxMb }, "FILE_TOO_LARGE");
    } else if (e instanceof TelegramApiError && e.status === 413) {
      await fail("file_too_large", { maxMb }, "FILE_TOO_LARGE");
    } else {
      await logError(env.DB, "intake", code, e instanceof Error ? e.message : "unknown", jobId);
      await fail("download_failed", {}, code);
    }
  }
}

// ============================================================================
// === module: telegram-handlers ===
// ============================================================================
export interface HandlerDeps {
  env: Env;
  tg: TelegramClient;
  cfg: AppConfig;
}

export interface ProcessOptions {
  /** Last allowed attempt: the user gets the generic error message if it fails again. */
  final?: boolean;
}

/**
 * Errors that a retry cannot fix (400 bad request, 403 bot blocked by the user): logged, but the update counts as handled.
 * 401 (wrong bot token), 404, 429 and 5xx are NOT permanent: they are retried so a configuration fix recovers them.
 */
function isPermanentTelegramError(e: unknown): boolean {
  return e instanceof TelegramApiError && (e.status === 400 || e.status === 403);
}

/**
 * Entry point for one Telegram update (already authenticated & claimed by the webhook layer).
 * Transient failures are RE-THROWN so the webhook layer marks the update FAILED and the cron retries it;
 * nothing is ever silently swallowed into a "processed" state.
 */
export async function processUpdate(update: TgUpdate, deps: HandlerDeps, opts: ProcessOptions = {}): Promise<void> {
  const from = update.message?.from ?? update.callback_query?.from;
  const chat = update.message?.chat ?? update.callback_query?.message?.chat;
  if (!from || from.is_bot || !chat) return;
  if (chat.type !== "private") return; // the bot only works in private chats

  const { env, tg, cfg } = deps;
  const user = await upsertUser(env.DB, from.id, from.username ?? null, from.language_code === "fa" ? "fa" : "en");
  const lang = user.ui_lang;
  if (user.banned) {
    await tg.sendMessage(chat.id, t(lang, "banned"));
    return;
  }
  const rl = await consume(env.DB, `msg:${from.id}`, cfg.userMessagesPerMinute, 60);
  if (!rl.allowed) {
    if (rl.count === cfg.userMessagesPerMinute + 1) await tg.sendMessage(chat.id, t(lang, "rate_limited", { sec: rl.retryAfterSec }));
    if (update.callback_query) await tg.answerCallback(update.callback_query.id);
    return;
  }

  try {
    if (update.callback_query) await handleCallback(deps, update.callback_query, user);
    else if (update.message?.document) await handleDocument(deps, update.message, user);
    else if (update.message?.text) await handleText(deps, update.message, user);
  } catch (e) {
    logger.error("update handler failed", { err: e instanceof Error ? e.message : String(e), name: e instanceof Error ? e.name : "", final: !!opts.final });
    const permanent = isPermanentTelegramError(e);
    if (permanent || opts.final) {
      try {
        await tg.sendMessage(chat.id, t(lang, "generic_error"));
      } catch {
        /* ignore */
      }
    }
    if (permanent) return; // retrying cannot help; the update counts as handled
    throw e;
  }
}

/* ------------------------------ text/commands ------------------------------ */

async function handleText(deps: HandlerDeps, msg: TgMessage, user: UserRow): Promise<void> {
  const { env, tg, cfg } = deps;
  const lang = user.ui_lang;
  const chatId = msg.chat.id;
  const text = (msg.text ?? "").trim();
  const maxMb = Math.floor(cfg.maxDownloadBytes / 1048576);

  if (text.startsWith("/")) {
    const [rawCmd, ...rest] = text.split(/\s+/);
    const cmd = rawCmd!.split("@")[0]!.toLowerCase();
    const arg = text.slice(rawCmd!.length).trim();
    switch (cmd) {
      case "/start":
        await tg.sendMessage(chatId, `${t(lang, "welcome", { maxMb })}\n\n${t(lang, "menu_title")}`, mainMenu(lang));
        return;
      case "/help":
        await tg.sendMessage(chatId, t(lang, "help", { hours: cfg.retentionHours }), mainMenu(lang));
        return;
      case "/status":
        return showStatus(deps, chatId, user);
      case "/cancel":
        return cancelActive(deps, chatId, user);
      case "/language":
        await tg.sendMessage(chatId, t(lang, "lang_prompt"), languageSettingsKeyboard(lang));
        return;
      case "/settings":
        return showSettings(deps, chatId, user);
      case "/history":
        return showHistory(deps, chatId, user);
      case "/topic":
        await updateUser(env.DB, user.telegram_user_id, { specialist_topic: sanitizeUserText(arg, 300) || null });
        await tg.sendMessage(chatId, t(lang, "topic_saved"));
        return;
      case "/terms": {
        const body = sanitizeUserText(arg, 3000);
        await updateUser(env.DB, user.telegram_user_id, { specialist_terms: body || null });
        await tg.sendMessage(chatId, t(lang, "terms_saved", { n: parseTermLines(body).length }));
        return;
      }
      case "/admin":
        if (adminIds(env).has(user.telegram_user_id)) return handleAdminCommand(rest.join(" "), { env, tg }, chatId);
        await tg.sendMessage(chatId, t(lang, "unknown_command"));
        return;
      default:
        await tg.sendMessage(chatId, t(lang, "unknown_command"));
        return;
    }
  }

  // Free text: only meaningful while the wizard waits for the specialist topic/glossary.
  const awaiting = await getAwaitingJob(env.DB, user.telegram_user_id);
  if (awaiting?.awaiting_input === "specialist") {
    const body = sanitizeUserText(text, 3000);
    const [topic = "", ...termLines] = body.split("\n");
    await updateJob(env.DB, awaiting.job_id, {
      specialist_topic: topic.slice(0, 300),
      specialist_terms: termLines.join("\n") || user.specialist_terms,
      awaiting_input: null,
      draft_step: "genre",
    });
    await refreshDraft(deps, awaiting.job_id);
    return;
  }
  await tg.sendMessage(chatId, t(lang, "send_pdf", { maxMb }), mainMenu(lang));
}

async function showStatus(deps: HandlerDeps, chatId: number, user: UserRow): Promise<void> {
  const jobs = await listActiveJobs(deps.env.DB, user.telegram_user_id);
  if (!jobs.length) {
    await deps.tg.sendMessage(chatId, t(user.ui_lang, "none_active"), mainMenu(user.ui_lang));
    return;
  }
  for (const j of jobs.slice(0, 3)) await updateStatusMessage(deps.env, j, { force: true, text: renderStatusText(j, user.ui_lang) }, deps.tg);
}

async function cancelActive(deps: HandlerDeps, chatId: number, user: UserRow): Promise<void> {
  const active = await listActiveJobs(deps.env.DB, user.telegram_user_id);
  const draft = await getAwaitingJob(deps.env.DB, user.telegram_user_id);
  const targets = [...active, ...(draft && !active.some((j) => j.job_id === draft.job_id) ? [draft] : [])];
  if (!targets.length) {
    await deps.tg.sendMessage(chatId, t(user.ui_lang, "cancel_none"));
    return;
  }
  for (const j of targets) {
    await cancelJob(deps.env, j);
    await updateStatusMessage(deps.env, (await getJob(deps.env.DB, j.job_id)) ?? j, { force: true, text: t(user.ui_lang, "cancelled") }, deps.tg);
  }
}

async function showSettings(deps: HandlerDeps, chatId: number, user: UserRow, editMessageId?: number): Promise<void> {
  const lang = user.ui_lang;
  const text = t(lang, "settings_title", {
    target: languageName(user.default_target, lang),
    style: t(lang, `style_${user.default_style}`),
    quality: t(lang, `quality_${user.default_quality}`),
    cost: user.default_cost_mode ? t(lang, `cost_${user.default_cost_mode}`) : t(lang, "auto"),
    output: t(lang, `output_${user.output_mode}`),
    mt: user.allow_mt ? t(lang, "on") : t(lang, "off"),
  });
  const kb = settingsKeyboard(user, lang);
  if (editMessageId) await deps.tg.editMessage(chatId, editMessageId, text, kb);
  else await deps.tg.sendMessage(chatId, text, kb);
}

async function showHistory(deps: HandlerDeps, chatId: number, user: UserRow): Promise<void> {
  const jobs = await listHistory(deps.env.DB, user.telegram_user_id, 8);
  const lang = user.ui_lang;
  if (!jobs.length) {
    await deps.tg.sendMessage(chatId, t(lang, "history_empty"), mainMenu(lang));
    return;
  }
  const lines = jobs.map((j) => `• ${escapeHtml(j.original_filename.slice(0, 40))} → ${languageName(j.target_language, lang)} · ${j.status} · ${j.created_at.slice(0, 10)}`);
  await deps.tg.sendMessage(chatId, `${t(lang, "history_title")}\n\n${lines.join("\n")}`, historyKeyboard(jobs, lang));
}

/* -------------------------------- callbacks -------------------------------- */

async function handleCallback(deps: HandlerDeps, cq: TgCallbackQuery, user: UserRow): Promise<void> {
  const { env, tg, cfg } = deps;
  const lang = user.ui_lang;
  const chatId = cq.message!.chat.id;
  const messageId = cq.message!.message_id;
  const parts = (cq.data ?? "").split(":");
  const kind = parts[0];
  await tg.answerCallback(cq.id);

  if (kind === "m") {
    switch (parts[1]) {
      case "new":
        await tg.sendMessage(chatId, t(lang, "send_pdf", { maxMb: Math.floor(cfg.maxDownloadBytes / 1048576) }));
        break;
      case "lang":
        await tg.sendMessage(chatId, t(lang, "lang_prompt"), languageSettingsKeyboard(lang));
        break;
      case "settings":
        await showSettings(deps, chatId, user);
        break;
      case "hist":
        await showHistory(deps, chatId, user);
        break;
      case "status":
        await showStatus(deps, chatId, user);
        break;
      case "help":
        await tg.sendMessage(chatId, t(lang, "help", { hours: cfg.retentionHours }), mainMenu(lang));
        break;
    }
    return;
  }

  if (kind === "u" && parts[1] && isUiLanguage(parts[1])) {
    await updateUser(env.DB, user.telegram_user_id, { ui_lang: parts[1] });
    await tg.sendMessage(chatId, t(parts[1], "saved"), mainMenu(parts[1]));
    return;
  }
  if (kind === "dt" && parts[1] && isLanguageCode(parts[1])) {
    await updateUser(env.DB, user.telegram_user_id, { default_target: parts[1] });
    await tg.sendMessage(chatId, t(lang, "saved"));
    return;
  }
  if (kind === "s") {
    const [, field, value] = parts;
    const patch: Record<string, unknown> = {};
    if (field === "style" && parseStyle(value)) patch.default_style = value;
    else if (field === "genre" && parseGenre(value)) patch.default_genre = value;
    else if (field === "qlt" && parseProfile(value)) patch.default_quality = value;
    else if (field === "cost") patch.default_cost_mode = value === "auto" ? null : parseCostMode(value);
    else if (field === "out" && parseOutputMode(value)) patch.output_mode = value;
    else if (field === "mt") patch.allow_mt = value === "1" ? 1 : 0;
    if (Object.keys(patch).length) {
      await updateUser(env.DB, user.telegram_user_id, patch);
      const fresh = (await upsertUser(env.DB, user.telegram_user_id, user.username, lang))!;
      await showSettings(deps, chatId, fresh, messageId);
    }
    return;
  }
  if (kind === "j" && parts[1] && isJobId(parts[1]) && parts[2]) {
    const job = await getJobForUser(env.DB, parts[1], user.telegram_user_id); // ownership enforced here
    if (!job) {
      await tg.sendMessage(chatId, t(lang, "not_found"));
      return;
    }
    await handleJobAction(deps, job, user, parts[2], parts[3], messageId);
  }
}

/** Re-renders the wizard message of a job after its state changed. */
async function refreshDraft(deps: HandlerDeps, jobId: string): Promise<void> {
  const job = await getJob(deps.env.DB, jobId);
  if (!job) return;
  const view = renderDraft(job, deps.env);
  if (job.status_message_id) await deps.tg.editMessage(job.chat_id, job.status_message_id, view.text, view.keyboard);
  else {
    const m = await deps.tg.sendMessage(job.chat_id, view.text, view.keyboard);
    await updateJob(deps.env.DB, jobId, { status_message_id: m.message_id });
  }
}

const isDraft = (job: JobRow) => job.confirmed_at === null && job.status === "PENDING";

async function handleJobAction(deps: HandlerDeps, job: JobRow, user: UserRow, action: string, value: string | undefined, messageId: number): Promise<void> {
  const { env, tg, cfg } = deps;
  const lang = user.ui_lang;
  const id = job.job_id;

  switch (action) {
    case "tgt":
      if (isDraft(job) && value && isLanguageCode(value)) {
        await updateJob(env.DB, id, { target_language: value, draft_step: "style" });
        await refreshDraft(deps, id);
      }
      return;
    case "src":
      if (isDraft(job)) {
        await updateJob(env.DB, id, { draft_step: "source" });
        await refreshDraft(deps, id);
      }
      return;
    case "ssrc":
      if (isDraft(job) && value) {
        const next = job.quality_mode ? "consent" : "target";
        await updateJob(env.DB, id, { source_language: value === "auto" ? null : isLanguageCode(value) ? value : job.source_language, draft_step: next });
        await refreshDraft(deps, id);
      }
      return;
    case "sty": {
      const style = parseStyle(value);
      if (isDraft(job) && style) {
        await updateJob(env.DB, id, {
          translation_style: style,
          draft_step: style === "specialist" ? "specialist" : "genre",
          awaiting_input: style === "specialist" ? "specialist" : null,
          specialist_topic: style === "specialist" ? job.specialist_topic ?? user.specialist_topic : null,
          specialist_terms: style === "specialist" ? job.specialist_terms ?? user.specialist_terms : null,
        });
        await refreshDraft(deps, id);
      }
      return;
    }
    case "gen": {
      const genre = parseGenre(value);
      if (isDraft(job) && genre) {
        await updateJob(env.DB, id, { genre, draft_step: "quality" });
        await refreshDraft(deps, id);
      }
      return;
    }
    case "qlt": {
      const q = parseProfile(value);
      if (isDraft(job) && q) {
        await updateJob(env.DB, id, { quality_mode: q, cost_mode: user.default_cost_mode ?? defaultCostModeFor(q), draft_step: "consent" });
        await refreshDraft(deps, id);
      }
      return;
    }
    case "back":
      if (isDraft(job)) {
        const prev = previousStep(job);
        await updateJob(env.DB, id, { draft_step: prev, awaiting_input: null });
        await refreshDraft(deps, id);
      }
      return;
    case "ok":
      if (isDraft(job)) await startJob(deps, job, user);
      return;
    case "can":
      await cancelJob(env, job);
      await updateStatusMessage(env, (await getJob(env.DB, id)) ?? job, { force: true, text: t(lang, "cancelled") }, tg);
      return;
    case "del":
      await deleteJob(env, job);
      await tg.editMessage(job.chat_id, messageId, t(lang, "deleted"));
      return;
    case "rt":
      if (job.status === "FAILED" && !job.deleted_at && job.input_r2_key) {
        await updateJob(env.DB, id, { status: "EXTRACTING", error_code: null, error_message: null, expires_at: null, blocked_reason: null });
        await launchWorkflow(env, job, true);
        await updateStatusMessage(env, (await getJob(env.DB, id))!, { force: true }, tg);
      }
      return;
    case "dl":
      if (job.status === "COMPLETED" && job.output_r2_key && !job.deleted_at) {
        const fresh = await getJob(env.DB, id);
        if (fresh) await deliverOutput(env, fresh, tg, { resend: true });
      } else await tg.sendMessage(job.chat_id, t(lang, "expired"));
      return;
    case "info":
      await updateStatusMessage(env, job, { force: true, text: renderStatusText(job, lang), keyboard: failedKeyboard(id, lang, job.status === "FAILED") }, tg).catch(() => undefined);
      return;
    case "dec":
      if (value && ["retry", "mt", "cancel"].includes(value) && job.blocked_reason) {
        if (value === "mt") await updateJob(env.DB, id, { allow_mt: 1 });
        if (value === "cancel") await cancelJob(env, job);
        else await sendWorkflowEvent(env, job, "decision", { choice: value });
        await updateJob(env.DB, id, { blocked_reason: null });
        if (value === "cancel") await updateStatusMessage(env, (await getJob(env.DB, id)) ?? job, { force: true, text: t(lang, "cancelled") }, tg);
        else await updateStatusMessage(env, (await getJob(env.DB, id))!, { force: true }, tg);
      }
      return;
  }
}

/* -------------------------------- starting a job -------------------------------- */

async function startJob(deps: HandlerDeps, job: JobRow, user: UserRow): Promise<void> {
  const { env, tg, cfg } = deps;
  const lang = user.ui_lang;
  const chatId = job.chat_id;
  const reply = (key: string, params: Record<string, string | number> = {}) => tg.sendMessage(chatId, t(lang, key, params));

  if (!job.target_language || !job.translation_style || !job.quality_mode || !job.genre) {
    await updateJob(env.DB, job.job_id, { draft_step: "target" });
    return refreshDraft(deps, job.job_id);
  }
  if (job.scanned && !getOcrProvider(env, cfg)) {
    await updateJob(env.DB, job.job_id, { error_code: "OCR_REQUIRED" });
    await reply("ocr_required");
    return;
  }
  if ((await countActiveJobs(env.DB, user.telegram_user_id)) >= cfg.maxActiveJobsPerUser) {
    await reply("active_limit", { n: cfg.maxActiveJobsPerUser });
    return;
  }
  if ((await countActiveJobs(env.DB)) >= cfg.maxActiveJobsGlobal) {
    await reply("global_busy");
    return;
  }
  const since = new Date(Date.now() - 86400_000).toISOString();
  if ((await countJobsSince(env.DB, user.telegram_user_id, since)) >= cfg.dailyJobsPerUser) {
    await reply("daily_limit", { n: cfg.dailyJobsPerUser });
    return;
  }

  const costMode = job.cost_mode ?? defaultCostModeFor(job.quality_mode);
  // Make sure at least one provider can serve this configuration BEFORE starting (no silent downgrade later).
  const router = new ModelRouter({ db: env.DB, registry: await loadRegistry(env) });
  const probe = await router.rank({
    job: { source_language: job.source_language, target_language: job.target_language, translation_style: job.translation_style, cost_mode: costMode, allow_mt: !!job.allow_mt },
    role: "translate",
    estimatedInputTokens: 1500,
  });
  if (!probe.ranked.length) {
    await reply("no_providers");
    return;
  }

  await updateJob(env.DB, job.job_id, {
    consent_at: nowIso(),
    confirmed_at: nowIso(),
    cost_mode: costMode,
    budget_usd: budgetFor(cfg, costMode),
    status: "EXTRACTING",
    allow_mt: job.allow_mt || user.allow_mt ? 1 : 0,
    ui_lang: lang,
    specialist_topic: job.translation_style === "specialist" ? job.specialist_topic : null,
  });
  const fresh = (await getJob(env.DB, job.job_id))!;
  try {
    await launchWorkflow(env, fresh);
  } catch (e) {
    logger.error("workflow launch failed", { job: job.job_id, err: String(e).slice(0, 150) });
    await updateJob(env.DB, job.job_id, { status: "FAILED", error_code: "WORKFLOW_START_FAILED", confirmed_at: null });
    await reply("generic_error");
    return;
  }
  await updateStatusMessage(env, (await getJob(env.DB, job.job_id))!, { force: true }, tg);
}

export { TelegramApiError };

// ============================================================================
// === module: telegram-webhook ===
// ============================================================================
const MAX_BODY_BYTES = 1_000_000;

/**
 * Telegram webhook endpoint.
 *  1. Authenticates via the secret token header (constant-time compare).
 *  2. Rejects oversized / malformed bodies.
 *  3. CLAIMS the update in D1 (status PROCESSING + payload). Replays of DONE / in-progress updates are dropped.
 *     If D1 is unavailable we answer 503 so Telegram redelivers the update (nothing is lost).
 *  4. Acknowledges immediately and processes in the background so Telegram never retries slow work.
 *  5. Only after the handler succeeds the update becomes DONE. On failure it becomes FAILED and the cron
 *     (`retryPendingUpdates`, every 5 minutes) retries it; a crash leaves it PROCESSING until the lease expires.
 */
export async function handleWebhook(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
  if (!(await verifyTelegramSecret(request, env.TELEGRAM_WEBHOOK_SECRET))) return new Response("Forbidden", { status: 403 });
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return new Response("Payload Too Large", { status: 413 });

  let update: TgUpdate;
  try {
    update = (await request.json()) as TgUpdate;
  } catch {
    return new Response("Bad Request", { status: 400 });
  }
  if (!update || typeof update.update_id !== "number") return new Response("Bad Request", { status: 400 });

  let claim: ClaimedUpdate | null;
  try {
    claim = await claimUpdate(env.DB, update.update_id, JSON.stringify(update));
  } catch (e) {
    logger.error("update claim failed", { updateId: update.update_id, err: e instanceof Error ? e.message : String(e) });
    return new Response("Service Unavailable", { status: 503, headers: { "retry-after": "5" } });
  }
  if (!claim) return new Response("duplicate");

  ctx.waitUntil(runClaimedUpdate(env, update, claim));
  return new Response("ok");
}

/** Runs one claimed update and records the outcome (DONE / FAILED / DEAD). Never throws. */
export async function runClaimedUpdate(env: Env, update: TgUpdate, claim: ClaimedUpdate): Promise<boolean> {
  const deps = { env, tg: new TelegramClient(env.TELEGRAM_BOT_TOKEN), cfg: getConfig(env) };
  logger.info("telegram processing started", {
    updateId: update.update_id,
    attempt: claim.attempts,
    updateKind: update.message ? "message" : update.callback_query ? "callback" : "unknown",
    chatType: update.message?.chat?.type ?? update.callback_query?.message?.chat?.type,
  });

  try {
    await processUpdate(update, deps, { final: claim.final });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    logger.error("processUpdate failed", { updateId: update.update_id, attempt: claim.attempts, dead: claim.final, err: msg });
    try {
      await failUpdate(env.DB, update.update_id, msg, claim.final);
      await logError(env.DB, "update", claim.final ? "UPDATE_DEAD" : "UPDATE_FAILED", msg);
    } catch (e2) {
      // Could not even record the failure: the lease will expire and the cron re-claims it.
      logger.error("failUpdate failed", { updateId: update.update_id, err: e2 instanceof Error ? e2.message : String(e2) });
    }
    return false;
  }

  try {
    await completeUpdate(env.DB, update.update_id);
  } catch (e) {
    logger.error("completeUpdate failed", { updateId: update.update_id, err: e instanceof Error ? e.message : String(e) });
    return false;
  }
  logger.info("telegram processing finished", { updateId: update.update_id });
  return true;
}

/**
 * Cron (every 5 minutes): retries FAILED updates and updates whose invocation died (expired lease).
 * Returns how many updates were attempted.
 */
export async function retryPendingUpdates(env: Env): Promise<number> {
  await buryExpiredUpdates(env.DB);
  const pending = await listRetryableUpdates(env.DB, 20);
  let attempted = 0;
  for (const row of pending) {
    let update: TgUpdate;
    try {
      update = JSON.parse(row.payload) as TgUpdate;
    } catch {
      continue;
    }
    const claim = await reclaimUpdate(env.DB, row.update_id);
    if (!claim) continue; // someone else took it
    attempted++;
    await runClaimedUpdate(env, update, claim);
  }
  if (attempted) logger.info("update retry run", { attempted });
  return attempted;
}
