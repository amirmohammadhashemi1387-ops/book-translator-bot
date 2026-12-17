/**
 * config.ts - Shared types, configuration (environment variables -> AppConfig) and language tables.
 *
 * (Merged from several small modules so the project needs only a few files. Each section below is marked with
 *  "=== module: <name> ===" - this is the original module boundary.)
 */


// ============================================================================
// === module: types ===
// ============================================================================
/** Shared domain types. Keep this file free of runtime logic. */

export interface Env {
  // Bindings
  DB: D1Database;
  BUCKET: R2Bucket;
  AI: Ai;
  BROWSER: Fetcher;
  BOOK_WORKFLOW: Workflow;

  // Secrets
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  ADMIN_TELEGRAM_IDS?: string;
  ADMIN_PANEL_TOKEN?: string;
  GEMINI_API_KEY?: string;
  GROQ_API_KEY?: string;
  OPENROUTER_API_KEY?: string;
  MISTRAL_API_KEY?: string;
  OPENAI_COMPAT_API_KEY?: string;
  OPENAI_COMPAT_BASE_URL?: string;
  OPENAI_COMPAT_MODEL?: string;
  DEEPL_API_KEY?: string;
  AZURE_TRANSLATOR_KEY?: string;
  AZURE_TRANSLATOR_REGION?: string;
  AZURE_TRANSLATOR_ENDPOINT?: string;
  GOOGLE_TRANSLATE_API_KEY?: string;
  AWS_ACCESS_KEY_ID?: string;
  AWS_SECRET_ACCESS_KEY?: string;
  AWS_SESSION_TOKEN?: string;
  AWS_REGION?: string;
  OCR_PROVIDER?: string;

  // Tunables (wrangler vars) - all optional, defaults live in config.ts
  MAX_DOWNLOAD_BYTES?: string;
  MAX_UPLOAD_BYTES?: string;
  MAX_PAGES?: string;
  MAX_ACTIVE_JOBS_PER_USER?: string;
  MAX_ACTIVE_JOBS_GLOBAL?: string;
  DAILY_JOBS_PER_USER?: string;
  USER_MESSAGES_PER_MINUTE?: string;
  USER_UPLOADS_PER_HOUR?: string;
  RETENTION_HOURS?: string;
  DRAFT_TTL_HOURS?: string;
  CHUNK_BATCH_SIZE?: string;
  MAX_CHUNK_TOKENS?: string;
  PDF_PART_MAX_CHARS?: string;
  BUDGET_ECONOMY_USD?: string;
  BUDGET_QUALITY_USD?: string;
  REJECT_ACTIVE_CONTENT?: string;
  EXTRACT_PAGES_PER_STEP?: string;
  OCR_PAGES_PER_STEP?: string;
  STATUS_MIN_INTERVAL_MS?: string;
  QUALITY_PASS_SCORE?: string;
}

export const JOB_STATUSES = [
  "PENDING",
  "DOWNLOADING",
  "EXTRACTING",
  "ANALYZING",
  "TRANSLATING",
  "REVIEWING",
  "GENERATING_PDF",
  "UPLOADING",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];
export const TERMINAL_STATUSES: readonly JobStatus[] = ["COMPLETED", "FAILED", "CANCELLED"];

export const TRANSLATION_STYLES = ["literary", "fluent", "faithful", "academic", "formal", "specialist"] as const;
export type TranslationStyle = (typeof TRANSLATION_STYLES)[number];

export const GENRES = [
  "novel",
  "short_story",
  "philosophy",
  "psychology",
  "history",
  "politics",
  "management",
  "medicine",
  "technology",
  "economics",
  "law",
  "other",
] as const;
export type Genre = (typeof GENRES)[number];

export const QUALITY_PROFILES = ["FREE", "PROFESSIONAL", "MAX_QUALITY"] as const;
export type QualityProfile = (typeof QUALITY_PROFILES)[number];

export const COST_MODES = ["FREE", "ECONOMY", "QUALITY"] as const;
export type CostMode = (typeof COST_MODES)[number];

export const OUTPUT_MODES = ["professional", "simple", "both"] as const;
export type OutputMode = (typeof OUTPUT_MODES)[number];

