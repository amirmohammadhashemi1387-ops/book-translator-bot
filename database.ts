/**
 * database.ts - Cloudflare D1: query helpers, column whitelists, jobs/users/chunks repository and system repository (providers, usage, update tracking).
 *
 * (Merged from several small modules so the project needs only a few files. Each section below is marked with
 *  "=== module: <name> ===" - this is the original module boundary.)
 */
import migration0001 from "./0001_initial.sql";
import migration0002 from "./0002_update_recovery.sql";
import { type ChunkRow, type JobRow, type JobStatus, type UserRow, TERMINAL_STATUSES, type ProviderConfigRow } from "./config";
import { nowIso } from "./utils";

// ============================================================================
// === module: database-d1 ===
// ============================================================================
/** Thin helpers over D1 so repositories stay small and typed. */
export type SqlValue = string | number | null;

export async function first<T>(db: D1Database, sql: string, ...params: SqlValue[]): Promise<T | null> {
  return (await db.prepare(sql).bind(...params).first<T>()) ?? null;
}

export async function all<T>(db: D1Database, sql: string, ...params: SqlValue[]): Promise<T[]> {
  const res = await db.prepare(sql).bind(...params).all<T>();
  return res.results ?? [];
}

export async function run(db: D1Database, sql: string, ...params: SqlValue[]): Promise<number> {
  const res = await db.prepare(sql).bind(...params).run();
  return res.meta?.changes ?? 0;
}

/** Builds `UPDATE table SET a=?, b=? WHERE ...` from a patch; columns must be whitelisted. */
export function buildUpdate(
  table: string,
  patch: Record<string, unknown>,
  allowed: readonly string[],
  where: string,
): { sql: string; params: SqlValue[] } | null {
  const keys = Object.keys(patch).filter((k) => patch[k] !== undefined);
  for (const k of keys) if (!allowed.includes(k)) throw new Error(`Column not updatable: ${table}.${k}`);
  if (!keys.length) return null;
  const params = keys.map((k) => {
    const v = patch[k];
    return typeof v === "boolean" ? (v ? 1 : 0) : ((v ?? null) as SqlValue);
  });
  return { sql: `UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE ${where}`, params };
}

export const today = (): string => new Date().toISOString().slice(0, 10);

/** Splits a migration file into single statements (comment lines removed; the files contain no ';' inside strings). */
export function splitSql(script: string): string[] {
  return script
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map((st) => st.trim())
    .filter(Boolean);
}

let schemaReady: Promise<void> | null = null;

/**
 * Self-healing schema: on the first request of each Worker instance, checks that the tables exist and, if not,
 * applies the bundled migration files (0001_initial.sql, 0002_update_recovery.sql). Both are idempotent
 * (IF NOT EXISTS / INSERT OR IGNORE), so this is safe next to `wrangler d1 migrations apply` or manual console runs.
 * A user therefore never has to run migrations by hand.
 */
export function ensureSchema(db: D1Database): Promise<void> {
  schemaReady ??= (async () => {
    const found = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('jobs', 'telegram_updates')").all<{ name: string }>();
    if ((found.results ?? []).length >= 2) return;
    for (const script of [migration0001, migration0002]) {
      await db.batch(splitSql(script).map((st) => db.prepare(st)));
    }
  })().catch((e) => {
    schemaReady = null; // retry on the next request
    throw e;
  });
  return schemaReady;
}

// ============================================================================
// === module: database-schema ===
// ============================================================================
/** Column whitelists used by repositories (prevents SQL injection through dynamic column names). */
export const JOB_COLUMNS = [
  "original_filename", "file_id", "file_unique_id", "file_size", "source_language", "source_language_auto",
  "target_language", "translation_style", "genre", "quality_mode", "cost_mode", "output_mode", "allow_mt",
  "specialist_topic", "specialist_terms", "provider_used", "model_used", "page_count", "scanned",
  "completed_chunks", "total_chunks", "reviewed_chunks", "status", "draft_step", "awaiting_input", "ui_lang",
  "updated_at", "error_code", "error_message", "input_r2_key", "output_r2_key", "consent_at", "confirmed_at",
  "status_message_id", "last_notify_at", "budget_usd", "estimated_cost_usd", "input_tokens", "output_tokens",
  "avg_quality", "low_quality_chunks", "output_parts", "workflow_instance_id", "style_notes", "budget_warned",
  "blocked_reason", "expires_at", "deleted_at",
] as const;

