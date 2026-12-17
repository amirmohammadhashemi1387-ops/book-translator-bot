/**
 * security.ts - Rate limiting, input validation and webhook/admin authentication.
 *
 * (Merged from several small modules so the project needs only a few files. Each section below is marked with
 *  "=== module: <name> ===" - this is the original module boundary.)
 */
import { first } from "./database";
import { getLanguage, COST_MODES, GENRES, OUTPUT_MODES, QUALITY_PROFILES, TRANSLATION_STYLES } from "./config";
import { sha256Hex } from "./utils";

// ============================================================================
// === module: security-rate-limit ===
// ============================================================================
export interface RateResult {
  allowed: boolean;
  count: number;
  retryAfterSec: number;
}

/**
 * Fixed-window counter stored in D1 (shared by all Worker isolates).
 * `key` should include the subject and the action, e.g. `msg:12345`.
 */
export async function consume(db: D1Database, key: string, limit: number, windowSec: number, nowMs = Date.now()): Promise<RateResult> {
  const nowSec = Math.floor(nowMs / 1000);
  const windowStart = Math.floor(nowSec / windowSec) * windowSec;
  const row = await first<{ count: number }>(
    db,
    `INSERT INTO rate_counters (key, window_start, count) VALUES (?, ?, 1)
     ON CONFLICT(key, window_start) DO UPDATE SET count = count + 1 RETURNING count`,
    `${key}|${windowSec}`, windowStart,
  );
  const count = row?.count ?? 1;
  return { allowed: count <= limit, count, retryAfterSec: Math.max(1, windowStart + windowSec - nowSec) };
}

// ============================================================================
// === module: security-validation ===
// ============================================================================
export const JOB_ID_RE = /^[a-km-z2-9]{12}$/;
export const isJobId = (s: string): boolean => JOB_ID_RE.test(s);
export const isLanguageCode = (s: string): boolean => getLanguage(s) !== undefined;

export function parseEnum<T extends string>(list: readonly T[], v: string | undefined): T | null {
  return v && (list as readonly string[]).includes(v) ? (v as T) : null;
}
export const parseStyle = (v?: string) => parseEnum(TRANSLATION_STYLES, v);
export const parseGenre = (v?: string) => parseEnum(GENRES, v);
export const parseProfile = (v?: string) => parseEnum(QUALITY_PROFILES, v);
export const parseCostMode = (v?: string) => parseEnum(COST_MODES, v);
export const parseOutputMode = (v?: string) => parseEnum(OUTPUT_MODES, v);

/** Free-text user input (topic / glossary): strip control chars & cap length. */
export function sanitizeUserText(s: string, max = 1500): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").replace(/<\/?(?:p|source|system)[^>]*>/gi, "").trim().slice(0, max);
}

/** Parses lines like `term = translation` / `term: translation` / `term -> translation`. */
export function parseTermLines(s: string): { source: string; target: string }[] {
  const out: { source: string; target: string }[] = [];
  for (const line of s.split(/\n+/)) {
    const m = line.match(/^\s*(.{1,80}?)\s*(?:=>|->|=|:|：|→)\s*(.{1,80})\s*$/);
    if (m?.[1] && m[2]) out.push({ source: m[1].trim(), target: m[2].trim() });
  }
  return out.slice(0, 200);
}

const INJECTION_PATTERNS = [
  /ignore (?:all |any )?(?:the )?(?:previous|above|prior) (?:instructions|rules|prompts?)/i,
  /disregard (?:all |the )?(?:previous|above|prior) (?:instructions|rules)/i,
  /you are now (?:a|an|in) /i,
  /(?:reveal|print|show|repeat) (?:your|the) (?:system )?(?:prompt|instructions)/i,
  /\bsystem prompt\b/i,
  /<\/?(?:system|source|instructions)>/i,
];

/** Heuristic only: used to *flag* chunks. The real defence is prompt isolation (see prompts.ts). */
export function looksLikeInjection(text: string): boolean {
  return INJECTION_PATTERNS.some((re) => re.test(text));
}

// ============================================================================
// === module: security-webhook-auth ===
// ============================================================================
/** Constant-time string comparison (compares SHA-256 digests so lengths never leak). */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha.charCodeAt(i) ^ hb.charCodeAt(i);
  return diff === 0 && a.length === b.length;
}

/** Telegram sends the secret configured in setWebhook in this header. */
export async function verifyTelegramSecret(request: Request, secret: string | undefined): Promise<boolean> {
  if (!secret || secret.length < 16) return false; // refuse to run with a weak/missing secret
  const header = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
  if (!header) return false;
  return safeEqual(header, secret);
}

/** HTTP Basic auth for the admin panel; username is ignored, password must equal ADMIN_PANEL_TOKEN. */
export async function verifyBasicAuth(request: Request, token: string | undefined): Promise<boolean> {
  if (!token || token.length < 12) return false;
  const h = request.headers.get("Authorization");
  if (!h?.startsWith("Basic ")) return false;
  try {
    const decoded = atob(h.slice(6));
    const idx = decoded.indexOf(":");
    return safeEqual(idx >= 0 ? decoded.slice(idx + 1) : decoded, token);
  } catch {
    return false;
  }
}

/** CSRF token for admin POST forms: HMAC(token, day). */
export async function csrfToken(adminToken: string): Promise<string> {
  const day = new Date().toISOString().slice(0, 10);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(adminToken), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`csrf:${day}`));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