export type ProviderKind = "llm" | "mt";
export const PROVIDER_IDS = [
  "gemini",
  "groq",
  "cloudflare-ai",
  "openrouter",
  "mistral",
  "openai-compatible",
  "cloudflare-mt",
  "deepl",
  "azure",
  "google-translate",
  "amazon-translate",
] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

export type ChunkStatus = "PENDING" | "TRANSLATED" | "REVIEWED" | "DONE" | "FAILED";

export interface UserRow {
  telegram_user_id: number;
  username: string | null;
  ui_lang: string;
  default_target: string;
  default_style: TranslationStyle;
  default_genre: Genre;
  default_quality: QualityProfile;
  default_cost_mode: CostMode | null;
  output_mode: OutputMode;
  allow_mt: number;
  specialist_topic: string | null;
  specialist_terms: string | null;
  banned: number;
  created_at: string;
  last_seen_at: string;
}

export interface JobRow {
  job_id: string;
  telegram_user_id: number;
  chat_id: number;
  original_filename: string;
  file_id: string | null;
  file_unique_id: string | null;
  file_size: number;
  source_language: string | null;
  source_language_auto: string | null;
  target_language: string | null;
  translation_style: TranslationStyle | null;
  genre: Genre | null;
  quality_mode: QualityProfile | null;
  cost_mode: CostMode | null;
  output_mode: OutputMode;
  allow_mt: number;
  specialist_topic: string | null;
  specialist_terms: string | null;
  provider_used: string | null;
  model_used: string | null;
  page_count: number | null;
  scanned: number;
  completed_chunks: number;
  total_chunks: number;
  reviewed_chunks: number;
  status: JobStatus;
  draft_step: string;
  awaiting_input: string | null;
  ui_lang: string;
  created_at: string;
  updated_at: string;
  error_code: string | null;
  error_message: string | null;
  input_r2_key: string | null;
  output_r2_key: string | null;
  consent_at: string | null;
  confirmed_at: string | null;
  status_message_id: number | null;
  last_notify_at: number;
  budget_usd: number;
  estimated_cost_usd: number;
  input_tokens: number;
  output_tokens: number;
  avg_quality: number | null;
  low_quality_chunks: number;
  output_parts: number;
  workflow_instance_id: string | null;
  style_notes: string | null;
  budget_warned: number;
  blocked_reason: string | null;
  expires_at: string | null;
  deleted_at: string | null;
}

export interface ChunkRow {
  job_id: string;
  idx: number;
  chapter_idx: number;
  chunk_id: string;
  status: ChunkStatus;
  source_hash: string;
  token_estimate: number;
  provider: string | null;
  model: string | null;
  quality_score: number | null;
  qa_issues: number;
  revisions: number;
  attempts: number;
  r2_key: string;
  updated_at: string;
}

export interface ProviderConfigRow {
  provider_id: ProviderId;
  kind: ProviderKind;
  enabled: number;
  priority: number;
  model: string;
  rpm_limit: number;
  max_output_tokens: number;
  context_window: number;
  timeout_ms: number;
  max_retries: number;
  cost_in_per_m: number;
  cost_out_per_m: number;
  daily_request_limit: number;
  daily_token_limit: number;
  is_free: number;
  temperature: number | null;
  health_status: "unknown" | "healthy" | "degraded" | "down";
  health_checked_at: string | null;
  consecutive_failures: number;
  disabled_until: string | null;
  updated_at: string;
}

export interface TmEntry {
  kind: "character" | "place" | "organization" | "term" | "rule" | "name";
  source: string;
  target: string;
  approved: number;
}

/** A logical piece of document content produced by structure detection. */
export interface Block {
  id: number;
  kind: "title" | "heading" | "paragraph" | "footnote" | "table";
  level?: number;
  text?: string;
  rows?: string[][];
  page: number;
  chapter: number;
  /** Continuation of the previous block (oversized paragraph split by sentences). */
  cont?: boolean;
}

export interface ChunkFile {
  idx: number;
  chunkId: string;
  chapter: number;
  blocks: Block[];
  translation: string[] | null;
  provider?: string;
  model?: string;
  qualityScore?: number;
  issues?: string[];
}