export const USER_COLUMNS = [
  "username", "ui_lang", "default_target", "default_style", "default_genre", "default_quality",
  "default_cost_mode", "output_mode", "allow_mt", "specialist_topic", "specialist_terms", "banned", "last_seen_at",
] as const;

export const CHUNK_COLUMNS = [
  "status", "provider", "model", "quality_score", "qa_issues", "revisions", "attempts", "updated_at", "token_estimate",
] as const;

export const PROVIDER_COLUMNS = [
  "enabled", "priority", "model", "rpm_limit", "max_output_tokens", "context_window", "timeout_ms", "max_retries",
  "cost_in_per_m", "cost_out_per_m", "daily_request_limit", "daily_token_limit", "is_free", "temperature",
  "health_status", "health_checked_at", "consecutive_failures", "disabled_until", "updated_at",
] as const;

// ============================================================================
// === module: repo-jobs ===
// ============================================================================
const TERMINAL_SQL = TERMINAL_STATUSES.map((s) => `'${s}'`).join(",");

/* ------------------------------ users ------------------------------ */

export async function upsertUser(db: D1Database, id: number, username: string | null, uiLangHint: string): Promise<UserRow> {
  const now = nowIso();
  await run(
    db,
    `INSERT INTO users (telegram_user_id, username, ui_lang, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(telegram_user_id) DO UPDATE SET username = excluded.username, last_seen_at = excluded.last_seen_at`,
    id, username, uiLangHint === "fa" ? "fa" : "en", now, now,
  );
  return (await first<UserRow>(db, "SELECT * FROM users WHERE telegram_user_id = ?", id))!;
}

export async function getUser(db: D1Database, id: number): Promise<UserRow | null> {
  return first<UserRow>(db, "SELECT * FROM users WHERE telegram_user_id = ?", id);
}

export async function updateUser(db: D1Database, id: number, patch: Partial<Record<(typeof USER_COLUMNS)[number], unknown>>): Promise<void> {
  const q = buildUpdate("users", patch, USER_COLUMNS, "telegram_user_id = ?");
  if (q) await run(db, q.sql, ...q.params, id);
}

/* ------------------------------- jobs ------------------------------ */

export interface NewJob {
  jobId: string;
  userId: number;
  chatId: number;
  filename: string;
  fileId: string;
  fileUniqueId: string;
  fileSize: number;
  uiLang: string;
  outputMode: string;
  allowMt: boolean;
}

export async function createJob(db: D1Database, j: NewJob): Promise<void> {
  const now = nowIso();
  await run(
    db,
    `INSERT INTO jobs (job_id, telegram_user_id, chat_id, original_filename, file_id, file_unique_id, file_size,
       status, ui_lang, output_mode, allow_mt, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'DOWNLOADING', ?, ?, ?, ?, ?)`,
    j.jobId, j.userId, j.chatId, j.filename, j.fileId, j.fileUniqueId, j.fileSize, j.uiLang, j.outputMode, j.allowMt ? 1 : 0, now, now,
  );
}

export async function getJob(db: D1Database, jobId: string): Promise<JobRow | null> {
  return first<JobRow>(db, "SELECT * FROM jobs WHERE job_id = ?", jobId);
}

/** Tenant isolation: a job is only ever returned to its owner. */
export async function getJobForUser(db: D1Database, jobId: string, userId: number): Promise<JobRow | null> {
  return first<JobRow>(db, "SELECT * FROM jobs WHERE job_id = ? AND telegram_user_id = ? AND deleted_at IS NULL", jobId, userId);
}

export async function updateJob(db: D1Database, jobId: string, patch: Partial<Record<(typeof JOB_COLUMNS)[number], unknown>>): Promise<void> {
  const q = buildUpdate("jobs", { ...patch, updated_at: nowIso() }, JOB_COLUMNS, "job_id = ?");
  if (q) await run(db, q.sql, ...q.params, jobId);
}

export async function setStatus(db: D1Database, jobId: string, status: JobStatus, extra: Partial<Record<(typeof JOB_COLUMNS)[number], unknown>> = {}): Promise<void> {
  await updateJob(db, jobId, { status, ...extra });
}

