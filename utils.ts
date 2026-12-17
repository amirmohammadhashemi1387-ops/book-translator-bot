/**
 * utils.ts - Small helpers: errors, ids, logger, retry/backoff, text utilities, R2 storage helpers.
 *
 * (Merged from several small modules so the project needs only a few files. Each section below is marked with
 *  "=== module: <name> ===" - this is the original module boundary.)
 */
import { getLanguage } from "./config";

// ============================================================================
// === module: utils-errors ===
// ============================================================================
/** Centralized error types. Messages must never contain book content. */

export class AppError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly options: { retryable?: boolean; cause?: unknown; userMessageKey?: string } = {},
  ) {
    super(message);
    this.name = "AppError";
  }
  get retryable(): boolean {
    return this.options.retryable ?? false;
  }
}

export type ProviderErrorKind =
  | "rate_limit"
  | "auth"
  | "server"
  | "timeout"
  | "network"
  | "bad_request"
  | "not_found"
  | "content_blocked"
  | "invalid_output"
  | "truncated"
  | "unsupported";

export class ProviderError extends Error {
  constructor(
    public readonly provider: string,
    public readonly kind: ProviderErrorKind,
    message: string,
    public readonly status?: number,
    public readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "ProviderError";
  }
  /** Worth retrying on the same provider after a backoff. */
  get transient(): boolean {
    return ["rate_limit", "server", "timeout", "network", "invalid_output"].includes(this.kind);
  }
  /** Retrying (or even using) this provider is pointless until an admin fixes it. */
  get permanent(): boolean {
    return ["auth", "not_found"].includes(this.kind);
  }
}

export type RouteFailureReason = "NO_PROVIDERS" | "ALL_FAILED" | "BUDGET_EXCEEDED" | "QUOTA_EXHAUSTED";

export class AllProvidersFailedError extends Error {
  constructor(
    public readonly reason: RouteFailureReason,
    message: string,
    public readonly lastError?: ProviderError,
  ) {
    super(message);
    this.name = "AllProvidersFailedError";
  }
}

export class CancelledError extends Error {
  constructor() {
    super("Job cancelled");
    this.name = "CancelledError";
  }
}

export function errorCode(e: unknown): string {
  if (e instanceof AppError) return e.code;
  if (e instanceof AllProvidersFailedError) return e.reason;
  if (e instanceof ProviderError) return `PROVIDER_${e.kind.toUpperCase()}`;
  return "INTERNAL_ERROR";
}

export function safeMessage(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  return m.slice(0, 300);
}

// ============================================================================
// === module: utils-ids ===
// ============================================================================
const ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";

/** 12-char random id (~60 bits). Short enough for Telegram callback_data (64 bytes max). */
export function newJobId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const b of bytes) out += ALPHABET[b % ALPHABET.length];
  return out;
}

export async function sha256Hex(input: string | ArrayBuffer | Uint8Array): Promise<string> {
  const data = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const digest = await crypto.subtle.digest("SHA-256", data as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Deterministic chunk id: identical (job, index, content) always yields the same id => idempotent writes. */
export async function makeChunkId(jobId: string, idx: number, sourceHash: string): Promise<string> {
  return (await sha256Hex(`${jobId}:${idx}:${sourceHash}`)).slice(0, 24);
}

export const nowIso = (): string => new Date().toISOString();

// ============================================================================
// === module: utils-logger ===
// ============================================================================
/**
 * Structured JSON logging. Book content must never be logged: fields with content-like names
 * are dropped and long strings are truncated.
 */
const FORBIDDEN_KEYS = new Set(["text", "source", "translation", "content", "prompt", "paragraphs", "body", "token"]);

function sanitize(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (FORBIDDEN_KEYS.has(k.toLowerCase())) continue;
    out[k] = typeof v === "string" && v.length > 200 ? `${v.slice(0, 200)}…` : v;
  }
  return out;
}

type Level = "debug" | "info" | "warn" | "error";

export function log(level: Level, event: string, fields: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ level, event, ts: new Date().toISOString(), ...sanitize(fields) });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