export interface DocumentFile {
  title: string | null;
  pageCount: number;
  chapters: { idx: number; title: string; startPage: number }[];
  blocks: Block[];
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

// ============================================================================
// === module: config ===
// ============================================================================
function int(value: string | undefined, fallback: number, min = 0): number {
  const n = value === undefined || value === "" ? NaN : Number(value);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
}
function num(value: string | undefined, fallback: number): number {
  const n = value === undefined || value === "" ? NaN : Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}
function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

export interface ProfileSettings {
  /** Run an independent LLM review per chunk. */
  llmReview: boolean;
  /** Maximum revise->recheck cycles per chunk. */
  maxRevisions: number;
  /** Provide chapter summaries + glossary memory to the translator. */
  bookMemory: boolean;
  /** Use a different provider for review than for translation when possible. */
  independentReviewer: boolean;
  /** Score below which a chunk is flagged for human review. */
  passScore: number;
}

export interface AppConfig {
  maxDownloadBytes: number;
  maxUploadBytes: number;
  maxPages: number;
  maxActiveJobsPerUser: number;
  maxActiveJobsGlobal: number;
  dailyJobsPerUser: number;
  userMessagesPerMinute: number;
  userUploadsPerHour: number;
  retentionHours: number;
  draftTtlHours: number;
  chunkBatchSize: number;
  maxChunkTokens: number;
  pdfPartMaxChars: number;
  budgetEconomyUsd: number;
  budgetQualityUsd: number;
  rejectActiveContent: boolean;
  extractPagesPerStep: number;
  ocrPagesPerStep: number;
  statusMinIntervalMs: number;
  ocrProvider: string;
  profiles: Record<QualityProfile, ProfileSettings>;
}

export function getConfig(env: Partial<Env>): AppConfig {
  const passScore = int(env.QUALITY_PASS_SCORE, 70);
  return {
    maxDownloadBytes: int(env.MAX_DOWNLOAD_BYTES, 20 * 1024 * 1024, 1),
    maxUploadBytes: int(env.MAX_UPLOAD_BYTES, 50 * 1024 * 1024, 1),
    maxPages: int(env.MAX_PAGES, 600, 1),
    maxActiveJobsPerUser: int(env.MAX_ACTIVE_JOBS_PER_USER, 1, 1),
    maxActiveJobsGlobal: int(env.MAX_ACTIVE_JOBS_GLOBAL, 20, 1),
    dailyJobsPerUser: int(env.DAILY_JOBS_PER_USER, 3, 1),
    userMessagesPerMinute: int(env.USER_MESSAGES_PER_MINUTE, 30, 1),
    userUploadsPerHour: int(env.USER_UPLOADS_PER_HOUR, 6, 1),
    retentionHours: num(env.RETENTION_HOURS, 24),
    draftTtlHours: num(env.DRAFT_TTL_HOURS, 6),
    chunkBatchSize: int(env.CHUNK_BATCH_SIZE, 3, 1),
    maxChunkTokens: int(env.MAX_CHUNK_TOKENS, 1500, 200),
    pdfPartMaxChars: int(env.PDF_PART_MAX_CHARS, 700_000, 10_000),
    budgetEconomyUsd: num(env.BUDGET_ECONOMY_USD, 2),
    budgetQualityUsd: num(env.BUDGET_QUALITY_USD, 8),
    rejectActiveContent: bool(env.REJECT_ACTIVE_CONTENT, true),
    extractPagesPerStep: int(env.EXTRACT_PAGES_PER_STEP, 40, 1),
    ocrPagesPerStep: int(env.OCR_PAGES_PER_STEP, 10, 1),
    statusMinIntervalMs: int(env.STATUS_MIN_INTERVAL_MS, 8000),
    ocrProvider: (env.OCR_PROVIDER ?? "none").toLowerCase(),
    profiles: {
      FREE: { llmReview: false, maxRevisions: 1, bookMemory: true, independentReviewer: false, passScore },
      PROFESSIONAL: { llmReview: true, maxRevisions: 1, bookMemory: true, independentReviewer: true, passScore },
      MAX_QUALITY: { llmReview: true, maxRevisions: 2, bookMemory: true, independentReviewer: true, passScore: passScore + 8 },
    },
  };
}

export function defaultCostModeFor(profile: QualityProfile): CostMode {
  return profile === "FREE" ? "FREE" : profile === "PROFESSIONAL" ? "ECONOMY" : "QUALITY";
}

export function budgetFor(cfg: AppConfig, mode: CostMode): number {
  if (mode === "FREE") return 0;
  return mode === "ECONOMY" ? cfg.budgetEconomyUsd : cfg.budgetQualityUsd;
}

export const DEFAULT_STYLE: TranslationStyle = "fluent";
export const DEFAULT_OUTPUT: OutputMode = "professional";

export function adminIds(env: Partial<Env>): Set<number> {
  return new Set(
    (env.ADMIN_TELEGRAM_IDS ?? "")
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0),
  );
}