export async function addUsage(db: D1Database, jobId: string, inTok: number, outTok: number, costUsd: number): Promise<void> {
  await run(
    db,
    `UPDATE jobs SET input_tokens = input_tokens + ?, output_tokens = output_tokens + ?,
       estimated_cost_usd = estimated_cost_usd + ?, updated_at = ? WHERE job_id = ?`,
    inTok, outTok, costUsd, nowIso(), jobId,
  );
}

export async function listActiveJobs(db: D1Database, userId: number): Promise<JobRow[]> {
  return all<JobRow>(
    db,
    `SELECT * FROM jobs WHERE telegram_user_id = ? AND confirmed_at IS NOT NULL AND deleted_at IS NULL
     AND status NOT IN (${TERMINAL_SQL}) ORDER BY created_at DESC`,
    userId,
  );
}

export async function countActiveJobs(db: D1Database, userId?: number): Promise<number> {
  const row = userId
    ? await first<{ n: number }>(db, `SELECT COUNT(*) n FROM jobs WHERE telegram_user_id = ? AND confirmed_at IS NOT NULL AND status NOT IN (${TERMINAL_SQL})`, userId)
    : await first<{ n: number }>(db, `SELECT COUNT(*) n FROM jobs WHERE confirmed_at IS NOT NULL AND status NOT IN (${TERMINAL_SQL})`);
  return row?.n ?? 0;
}

export async function countJobsSince(db: D1Database, userId: number, sinceIso: string): Promise<number> {
  const row = await first<{ n: number }>(db, "SELECT COUNT(*) n FROM jobs WHERE telegram_user_id = ? AND confirmed_at IS NOT NULL AND confirmed_at >= ?", userId, sinceIso);
  return row?.n ?? 0;
}

export async function listHistory(db: D1Database, userId: number, limit = 10): Promise<JobRow[]> {
  return all<JobRow>(db, "SELECT * FROM jobs WHERE telegram_user_id = ? AND confirmed_at IS NOT NULL AND deleted_at IS NULL ORDER BY created_at DESC LIMIT ?", userId, limit);
}

/** The user's unconfirmed draft that is waiting for free-text input (e.g. specialist topic). */
export async function getAwaitingJob(db: D1Database, userId: number): Promise<JobRow | null> {
  return first<JobRow>(db, "SELECT * FROM jobs WHERE telegram_user_id = ? AND awaiting_input IS NOT NULL AND deleted_at IS NULL AND status NOT IN ('FAILED','CANCELLED','COMPLETED') ORDER BY created_at DESC LIMIT 1", userId);
}

/**
 * An active job for the same file. A job stuck in DOWNLOADING for more than 2 minutes (the intake invocation died)
 * is ignored here, so that a retry of the same Telegram update can create a fresh job; the cron fails the stale one.
 */
export async function findActiveDuplicate(db: D1Database, userId: number, fileUniqueId: string): Promise<JobRow | null> {
  return first<JobRow>(
    db,
    `SELECT * FROM jobs WHERE telegram_user_id = ? AND file_unique_id = ? AND deleted_at IS NULL
     AND status NOT IN (${TERMINAL_SQL}) AND NOT (status = 'DOWNLOADING' AND updated_at < ?) ORDER BY created_at DESC LIMIT 1`,
    userId, fileUniqueId, new Date(Date.now() - 120_000).toISOString(),
  );
}

/** Jobs whose intake (download/validation) never finished, e.g. because the invocation was killed. */
export async function listStalledIntake(db: D1Database, beforeIso: string): Promise<JobRow[]> {
  return all<JobRow>(db, "SELECT * FROM jobs WHERE status = 'DOWNLOADING' AND deleted_at IS NULL AND updated_at < ? LIMIT 50", beforeIso);
}

export async function listExpiredJobs(db: D1Database, nowIsoStr: string): Promise<JobRow[]> {
  return all<JobRow>(db, "SELECT * FROM jobs WHERE deleted_at IS NULL AND expires_at IS NOT NULL AND expires_at < ? LIMIT 50", nowIsoStr);
}

export async function listStaleDrafts(db: D1Database, beforeIso: string): Promise<JobRow[]> {
  return all<JobRow>(db, "SELECT * FROM jobs WHERE deleted_at IS NULL AND confirmed_at IS NULL AND created_at < ? LIMIT 50", beforeIso);
}

/* ------------------------------ chunks ----------------------------- */