export const logger = {
  debug: (e: string, f?: Record<string, unknown>) => log("debug", e, f),
  info: (e: string, f?: Record<string, unknown>) => log("info", e, f),
  warn: (e: string, f?: Record<string, unknown>) => log("warn", e, f),
  error: (e: string, f?: Record<string, unknown>) => log("error", e, f),
};

// ============================================================================
// === module: utils-retry ===
// ============================================================================
export const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface RetryOptions {
  retries: number;
  baseMs?: number;
  maxMs?: number;
  /** Return false for errors that must not be retried (permanent failures). */
  shouldRetry?: (error: unknown, attempt: number) => boolean;
  /** Optional server-provided delay (Retry-After). */
  retryAfterMs?: (error: unknown) => number | undefined;
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (error: unknown, attempt: number, delayMs: number) => void;
}

/** Exponential backoff with full jitter: delay = random(0, min(max, base * 2^attempt)). */
export function backoffDelay(attempt: number, baseMs = 1000, maxMs = 30_000, rand: () => number = Math.random): number {
  const cap = Math.min(maxMs, baseMs * 2 ** attempt);
  return Math.floor(cap / 2 + rand() * (cap / 2));
}

export async function withRetry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions): Promise<T> {
  const sleep = opts.sleep ?? defaultSleep;
  let attempt = 0;
  for (;;) {
    try {
      return await fn(attempt);
    } catch (e) {
      const canRetry = attempt < opts.retries && (opts.shouldRetry ? opts.shouldRetry(e, attempt) : true);
      if (!canRetry) throw e;
      const hinted = opts.retryAfterMs?.(e);
      const delay = Math.min(opts.maxMs ?? 30_000, hinted ?? backoffDelay(attempt, opts.baseMs, opts.maxMs));
      opts.onRetry?.(e, attempt, delay);
      await sleep(delay);
      attempt++;
    }
  }
}

// ============================================================================
// === module: utils-text ===
// ============================================================================
const ARABIC_INDIC = "٠١٢٣٤٥٦٧٨٩";
const PERSIAN_DIGITS = "۰۱۲۳۴۵۶۷۸۹";

export function normalizeDigits(s: string): string {
  return s.replace(/[٠-٩۰-۹]/g, (c) => {
    const i = ARABIC_INDIC.indexOf(c);
    return String(i >= 0 ? i : PERSIAN_DIGITS.indexOf(c));
  });
}

export function toPersianDigits(s: string): string {
  return s.replace(/[0-9]/g, (d) => PERSIAN_DIGITS[Number(d)] ?? d);
}

/** Digit sequences (after normalizing digit scripts) — used to detect lost/changed numbers. */
export function extractNumbers(s: string): string[] {
  return normalizeDigits(s).match(/\d+(?:[.,]\d+)*/g) ?? [];
}

/** Script-aware token estimate. Exact tokenizers are not available in Workers; this is deliberately conservative. */
export function estimateTokens(text: string): number {
  let latin = 0;
  let arabic = 0;
  let cyr = 0;
  let cjk = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    if (c >= 0x0600 && c <= 0x06ff) arabic++;
    else if (c >= 0x0400 && c <= 0x04ff) cyr++;
    else if ((c >= 0x3040 && c <= 0x30ff) || (c >= 0x4e00 && c <= 0x9fff)) cjk++;
    else latin++;
  }
  return Math.ceil(latin / 3.6 + arabic / 2.2 + cyr / 2.4 + cjk / 1.1);
}