// ============================================================================
// === module: languages ===
// ============================================================================
/**
 * Language registry. To add a language, append one entry here (and, for UI localization,
 * a dictionary in telegram/messages.ts). Nothing else in the architecture changes.
 */
export interface LanguageInfo {
  code: string;
  /** Name in Persian / English / native. */
  fa: string;
  en: string;
  native: string;
  flag: string;
  rtl: boolean;
  script: "latin" | "arabic" | "cyrillic" | "han" | "kana";
  /** Codes for the various machine-translation services (undefined => unsupported). */
  m2m?: string;
  deepl?: string;
  azure?: string;
  google?: string;
  amazon?: string;
  /** Typical output-token expansion relative to English source (used for chunk sizing). */
  expansion: number;
}

export const LANGUAGES: LanguageInfo[] = [
  { code: "fa", fa: "فارسی", en: "Persian", native: "فارسی", flag: "🇮🇷", rtl: true, script: "arabic", m2m: "fa", azure: "fa", google: "fa", amazon: "fa", expansion: 1.8 },
  { code: "en", fa: "انگلیسی", en: "English", native: "English", flag: "🇬🇧", rtl: false, script: "latin", m2m: "en", deepl: "EN-US", azure: "en", google: "en", amazon: "en", expansion: 1 },
  { code: "de", fa: "آلمانی", en: "German", native: "Deutsch", flag: "🇩🇪", rtl: false, script: "latin", m2m: "de", deepl: "DE", azure: "de", google: "de", amazon: "de", expansion: 1.3 },
  { code: "fr", fa: "فرانسوی", en: "French", native: "Français", flag: "🇫🇷", rtl: false, script: "latin", m2m: "fr", deepl: "FR", azure: "fr", google: "fr", amazon: "fr", expansion: 1.3 },
  { code: "ar", fa: "عربی", en: "Arabic", native: "العربية", flag: "🇸🇦", rtl: true, script: "arabic", m2m: "ar", deepl: "AR", azure: "ar", google: "ar", amazon: "ar", expansion: 1.8 },
  { code: "es", fa: "اسپانیایی", en: "Spanish", native: "Español", flag: "🇪🇸", rtl: false, script: "latin", m2m: "es", deepl: "ES", azure: "es", google: "es", amazon: "es", expansion: 1.3 },
  { code: "it", fa: "ایتالیایی", en: "Italian", native: "Italiano", flag: "🇮🇹", rtl: false, script: "latin", m2m: "it", deepl: "IT", azure: "it", google: "it", amazon: "it", expansion: 1.3 },
  { code: "tr", fa: "ترکی استانبولی", en: "Turkish", native: "Türkçe", flag: "🇹🇷", rtl: false, script: "latin", m2m: "tr", deepl: "TR", azure: "tr", google: "tr", amazon: "tr", expansion: 1.5 },
  { code: "ru", fa: "روسی", en: "Russian", native: "Русский", flag: "🇷🇺", rtl: false, script: "cyrillic", m2m: "ru", deepl: "RU", azure: "ru", google: "ru", amazon: "ru", expansion: 1.8 },
  { code: "zh", fa: "چینی", en: "Chinese", native: "中文", flag: "🇨🇳", rtl: false, script: "han", m2m: "zh", deepl: "ZH-HANS", azure: "zh-Hans", google: "zh-CN", amazon: "zh", expansion: 1.2 },
  { code: "ja", fa: "ژاپنی", en: "Japanese", native: "日本語", flag: "🇯🇵", rtl: false, script: "kana", m2m: "ja", deepl: "JA", azure: "ja", google: "ja", amazon: "ja", expansion: 1.4 },
  { code: "pt", fa: "پرتغالی", en: "Portuguese", native: "Português", flag: "🇵🇹", rtl: false, script: "latin", m2m: "pt", deepl: "PT-BR", azure: "pt", google: "pt", amazon: "pt", expansion: 1.3 },
  { code: "nl", fa: "هلندی", en: "Dutch", native: "Nederlands", flag: "🇳🇱", rtl: false, script: "latin", m2m: "nl", deepl: "NL", azure: "nl", google: "nl", amazon: "nl", expansion: 1.3 },
];