export async function insertChunkIfAbsent(db: D1Database, c: Omit<ChunkRow, "provider" | "model" | "quality_score" | "qa_issues" | "revisions" | "attempts" | "updated_at" | "status">): Promise<void> {
  await run(
    db,
    `INSERT OR IGNORE INTO chunks (job_id, idx, chapter_idx, chunk_id, status, source_hash, token_estimate, r2_key, updated_at)
     VALUES (?, ?, ?, ?, 'PENDING', ?, ?, ?, ?)`,
    c.job_id, c.idx, c.chapter_idx, c.chunk_id, c.source_hash, c.token_estimate, c.r2_key, nowIso(),
  );
}

export async function getChunk(db: D1Database, jobId: string, idx: number): Promise<ChunkRow | null> {
  return first<ChunkRow>(db, "SELECT * FROM chunks WHERE job_id = ? AND idx = ?", jobId, idx);
}

export async function listChunks(db: D1Database, jobId: string): Promise<ChunkRow[]> {
  return all<ChunkRow>(db, "SELECT * FROM chunks WHERE job_id = ? ORDER BY idx", jobId);
}

export async function updateChunk(db: D1Database, jobId: string, idx: number, patch: Partial<Record<(typeof CHUNK_COLUMNS)[number], unknown>>): Promise<void> {
  const q = buildUpdate("chunks", { ...patch, updated_at: nowIso() }, CHUNK_COLUMNS, "job_id = ? AND idx = ?");
  if (q) await run(db, q.sql, ...q.params, jobId, idx);
}

export async function chunkProgress(db: D1Database, jobId: string): Promise<{ translated: number; reviewed: number; total: number; avg: number | null; low: number }> {
  const r = await first<{ translated: number; reviewed: number; total: number; avg: number | null; low: number }>(
    db,
    `SELECT COUNT(*) total,
       SUM(CASE WHEN status IN ('TRANSLATED','REVIEWED','DONE') THEN 1 ELSE 0 END) translated,
       SUM(CASE WHEN status IN ('REVIEWED','DONE') THEN 1 ELSE 0 END) reviewed,
       AVG(quality_score) avg,
       SUM(CASE WHEN quality_score IS NOT NULL AND quality_score < 60 THEN 1 ELSE 0 END) low
     FROM chunks WHERE job_id = ?`,
    jobId,
  );
  return { translated: r?.translated ?? 0, reviewed: r?.reviewed ?? 0, total: r?.total ?? 0, avg: r?.avg ?? null, low: r?.low ?? 0 };
}

/* --------------------------- translation memory -------------------- */

export async function upsertTm(db: D1Database, jobId: string, kind: string, source: string, target: string, approved: boolean): Promise<void> {
  await run(
    db,
    `INSERT INTO tm_entries (job_id, kind, source, target, approved) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(job_id, kind, source) DO UPDATE SET target = excluded.target, approved = MAX(approved, excluded.approved)`,
    jobId, kind, source, target, approved ? 1 : 0,
  );
}

export async function listTm(db: D1Database, jobId: string): Promise<{ kind: string; source: string; target: string; approved: number }[]> {
  return all(db, "SELECT kind, source, target, approved FROM tm_entries WHERE job_id = ? ORDER BY length(source) DESC", jobId);
}

export async function saveSummary(db: D1Database, jobId: string, chapter: number, summary: string): Promise<void> {
  await run(db, "INSERT OR REPLACE INTO chapter_summaries (job_id, chapter_idx, summary) VALUES (?, ?, ?)", jobId, chapter, summary);
}

export async function recentSummaries(db: D1Database, jobId: string, beforeChapter: number, limit = 3): Promise<{ chapter_idx: number; summary: string }[]> {
  const rows = await all<{ chapter_idx: number; summary: string }>(
    db,
    "SELECT chapter_idx, summary FROM chapter_summaries WHERE job_id = ? AND chapter_idx < ? ORDER BY chapter_idx DESC LIMIT ?",
    jobId, beforeChapter, limit,
  );
  return rows.reverse();
}

export async function deleteJobData(db: D1Database, jobId: string): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM chunks WHERE job_id = ?").bind(jobId),
    db.prepare("DELETE FROM tm_entries WHERE job_id = ?").bind(jobId),
    db.prepare("DELETE FROM chapter_summaries WHERE job_id = ?").bind(jobId),
  ]);
}

// ============================================================================
// === module: repo-system ===
// ============================================================================
/* --------------------------- provider config ------------------------ */