export function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
export function unescapeXml(s: string): string {
  return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
}
export function escapeHtml(s: string): string {
  return escapeXml(s).replace(/"/g, "&quot;");
}

/** Safe Persian typography fixes (no semantic change). */
export function normalizePersian(s: string): string {
  return s
    .replace(/ي/g, "ی")
    .replace(/ك/g, "ک")
    .replace(/ـ/g, "")
    .replace(/(^|[^\u0600-\u06FF\u200c])(ن?می) (?=[\u0622-\u06CC])/g, "$1$2\u200c")
    .replace(/ +([،؛؟!.:])/g, "$1")
    .replace(/[ \t]{2,}/g, " ");
}

export function splitSentences(text: string, lang?: string): string[] {
  try {
    const seg = new Intl.Segmenter(lang ?? "en", { granularity: "sentence" });
    const out = [...seg.segment(text)].map((s) => s.segment.trim()).filter(Boolean);
    if (out.length) return out;
  } catch {
    /* fall through to regex */
  }
  return text.split(/(?<=[.!?؟。！？])\s+/).filter(Boolean);
}

export function scriptRatio(s: string, script: "latin" | "arabic" | "cyrillic" | "han" | "kana"): number {
  const letters = s.match(/\p{L}/gu) ?? [];
  if (!letters.length) return 0;
  const re = { latin: /\p{Script=Latin}/u, arabic: /\p{Script=Arabic}/u, cyrillic: /\p{Script=Cyrillic}/u, han: /\p{Script=Han}/u, kana: /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u }[script];
  return letters.filter((c) => re.test(c)).length / letters.length;
}

export function expectedScript(lang: string): "latin" | "arabic" | "cyrillic" | "han" | "kana" {
  return getLanguage(lang)?.script ?? "latin";
}

export function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

export function toBase64(bytes: Uint8Array): string {
  let bin = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) bin += String.fromCharCode(...bytes.subarray(i, i + step));
  return btoa(bin);
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function cleanFilename(name: string): string {
  return name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").slice(0, 120) || "book.pdf";
}

export function titleFromFilename(name: string): string {
  return name
    .replace(/\.pdf$/i, "")
    .replace(/\{[^}]*\}|\[[^\]]*\]|\(\d+\)/g, " ")
    .replace(/[_]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

// ============================================================================
// === module: storage-r2 ===
// ============================================================================
/** R2 access. Objects are private; keys always live under jobs/<jobId>/ so a job can be wiped by prefix. */
export const keys = {
  input: (jobId: string) => `jobs/${jobId}/input.pdf`,
  pages: (jobId: string, from: number, to: number) => `jobs/${jobId}/pages/${from}-${to}.json`,
  document: (jobId: string) => `jobs/${jobId}/document.json`,
  chunk: (jobId: string, idx: number) => `jobs/${jobId}/chunks/${String(idx).padStart(5, "0")}.json`,
  output: (jobId: string, part: number, variant: string) => `jobs/${jobId}/output/${variant}-part${part}.pdf`,
  prefix: (jobId: string) => `jobs/${jobId}/`,
};

export async function putJson(bucket: R2Bucket, key: string, value: unknown): Promise<void> {
  await bucket.put(key, JSON.stringify(value), { httpMetadata: { contentType: "application/json" } });
}

export async function getJson<T>(bucket: R2Bucket, key: string): Promise<T | null> {
  const obj = await bucket.get(key);
  return obj ? ((await obj.json()) as T) : null;
}

export async function putBytes(bucket: R2Bucket, key: string, bytes: ArrayBuffer | Uint8Array, contentType: string, meta?: Record<string, string>): Promise<void> {
  await bucket.put(key, bytes, { httpMetadata: { contentType }, customMetadata: meta });
}

export async function getBytes(bucket: R2Bucket, key: string): Promise<Uint8Array | null> {
  const obj = await bucket.get(key);
  return obj ? new Uint8Array(await obj.arrayBuffer()) : null;
}

export async function exists(bucket: R2Bucket, key: string): Promise<boolean> {
  return (await bucket.head(key)) !== null;
}

export async function deletePrefix(bucket: R2Bucket, prefix: string): Promise<number> {
  let deleted = 0;
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor, limit: 500 });
    const ks = page.objects.map((o) => o.key);
    if (ks.length) {
      await bucket.delete(ks);
      deleted += ks.length;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return deleted;
}