const BY_CODE = new Map(LANGUAGES.map((l) => [l.code, l]));

export function getLanguage(code: string | null | undefined): LanguageInfo | undefined {
  return code ? BY_CODE.get(code) : undefined;
}

export function languageName(code: string | null | undefined, uiLang: string): string {
  const l = getLanguage(code);
  if (!l) return code ?? "?";
  return uiLang === "fa" ? l.fa : l.en;
}

export function isRtl(code: string | null | undefined): boolean {
  return getLanguage(code)?.rtl ?? false;
}

export type MtService = "m2m" | "deepl" | "azure" | "google" | "amazon";

/** Returns the service-specific code, or undefined when the service doesn't support the language. */
export function mtCode(service: MtService, code: string | null | undefined): string | undefined {
  return getLanguage(code)?.[service];
}

/**
 * Lightweight source-language detection: Unicode script first, then stop-word scoring for
 * Latin-script languages. Returns null when there is not enough text.
 */
export function detectLanguage(text: string): string | null {
  const sample = text.slice(0, 20000);
  const letters = sample.replace(/[^\p{L}]/gu, "");
  if (letters.length < 40) return null;
  const count = (re: RegExp) => (letters.match(re) ?? []).length;
  const total = letters.length;
  const arabic = count(/[\u0600-\u06FF]/g);
  const cyr = count(/[\u0400-\u04FF]/g);
  const han = count(/[\u4E00-\u9FFF]/g);
  const kana = count(/[\u3040-\u30FF]/g);
  if (kana / total > 0.05) return "ja";
  if (han / total > 0.3) return "zh";
  if (cyr / total > 0.4) return "ru";
  if (arabic / total > 0.4) {
    const persianOnly = count(/[پچژگ]/g);
    return persianOnly / arabic > 0.004 || /(?:\bو\b.*\bاز\b|\bکه\b|\bاین\b)/.test(sample) ? "fa" : "ar";
  }
  const words = sample.toLowerCase().match(/[\p{L}']+/gu) ?? [];
  const scores: Record<string, number> = {};
  for (const [lang, stop] of Object.entries(STOPWORDS)) {
    let s = 0;
    for (const w of words) if (stop.has(w)) s++;
    scores[lang] = s / Math.max(words.length, 1);
  }
  const best = Object.entries(scores).sort((a, b) => b[1] - a[1])[0];
  return best && best[1] > 0.03 ? best[0] : null;
}

const STOPWORDS: Record<string, Set<string>> = {
  en: new Set("the of and to in is that it was for with as his he she had you not on be at by this are from or have but they which".split(" ")),
  de: new Set("der die das und ist nicht ein eine zu den mit sich von auf für dem des auch es im war er sie als wie aber".split(" ")),
  fr: new Set("le la les de des et est un une que qui dans pour pas sur au avec il elle se ce son en du plus mais ne".split(" ")),
  es: new Set("el la los las de que y en un una es por con no se su para al lo como más pero sus le ya o este".split(" ")),
  it: new Set("il lo la i gli le di che e un una è per con non si da del della in su come più ma al nel sono".split(" ")),
  pt: new Set("o a os as de que e do da em um uma para com não se na no por mais como mas foi ao ele ela são".split(" ")),
  nl: new Set("de het een en van ik te dat die in is niet zijn op aan met als voor had er maar om hij zij ze".split(" ")),
  tr: new Set("ve bir bu da de için ile çok ne o ben sen gibi daha ama var mi mı değil olarak kadar her ki".split(" ")),
};