export async function listProviderConfigs(db: D1Database): Promise<ProviderConfigRow[]> {
  return all<ProviderConfigRow>(db, "SELECT * FROM provider_config ORDER BY priority, provider_id");
}

export async function updateProviderConfig(db: D1Database, id: string, patch: Partial<Record<(typeof PROVIDER_COLUMNS)[number], unknown>>): Promise<void> {
  const q = buildUpdate("provider_config", { ...patch, updated_at: nowIso() }, PROVIDER_COLUMNS, "provider_id = ?");
  if (q) await run(db, q.sql, ...q.params, id);
}

/* ------------------------------- usage ------------------------------ */

export interface UsageRecord {
  providerId: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  latencyMs: number;
  ok: boolean;
  rateLimited?: boolean;
}

export async function recordUsage(db: D1Database, u: UsageRecord): Promise<void> {
  await run(
    db,
    `INSERT INTO provider_usage (day, provider_id, requests, errors, rate_limited, input_tokens, output_tokens, cost_usd, latency_ms_total)
     VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(day, provider_id) DO UPDATE SET
       requests = requests + 1, errors = errors + excluded.errors, rate_limited = rate_limited + excluded.rate_limited,
       input_tokens = input_tokens + excluded.input_tokens, output_tokens = output_tokens + excluded.output_tokens,
       cost_usd = cost_usd + excluded.cost_usd, latency_ms_total = latency_ms_total + excluded.latency_ms_total`,
    today(), u.providerId, u.ok ? 0 : 1, u.rateLimited ? 1 : 0, u.inputTokens, u.outputTokens, u.costUsd, u.latencyMs,
  );
}

export interface UsageRow {
  day: string;
  provider_id: string;
  requests: number;
  errors: number;
  rate_limited: number;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  latency_ms_total: number;
}

export async function getTodayUsage(db: D1Database, providerId: string): Promise<UsageRow | null> {
  return first<UsageRow>(db, "SELECT * FROM provider_usage WHERE day = ? AND provider_id = ?", today(), providerId);
}

export async function getUsageSummary(db: D1Database, days = 7): Promise<UsageRow[]> {
  const since = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10);
  return all<UsageRow>(db, "SELECT * FROM provider_usage WHERE day >= ? ORDER BY day DESC, provider_id", since);
}

/** Recent reliability + latency per provider (last 7 days). */
export async function getProviderStats(db: D1Database, providerId: string): Promise<{ errorRate: number; avgLatencyMs: number; requests: number }> {
  const since = new Date(Date.now() - 7 * 86400_000).toISOString().slice(0, 10);
  const r = await first<{ req: number; err: number; lat: number }>(
    db,
    "SELECT SUM(requests) req, SUM(errors) err, SUM(latency_ms_total) lat FROM provider_usage WHERE provider_id = ? AND day >= ?",
    providerId, since,
  );
  const req = r?.req ?? 0;
  return { requests: req, errorRate: req ? (r?.err ?? 0) / req : 0, avgLatencyMs: req ? (r?.lat ?? 0) / req : 0 };
}

/* ------------------------------ benchmark --------------------------- */

export interface BenchmarkInsert {
  runId: string;
  providerId: string;
  model: string;
  sampleId: string;
  targetLang: string;
  style: string;
  metrics: Partial<Record<"semantic" | "fluency" | "terminology" | "tone" | "completeness" | "grammar" | "consistency" | "overall", number>>;
  latencyMs: number;
  error?: string;
}

export async function insertBenchmark(db: D1Database, b: BenchmarkInsert): Promise<void> {
  const m = b.metrics;
  await run(
    db,
    `INSERT INTO benchmark_results (run_id, provider_id, model, sample_id, target_lang, style, semantic, fluency, terminology, tone, completeness, grammar, consistency, overall, latency_ms, error, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    b.runId, b.providerId, b.model, b.sampleId, b.targetLang, b.style,
    m.semantic ?? null, m.fluency ?? null, m.terminology ?? null, m.tone ?? null, m.completeness ?? null,
    m.grammar ?? null, m.consistency ?? null, m.overall ?? null, b.latencyMs, b.error ?? null, nowIso(),
  );
}

export interface BenchmarkAggregate {
  provider_id: string;
  model: string;
  samples: number;
  semantic: number | null;
  fluency: number | null;
  terminology: number | null;
  tone: number | null;
  completeness: number | null;
  grammar: number | null;
  consistency: number | null;
  overall: number | null;
}

/** Averages over the last 60 days for the provider's *current* model. */
export async function getBenchmarkAggregate(db: D1Database, providerId: string, model: string, targetLang?: string): Promise<BenchmarkAggregate | null> {
  const since = new Date(Date.now() - 60 * 86400_000).toISOString();
  const base = `SELECT provider_id, model, COUNT(*) samples, AVG(semantic) semantic, AVG(fluency) fluency, AVG(terminology) terminology,
      AVG(tone) tone, AVG(completeness) completeness, AVG(grammar) grammar, AVG(consistency) consistency, AVG(overall) overall
      FROM benchmark_results WHERE provider_id = ? AND model = ? AND created_at >= ? AND error IS NULL`;
  const row = targetLang
    ? await first<BenchmarkAggregate>(db, `${base} AND target_lang = ?`, providerId, model, since, targetLang)
    : await first<BenchmarkAggregate>(db, base, providerId, model, since);
  return row && row.samples > 0 ? row : null;
}

export async function listBenchmarkSummary(db: D1Database): Promise<BenchmarkAggregate[]> {
  const since = new Date(Date.now() - 60 * 86400_000).toISOString();
  return all<BenchmarkAggregate>(
    db,
    `SELECT provider_id, model, COUNT(*) samples, AVG(semantic) semantic, AVG(fluency) fluency, AVG(terminology) terminology,
      AVG(tone) tone, AVG(completeness) completeness, AVG(grammar) grammar, AVG(consistency) consistency, AVG(overall) overall
      FROM benchmark_results WHERE created_at >= ? AND error IS NULL GROUP BY provider_id, model ORDER BY overall DESC`,
    since,
  );
}

/* ---------------------------- misc / security ----------------------- */

/* ------------------- recoverable Telegram update tracking ------------------ */

/** How long one invocation owns an update before another invocation may take it over. */
export const UPDATE_LEASE_MS = 5 * 60_000;
/** Total processing attempts per update (first try + cron retries) before it is marked DEAD. */
export const MAX_UPDATE_ATTEMPTS = 3;

export interface ClaimedUpdate {
  attempts: number;
  final: boolean;
}

/**
 * Claims an update for processing. Returns null when another invocation already owns it or it is already DONE/DEAD
 * (a replay). An update is NOT considered processed at this point: it stays PROCESSING until `completeUpdate`, and
 * becomes claimable again when it FAILED or its lease expired - so a crash can never lose an update.
 */
export async function claimUpdate(db: D1Database, updateId: number, payload: string): Promise<ClaimedUpdate | null> {
  const now = Date.now();
  const inserted = await run(
    db,
    "INSERT OR IGNORE INTO telegram_updates (update_id, status, attempts, payload, locked_until, created_at, updated_at) VALUES (?, 'PROCESSING', 1, ?, ?, ?, ?)",
    updateId, payload, now + UPDATE_LEASE_MS, now, now,
  );
  if (inserted > 0) return { attempts: 1, final: false };
  return reclaimUpdate(db, updateId);
}

/** Takes over a FAILED update or a PROCESSING update whose lease expired (atomic compare-and-set). */
export async function reclaimUpdate(db: D1Database, updateId: number): Promise<ClaimedUpdate | null> {
  const now = Date.now();
  const changed = await run(
    db,
    `UPDATE telegram_updates SET status = 'PROCESSING', attempts = attempts + 1, locked_until = ?, updated_at = ?
     WHERE update_id = ? AND attempts < ? AND (status = 'FAILED' OR (status = 'PROCESSING' AND locked_until < ?))`,
    now + UPDATE_LEASE_MS, now, updateId, MAX_UPDATE_ATTEMPTS, now,
  );
  if (changed === 0) return null;
  const row = await first<{ attempts: number }>(db, "SELECT attempts FROM telegram_updates WHERE update_id = ?", updateId);
  const attempts = row?.attempts ?? MAX_UPDATE_ATTEMPTS;
  return { attempts, final: attempts >= MAX_UPDATE_ATTEMPTS };
}

/** Success: the payload (user text) is erased, only the id stays to drop replays. */
export async function completeUpdate(db: D1Database, updateId: number): Promise<void> {
  await run(db, "UPDATE telegram_updates SET status = 'DONE', payload = '', last_error = NULL, updated_at = ? WHERE update_id = ?", Date.now(), updateId);
}

/** Failure: FAILED (retried by cron) or DEAD when it was the last attempt. */
export async function failUpdate(db: D1Database, updateId: number, error: string, dead: boolean): Promise<void> {
  await run(
    db,
    "UPDATE telegram_updates SET status = ?, last_error = ?, payload = CASE WHEN ? = 1 THEN '' ELSE payload END, updated_at = ? WHERE update_id = ?",
    dead ? "DEAD" : "FAILED", error.slice(0, 300), dead ? 1 : 0, Date.now(), updateId,
  );
}

export interface RetryableUpdate {
  update_id: number;
  payload: string;
}

/** FAILED updates (waited >= 30 s) and PROCESSING updates whose lease expired (the invocation died). */
export async function listRetryableUpdates(db: D1Database, limit = 20): Promise<RetryableUpdate[]> {
  const now = Date.now();
  return all<RetryableUpdate>(
    db,
    `SELECT update_id, payload FROM telegram_updates
     WHERE attempts < ? AND payload != '' AND ((status = 'FAILED' AND updated_at < ?) OR (status = 'PROCESSING' AND locked_until < ?))
     ORDER BY update_id LIMIT ?`,
    MAX_UPDATE_ATTEMPTS, now - 30_000, now, limit,
  );
}

/** PROCESSING updates that exhausted their attempts and whose lease expired: nobody will ever finish them. */
export async function buryExpiredUpdates(db: D1Database): Promise<number> {
  const now = Date.now();
  return run(
    db,
    "UPDATE telegram_updates SET status = 'DEAD', payload = '', last_error = COALESCE(last_error, 'lease expired'), updated_at = ? WHERE status = 'PROCESSING' AND attempts >= ? AND locked_until < ?",
    now, MAX_UPDATE_ATTEMPTS, now,
  );
}

export async function logError(db: D1Database, scope: string, code: string, message: string, jobId?: string): Promise<void> {
  try {
    await run(db, "INSERT INTO error_log (created_at, scope, job_id, code, message) VALUES (?, ?, ?, ?, ?)", nowIso(), scope, jobId ?? null, code, message.slice(0, 300));
  } catch {
    /* never let error logging break the caller */
  }
}

export async function recentErrors(db: D1Database, limit = 20): Promise<{ created_at: string; scope: string; job_id: string | null; code: string; message: string }[]> {
  return all(db, "SELECT created_at, scope, job_id, code, message FROM error_log ORDER BY id DESC LIMIT ?", limit);
}

export async function pruneOldRows(db: D1Database): Promise<void> {
  const now = Date.now();
  await db.batch([
    db.prepare("DELETE FROM rate_counters WHERE window_start < ?").bind(Math.floor(now / 1000) - 2 * 86400),
    db.prepare("DELETE FROM telegram_updates WHERE created_at < ?").bind(now - 3 * 86400_000),
    db.prepare("DELETE FROM error_log WHERE created_at < ?").bind(new Date(now - 30 * 86400_000).toISOString()),
  ]);
}

export async function getStats(db: D1Database): Promise<{ users: number; jobsTotal: number; completed: number; failed: number; active: number }> {
  const r = await first<{ users: number; jobsTotal: number; completed: number; failed: number; active: number }>(
    db,
    `SELECT (SELECT COUNT(*) FROM users) users,
       (SELECT COUNT(*) FROM jobs WHERE confirmed_at IS NOT NULL) jobsTotal,
       (SELECT COUNT(*) FROM jobs WHERE status = 'COMPLETED') completed,
       (SELECT COUNT(*) FROM jobs WHERE status = 'FAILED') failed,
       (SELECT COUNT(*) FROM jobs WHERE confirmed_at IS NOT NULL AND status NOT IN ('COMPLETED','FAILED','CANCELLED')) active`,
  );
  return r ?? { users: 0, jobsTotal: 0, completed: 0, failed: 0, active: 0 };
}

export async function listJobsByStatus(db: D1Database, status: string, limit = 20): Promise<{ job_id: string; status: string; error_code: string | null; updated_at: string; completed_chunks: number; total_chunks: number }[]> {
  return all(db, "SELECT job_id, status, error_code, updated_at, completed_chunks, total_chunks FROM jobs WHERE status = ? ORDER BY updated_at DESC LIMIT ?", status, limit);
}
