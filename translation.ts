/**
 * translation.ts - Chunker, quality checker, translation memory, model router, translator and benchmark.
 *
 * (Merged from several small modules so the project needs only a few files. Each section below is marked with
 *  "=== module: <name> ===" - this is the original module boundary.)
 */
import { type Block, getLanguage, type CostMode, type ProviderConfigRow, type ProviderId, type TranslationStyle, type AppConfig, type ProfileSettings, type JobRow } from "./config";
import { estimateTokens, splitSentences, extractNumbers, expectedScript, normalizePersian, scriptRatio, AllProvidersFailedError, ProviderError, type RouteFailureReason, logger, defaultSleep, withRetry } from "./utils";
import { type GlossaryEntry, type ProviderRegistry, type TranslationProvider, AUX_SYSTEM, REVIEW_SYSTEM, buildGlossaryPrompt, buildReviewPrompt, buildRevisePrompt, buildStyleNotesPrompt, buildSummaryPrompt, buildSystemPrompt, buildTranslateUserPrompt, parseJsonLoose, parseTaggedParagraphs, type TranslationContext, isLlm, JUDGE_SYSTEM, buildJudgePrompt, type LlmProvider } from "./providers";
import { addUsage, getBenchmarkAggregate, getProviderStats, getTodayUsage, recordUsage, updateProviderConfig, type BenchmarkAggregate, first, listTm, upsertTm, insertBenchmark, type BenchmarkInsert } from "./database";
import { consume, parseTermLines, looksLikeInjection } from "./security";

// ============================================================================
// === module: translation-chunker ===
// ============================================================================
/** Paragraph-like strings of a block, in order (the unit sent to translators). */
export function flattenBlock(b: Block): string[] {
  if (b.kind === "table") return (b.rows ?? []).flat();
  return [b.text ?? ""];
}

export function flattenBlocks(blocks: Block[]): string[] {
  return blocks.flatMap(flattenBlock);
}

/** Rebuilds blocks with translated text. `translation` must have flattenBlocks(blocks).length entries. */
export function applyTranslation(blocks: Block[], translation: string[]): Block[] {
  let i = 0;
  return blocks.map((b) => {
    if (b.kind === "table") {
      const rows = (b.rows ?? []).map((r) => r.map(() => translation[i++] ?? ""));
      return { ...b, rows };
    }
    return { ...b, text: translation[i++] ?? "" };
  });
}

/** Splits an oversized paragraph on sentence boundaries into `cont` continuation blocks (never mid-sentence). */
export function splitOversizedBlocks(blocks: Block[], maxTokens: number, lang?: string): Block[] {
  const out: Block[] = [];
  for (const b of blocks) {
    if (b.kind !== "paragraph" || !b.text || estimateTokens(b.text) <= maxTokens) {
      out.push(b);
      continue;
    }
    let cur = "";
    let first = true;
    const emit = () => {
      if (!cur) return;
      out.push({ ...b, text: cur, cont: first ? b.cont : true });
      first = false;
      cur = "";
    };
    for (const s of splitSentences(b.text, lang)) {
      if (cur && estimateTokens(cur + " " + s) > maxTokens) emit();
      cur = cur ? `${cur} ${s}` : s;
    }
    emit();
  }
  return out.map((b, i) => ({ ...b, id: i }));
}

export interface PlannedChunk {
  idx: number;
  chapter: number;
  blocks: Block[];
  tokenEstimate: number;
}

/**
 * Groups blocks into chunks of at most `maxTokens`, never crossing chapter boundaries and never separating
 * a heading from the paragraph that follows it.
 */
export function buildChunks(blocks: Block[], maxTokens: number): PlannedChunk[] {
  const chunks: PlannedChunk[] = [];
  let cur: Block[] = [];
  let tokens = 0;
  let chapter = blocks[0]?.chapter ?? 0;

  const flush = (carry: Block[] = []) => {
    if (cur.length) chunks.push({ idx: chunks.length, chapter, blocks: cur, tokenEstimate: tokens });
    cur = carry;
    tokens = carry.reduce((n, b) => n + estimateTokens(flattenBlock(b).join("\n")), 0);
  };

  for (const b of blocks) {
    const t = estimateTokens(flattenBlock(b).join("\n")) + 6;
    if (b.chapter !== chapter) {
      flush();
      chapter = b.chapter;
    }
    if (cur.length && tokens + t > maxTokens) {
      // keep trailing headings with what follows
      const carry: Block[] = [];
      while (cur.length > 1 && (cur[cur.length - 1]!.kind === "heading" || cur[cur.length - 1]!.kind === "title")) carry.unshift(cur.pop()!);
      tokens = cur.reduce((n, x) => n + estimateTokens(flattenBlock(x).join("\n")) + 6, 0);
      flush(carry);
    }
    cur.push(b);
    tokens += t;
  }
  flush();
  return chunks;
}

/** Input-token budget per chunk: limited by every enabled LLM's context window and output cap (after language expansion). */
export function chunkTokenBudget(
  llms: { context_window: number; max_output_tokens: number }[],
  expansion: number,
  cap: number,
): number {
  let budget = cap;
  for (const p of llms) {
    budget = Math.min(budget, Math.floor(p.context_window * 0.25), Math.floor(p.max_output_tokens / Math.max(expansion, 1) / 1.5));
  }
  return Math.max(300, budget);
}

// ============================================================================
// === module: translation-quality-checker ===
// ============================================================================
export interface QaIssue {
  paragraph?: number;
  type: string;
  comment: string;
  severity: "minor" | "major";
}

export interface DeterministicResult {
  /** 0-100 (100 = no issue found by the rule-based checks). */
  score: number;
  issues: QaIssue[];
  normalized: string[];
}

const PREAMBLE = /^\s*(?:here(?:'s| is) (?:the|your) translation|sure[,!]|certainly[,!]|translation\s*:|ترجمه\s*:|البتة|voici la traduction)/i;

/** Safe automatic clean-up applied to every provider output. */
export function normalizeTranslation(translation: string[], targetLang: string): string[] {
  return translation.map((t) => {
    let s = t.replace(/^\s*```[a-z]*\s*|\s*```\s*$/gi, "").replace(/[ \t]+\n/g, "\n").trim();
    if (targetLang === "fa") s = normalizePersian(s);
    return s;
  });
}

function ratioBounds(source: string | null, target: string): [number, number] {
  const ts = getLanguage(target)?.script;
  const ss = source ? getLanguage(source)?.script : undefined;
  if (ts === "han" || ts === "kana") return [0.1, 1.3];
  if (ss === "han" || ss === "kana") return [0.8, 9];
  return [0.35, 2.8];
}

export function deterministicChecks(
  source: string[],
  translation: string[],
  opts: { sourceLang: string | null; targetLang: string; glossary?: GlossaryEntry[] },
): DeterministicResult {
  const issues: QaIssue[] = [];
  const normalized = normalizeTranslation(translation, opts.targetLang);
  if (source.length !== normalized.length) {
    issues.push({ type: "structure", comment: `Paragraph count mismatch (${source.length} vs ${normalized.length})`, severity: "major" });
  }
  const [lo, hi] = ratioBounds(opts.sourceLang, opts.targetLang);
  const tScript = expectedScript(opts.targetLang);
  const sameScript = opts.sourceLang ? getLanguage(opts.sourceLang)?.script === tScript : false;

  source.forEach((src, i) => {
    const tr = normalized[i] ?? "";
    const n = i + 1;
    const s = src.trim();
    if (!s) return;
    if (!tr) {
      issues.push({ paragraph: n, type: "omission", comment: "Paragraph is empty in the translation", severity: "major" });
      return;
    }
    const ratio = tr.length / s.length;
    if (s.length > 80 && ratio < lo) issues.push({ paragraph: n, type: "omission", comment: `Translation is suspiciously short (ratio ${ratio.toFixed(2)})`, severity: "major" });
    else if (s.length > 80 && ratio > hi) issues.push({ paragraph: n, type: "addition", comment: `Translation is suspiciously long (ratio ${ratio.toFixed(2)})`, severity: "major" });

    const srcNums = new Set(extractNumbers(s));
    if (srcNums.size) {
      const trNums = new Set(extractNumbers(tr));
      const missing = [...srcNums].filter((x) => !trNums.has(x));
      if (missing.length) issues.push({ paragraph: n, type: "meaning", comment: `Number(s) not preserved: ${missing.slice(0, 5).join(", ")}`, severity: missing.length > 2 || missing.length / srcNums.size > 0.4 ? "major" : "minor" });
    }
    if (s.length > 40) {
      if (!sameScript && scriptRatio(tr, tScript) < 0.5) issues.push({ paragraph: n, type: "untranslated", comment: "Large part of the paragraph is not in the target language", severity: "major" });
      else if (sameScript && tr === s) issues.push({ paragraph: n, type: "untranslated", comment: "Paragraph is identical to the source", severity: "major" });
    }
    if (PREAMBLE.test(tr) && !PREAMBLE.test(s)) issues.push({ paragraph: n, type: "addition", comment: "Translator preamble/commentary detected", severity: "minor" });
    if (/<\/?p[\s>]|```/.test(tr)) issues.push({ paragraph: n, type: "structure", comment: "Leftover markup in translation", severity: "major" });

    let missed = 0;
    for (const g of opts.glossary ?? []) {
      if (missed >= 3) break;
      if (s.toLowerCase().includes(g.source.toLowerCase()) && !tr.toLowerCase().includes(g.target.toLowerCase())) {
        issues.push({ paragraph: n, type: "terminology", comment: `Glossary term "${g.source}" should be rendered as "${g.target}"`, severity: "minor" });
        missed++;
      }
    }
  });

  // Penalty is averaged per paragraph (so long chunks are not punished more than short ones); structural issues
  // that belong to no paragraph count in full. Severe findings are additionally enforced by combineScores().
  const weight = (i: QaIssue) => (i.severity === "major" ? 25 : 6);
  const perParagraph = new Map<number, number>();
  let structural = 0;
  for (const i of issues) {
    if (i.paragraph === undefined) structural += weight(i);
    else perParagraph.set(i.paragraph, Math.min(60, (perParagraph.get(i.paragraph) ?? 0) + weight(i)));
  }
  const paragraphPenalty = [...perParagraph.values()].reduce((a, b) => a + b, 0) / Math.max(source.length, 1);
  return { score: Math.max(0, Math.round(100 - paragraphPenalty - structural)), issues, normalized };
}

export interface CombinedScore {
  score: number;
  needsRevision: boolean;
}

/** LLM opinion is only one input: rule-based checks can veto a "pass". */
export function combineScores(det: DeterministicResult, llmScore: number | null, passScore: number): CombinedScore {
  const hasMajor = det.issues.some((i) => i.severity === "major");
  let score = llmScore === null ? det.score : 0.6 * llmScore + 0.4 * det.score;
  if (hasMajor) score = Math.min(score, 55);
  score = Math.round(score);
  return { score, needsRevision: hasMajor || score < passScore };
}

// ============================================================================
// === module: translation-translation-memory ===
// ============================================================================
const STOP = new Set(
  "The A An And But Or If Then When While As At In On Of For To From By With Without He She It They We You I His Her Its Their Our Your My Mr Mrs Ms Dr This That These Those There Here What Who Whom Which Where Why How Not No Yes So Yet After Before Chapter Part Book Monday Tuesday Wednesday Thursday Friday Saturday Sunday January February March April May June July August September October November December".split(
    " ",
  ),
);

/**
 * Finds likely proper names (capitalised sequences not at a sentence start) occurring >= minCount times.
 * Latin-script only; other scripts rely on the LLM glossary pass.
 */
export function extractNameCandidates(blocks: Block[], minCount = 3, limit = 120): string[] {
  const counts = new Map<string, number>();
  for (const para of flattenBlocks(blocks)) {
    for (const sentence of para.split(/(?<=[.!?…"”»])\s+/)) {
      const tokens = sentence.split(/\s+/);
      let run: string[] = [];
      const flush = () => {
        if (run.length && run.length <= 3) {
          const name = run.join(" ").replace(/['’]s$/, "");
          if (name.length > 2) counts.set(name, (counts.get(name) ?? 0) + 1);
        }
        run = [];
      };
      tokens.forEach((raw, i) => {
        const w = raw.replace(/^[("“«'‘]+|[)"”».,;:!?…'’]+$/g, "");
        const isCap = /^\p{Lu}[\p{L}'’-]+$/u.test(w) && !STOP.has(w);
        if (isCap && i > 0) run.push(w);
        else flush();
      });
      flush();
    }
  }
  return [...counts.entries()]
    .filter(([, n]) => n >= minCount)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([k]) => k);
}

/** Only the glossary entries that actually occur in this text (plus global rules) go to the model. */
export function selectRelevantGlossary(entries: (GlossaryEntry & { kind?: string })[], text: string, max = 60): GlossaryEntry[] {
  const hay = text.toLowerCase();
  const out: GlossaryEntry[] = [];
  for (const e of entries) {
    if (out.length >= max) break;
    if (e.kind === "rule" || hay.includes(e.source.toLowerCase())) out.push({ source: e.source, target: e.target });
  }
  return out;
}

// ============================================================================
// === module: translation-router ===
// ============================================================================
export interface RouteJobInfo {
  job_id?: string;
  source_language: string | null;
  target_language: string;
  translation_style: TranslationStyle | null;
  cost_mode: CostMode;
  allow_mt: boolean;
}

export type RouteRole = "translate" | "review" | "aux";

export interface RouteRequest {
  job: RouteJobInfo;
  role: RouteRole;
  estimatedInputTokens: number;
  estimatedOutputTokens?: number;
  /** Prefer a different provider than this one (independent review) — still usable as last resort. */
  avoidProvider?: ProviderId | null;
  excludeProviders?: ProviderId[];
}

export interface RankedProvider {
  provider: TranslationProvider;
  score: number;
  detail: Record<string, number>;
}

export interface RankResult {
  ranked: RankedProvider[];
  rejected: { id: ProviderId; reason: string }[];
  emptyReason: RouteFailureReason;
}

/** Quality priors used until the internal benchmark has produced data for a provider/model. */
export const QUALITY_PRIOR: Record<ProviderId, number> = {
  gemini: 80,
  mistral: 72,
  groq: 70,
  "openai-compatible": 62,
  "cloudflare-ai": 60,
  openrouter: 55,
  deepl: 68,
  azure: 62,
  "google-translate": 63,
  "amazon-translate": 58,
  "cloudflare-mt": 48,
};

const STYLE_WEIGHTS: Record<TranslationStyle, Partial<Record<keyof BenchmarkAggregate, number>>> = {
  literary: { tone: 0.3, fluency: 0.3, semantic: 0.2, completeness: 0.2 },
  fluent: { fluency: 0.4, semantic: 0.3, grammar: 0.2, completeness: 0.1 },
  faithful: { semantic: 0.4, completeness: 0.35, terminology: 0.15, grammar: 0.1 },
  academic: { terminology: 0.3, semantic: 0.35, completeness: 0.2, grammar: 0.15 },
  specialist: { terminology: 0.3, semantic: 0.35, completeness: 0.2, grammar: 0.15 },
  formal: { semantic: 0.35, terminology: 0.25, completeness: 0.25, grammar: 0.15 },
};

/** Benchmark metrics weighted for the requested translation style (null metrics are skipped and weights renormalised). */
export function styleQuality(agg: BenchmarkAggregate | null, style: TranslationStyle | null, prior: number): number {
  if (!agg) return prior;
  const weights = STYLE_WEIGHTS[style ?? "fluent"];
  let sum = 0;
  let wsum = 0;
  for (const [k, w] of Object.entries(weights)) {
    const v = agg[k as keyof BenchmarkAggregate];
    if (typeof v === "number") {
      sum += v * (w as number);
      wsum += w as number;
    }
  }
  const measured = wsum > 0 ? sum / wsum : (agg.overall ?? prior);
  // blend with the prior while the sample count is small
  const trust = Math.min(1, agg.samples / 6);
  return measured * trust + prior * (1 - trust);
}

const WEIGHTS: Record<CostMode, { quality: number; reliability: number; speed: number; cost: number; priority: number; quota: number; context: number }> = {
  FREE: { quality: 0.4, reliability: 0.2, speed: 0.05, cost: 0, priority: 0.15, quota: 0.15, context: 0.05 },
  ECONOMY: { quality: 0.35, reliability: 0.15, speed: 0.1, cost: 0.25, priority: 0.1, quota: 0.025, context: 0.025 },
  QUALITY: { quality: 0.55, reliability: 0.15, speed: 0.03, cost: 0, priority: 0.15, quota: 0.02, context: 0.1 },
};

export function estimateCostUsd(cfg: ProviderConfigRow, inTokens: number, outTokens: number, mode: CostMode): number {
  if (mode === "FREE") return 0;
  // For MT providers "tokens" are characters and the in-rate is per 1M characters.
  return (inTokens * cfg.cost_in_per_m + outTokens * cfg.cost_out_per_m) / 1_000_000;
}

export interface ProviderCallResult<T> {
  value: T;
  inputTokens: number;
  outputTokens: number;
  model: string;
}

export interface ExecuteResult<T> {
  value: T;
  provider: TranslationProvider;
  model: string;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
}

export interface RouterDeps {
  db: D1Database;
  registry: ProviderRegistry;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export class ModelRouter {
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(private readonly deps: RouterDeps) {
    this.sleep = deps.sleep ?? defaultSleep;
    this.now = deps.now ?? Date.now;
  }

  get registry(): ProviderRegistry {
    return this.deps.registry;
  }

  /** Ranks eligible providers for a request. Pure policy + a few D1 reads; no provider calls. */
  async rank(req: RouteRequest): Promise<RankResult> {
    const { db, registry } = this.deps;
    const rejected: RankResult["rejected"] = [];
    const ranked: RankedProvider[] = [];
    const mode = req.job.cost_mode;
    let budgetBlocked = false;
    let quotaBlocked = false;

    let budget = 0;
    let spent = 0;
    if (req.job.job_id) {
      const row = await first<{ budget_usd: number; estimated_cost_usd: number }>(db, "SELECT budget_usd, estimated_cost_usd FROM jobs WHERE job_id = ?", req.job.job_id);
      budget = row?.budget_usd ?? 0;
      spent = row?.estimated_cost_usd ?? 0;
    }

    for (const [id, provider] of registry.providers) {
      const cfg = provider.config;
      const reject = (reason: string) => rejected.push({ id, reason });
      if (req.excludeProviders?.includes(id)) { reject("excluded"); continue; }
      if (!cfg.enabled) { reject("disabled"); continue; }
      const v = provider.validateConfiguration();
      if (!v.ok) { reject(`not configured: ${v.problems.join(", ")}`); continue; }
      if (cfg.disabled_until && Date.parse(cfg.disabled_until) > this.now()) { reject("temporarily disabled (circuit breaker)"); continue; }
      if (provider.kind === "mt" && (req.role !== "translate" || !req.job.allow_mt)) { reject("machine translation requires user consent / translate role"); continue; }
      if (!provider.supportsLanguagePair(req.job.source_language, req.job.target_language)) { reject("language pair unsupported"); continue; }
      if (mode === "FREE" && !cfg.is_free) { reject("not a free provider"); continue; }
      if (provider.kind === "llm" && req.estimatedInputTokens + (req.estimatedOutputTokens ?? 0) + 1500 > cfg.context_window) { reject("context window too small"); continue; }

      const usage = await getTodayUsage(db, id);
      if (cfg.daily_request_limit > 0 && (usage?.requests ?? 0) >= cfg.daily_request_limit) {
        quotaBlocked = true;
        reject("daily request limit reached");
        continue;
      }
      if (cfg.daily_token_limit > 0 && (usage?.input_tokens ?? 0) + (usage?.output_tokens ?? 0) >= cfg.daily_token_limit) {
        quotaBlocked = true;
        reject("daily token limit reached");
        continue;
      }

      const outTok = req.estimatedOutputTokens ?? Math.ceil(req.estimatedInputTokens * 1.4);
      const estCost = estimateCostUsd(cfg, req.estimatedInputTokens, outTok, mode);
      if (mode !== "FREE" && budget > 0 && spent + estCost > budget) {
        budgetBlocked = true;
        reject("job budget would be exceeded");
        continue;
      }

      const [agg, stats] = await Promise.all([getBenchmarkAggregate(db, id, cfg.model, req.job.target_language), getProviderStats(db, id)]);
      const quality = styleQuality(agg, req.job.translation_style, QUALITY_PRIOR[id]);
      const reliability = cfg.health_status === "down" ? 25 : cfg.health_status === "degraded" ? 55 : stats.requests >= 5 ? 100 * (1 - stats.errorRate) : 80;
      const speed = stats.avgLatencyMs > 0 ? Math.max(20, Math.min(100, 100 - stats.avgLatencyMs / 300)) : 60;
      const costScore = 100 / (1 + estCost * 60);
      const priority = Math.max(0, Math.min(100, 100 - cfg.priority));
      const quota = cfg.daily_request_limit > 0 ? Math.min(100, ((cfg.daily_request_limit - (usage?.requests ?? 0)) / cfg.daily_request_limit) * 100) : 85;
      const context = provider.kind === "llm" ? Math.min(100, cfg.context_window / 2000) : 60;
      const w = WEIGHTS[mode];
      let score = quality * w.quality + reliability * w.reliability + speed * w.speed + costScore * w.cost + priority * w.priority + quota * w.quota + context * w.context;
      if (req.avoidProvider && id === req.avoidProvider) score -= 25;
      ranked.push({ provider, score, detail: { quality, reliability, speed, costScore, priority, quota, estCost } });
    }

    ranked.sort((a, b) => b.score - a.score);
    const emptyReason: RouteFailureReason = budgetBlocked ? "BUDGET_EXCEEDED" : quotaBlocked ? "QUOTA_EXHAUSTED" : "NO_PROVIDERS";
    return { ranked, rejected, emptyReason };
  }

  /** Waits for (or fails fast on) the provider's per-minute request limit. */
  private async rpmGate(cfg: ProviderConfigRow): Promise<void> {
    if (cfg.rpm_limit <= 0) return;
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await consume(this.deps.db, `prov:${cfg.provider_id}`, cfg.rpm_limit, 60, this.now());
      if (r.allowed) return;
      if (r.retryAfterSec > 20 || attempt === 1) throw new ProviderError(cfg.provider_id, "rate_limit", "Local RPM limit reached", 429, r.retryAfterSec * 1000);
      await this.sleep(r.retryAfterSec * 1000 + 250);
    }
  }

  /**
   * Runs `fn` on the best provider; retries transient errors with exponential backoff, then fails over to the next
   * provider. Permanent errors (bad API key, unknown model) are never retried and disable the provider for a while.
   */
  async execute<T>(req: RouteRequest, fn: (p: TranslationProvider) => Promise<ProviderCallResult<T>>): Promise<ExecuteResult<T>> {
    const { db } = this.deps;
    const { ranked, emptyReason } = await this.rank(req);
    if (!ranked.length) throw new AllProvidersFailedError(emptyReason, `No eligible provider (${emptyReason})`);

    let lastError: ProviderError | undefined;
    for (const { provider } of ranked) {
      const cfg = provider.config;
      try {
        const { out, latency } = await withRetry(
          async () => {
            await this.rpmGate(cfg);
            const t0 = this.now();
            try {
              return { out: await fn(provider), latency: this.now() - t0 };
            } catch (e) {
              await recordUsage(db, { providerId: cfg.provider_id, inputTokens: 0, outputTokens: 0, costUsd: 0, latencyMs: this.now() - t0, ok: false, rateLimited: e instanceof ProviderError && e.kind === "rate_limit" });
              throw e;
            }
          },
          {
            retries: cfg.max_retries,
            baseMs: 1000,
            maxMs: 30_000,
            sleep: this.sleep,
            shouldRetry: (e) => e instanceof ProviderError && e.transient && !(e.kind === "rate_limit" && (e.retryAfterMs ?? 0) > 60_000),
            retryAfterMs: (e) => (e instanceof ProviderError ? e.retryAfterMs : undefined),
            onRetry: (e, attempt, delay) => logger.warn("provider retry", { provider: cfg.provider_id, attempt, delay, kind: e instanceof ProviderError ? e.kind : "unknown" }),
          },
        );
        const cost = estimateCostUsd(cfg, out.inputTokens, out.outputTokens, req.job.cost_mode);
        await recordUsage(db, { providerId: cfg.provider_id, inputTokens: out.inputTokens, outputTokens: out.outputTokens, costUsd: cost, latencyMs: latency, ok: true });
        if (req.job.job_id) await addUsage(db, req.job.job_id, out.inputTokens, out.outputTokens, cost);
        if (cfg.consecutive_failures > 0 || cfg.health_status !== "healthy") {
          cfg.consecutive_failures = 0;
          cfg.health_status = "healthy";
          await updateProviderConfig(db, cfg.provider_id, { consecutive_failures: 0, health_status: "healthy", disabled_until: null });
        }
        return { value: out.value, provider, model: out.model, costUsd: cost, inputTokens: out.inputTokens, outputTokens: out.outputTokens };
      } catch (e) {
        if (!(e instanceof ProviderError)) throw e;
        lastError = e;
        await this.penalize(cfg, e);
        logger.warn("provider failed, failing over", { provider: cfg.provider_id, kind: e.kind, status: e.status });
      }
    }
    throw new AllProvidersFailedError("ALL_FAILED", "All providers failed", lastError);
  }

  /** Circuit breaker. Content-related errors do not count against provider health. */
  private async penalize(cfg: ProviderConfigRow, e: ProviderError): Promise<void> {
    const { db } = this.deps;
    if (e.kind === "content_blocked" || e.kind === "truncated" || e.kind === "unsupported") return;
    if (e.permanent) {
      const until = new Date(this.now() + (e.kind === "auth" ? 6 * 3600_000 : 3600_000)).toISOString();
      cfg.disabled_until = until;
      cfg.health_status = "down";
      await updateProviderConfig(db, cfg.provider_id, { disabled_until: until, health_status: "down" });
      return;
    }
    cfg.consecutive_failures += 1;
    const patch: Record<string, unknown> = { consecutive_failures: cfg.consecutive_failures };
    if (cfg.consecutive_failures >= 5) {
      cfg.disabled_until = new Date(this.now() + 10 * 60_000).toISOString();
      cfg.health_status = "down";
      patch.disabled_until = cfg.disabled_until;
      patch.health_status = "down";
    } else if (cfg.consecutive_failures >= 2) {
      cfg.health_status = "degraded";
      patch.health_status = "degraded";
    }
    await updateProviderConfig(db, cfg.provider_id, patch);
  }
}

// ============================================================================
// === module: translation-translator ===
// ============================================================================
export type TranslatorJob = Pick<
  JobRow,
  "job_id" | "source_language" | "target_language" | "translation_style" | "genre" | "quality_mode" | "cost_mode" | "allow_mt" | "specialist_topic" | "style_notes" | "specialist_terms"
>;

export function routeInfo(job: TranslatorJob): RouteJobInfo {
  return {
    job_id: job.job_id,
    source_language: job.source_language,
    target_language: job.target_language ?? "fa",
    translation_style: job.translation_style,
    cost_mode: job.cost_mode ?? "FREE",
    allow_mt: !!job.allow_mt,
  };
}

export interface TranslateOutcome {
  paragraphs: string[];
  provider: string;
  model: string;
}

export interface ReviewOutcome {
  score: number;
  needsRevision: boolean;
  issues: string[];
  reviewer: string | null;
  detIssues: QaIssue[];
  flaggedInjection: boolean;
}

export interface ImproveOutcome {
  translation: string[];
  score: number;
  issues: string[];
  revisions: number;
  reviewer: string | null;
}

interface ReviewJson {
  score: number;
  verdict?: string;
  issues?: { paragraph?: number; type?: string; comment?: string }[];
}

export class BookTranslator {
  constructor(
    private readonly deps: { db: D1Database; router: ModelRouter; config: AppConfig },
  ) {}

  get profileFor(): (job: TranslatorJob) => ProfileSettings {
    return (job) => this.deps.config.profiles[job.quality_mode ?? "FREE"];
  }

  /* ------------------------------ translate ----------------------------- */

  async translateParagraphs(job: TranslatorJob, paragraphs: string[], ctx: TranslationContext, depth = 0): Promise<TranslateOutcome> {
    const target = job.target_language ?? "fa";
    const tokens = estimateTokens(paragraphs.join("\n")) + estimateTokens(JSON.stringify(ctx.glossary)) + 700;
    try {
      const res = await this.deps.router.execute({ job: routeInfo(job), role: "translate", estimatedInputTokens: tokens }, async (p) => {
        const r = await p.translate({ paragraphs, sourceLang: job.source_language, targetLang: target, context: ctx });
        if (r.paragraphs.length !== paragraphs.length) throw new ProviderError(p.id, "invalid_output", "paragraph count mismatch");
        return { value: r.paragraphs, inputTokens: r.inputTokens, outputTokens: r.outputTokens, model: r.model };
      });
      return { paragraphs: normalizeTranslation(res.value, target), provider: res.provider.id, model: res.model };
    } catch (e) {
      const kind = e instanceof AllProvidersFailedError ? e.lastError?.kind : undefined;
      // Output too long / malformed / blocked: isolate the problem by translating smaller pieces.
      if (e instanceof AllProvidersFailedError && depth < 4 && paragraphs.length > 1 && (kind === "truncated" || kind === "invalid_output" || kind === "content_blocked")) {
        const mid = Math.ceil(paragraphs.length / 2);
        const a = await this.translateParagraphs(job, paragraphs.slice(0, mid), ctx, depth + 1);
        const b = await this.translateParagraphs(job, paragraphs.slice(mid), { ...ctx, previous: { source: paragraphs[mid - 1] ?? "", translation: a.paragraphs.at(-1) ?? "" } }, depth + 1);
        return { paragraphs: [...a.paragraphs, ...b.paragraphs], provider: b.provider, model: b.model };
      }
      throw e;
    }
  }

  /* ------------------------------- review ------------------------------- */

  async review(job: TranslatorJob, source: string[], translation: string[], ctx: TranslationContext, translatorId: string | null): Promise<ReviewOutcome> {
    const profile = this.profileFor(job);
    const target = job.target_language ?? "fa";
    const det = deterministicChecks(source, translation, { sourceLang: job.source_language, targetLang: target, glossary: ctx.glossary });
    let llmScore: number | null = null;
    let reviewer: string | null = null;
    const llmIssues: string[] = [];

    if (profile.llmReview) {
      try {
        const tokens = estimateTokens(source.join("\n")) + estimateTokens(translation.join("\n")) + 800;
        const res = await this.deps.router.execute(
          { job: routeInfo(job), role: "review", estimatedInputTokens: tokens, estimatedOutputTokens: 500, avoidProvider: profile.independentReviewer ? (translatorId as never) : null },
          async (p) => {
            if (!isLlm(p)) throw new ProviderError(p.id, "unsupported", "reviewer must be an LLM");
            const r = await p.complete({ system: REVIEW_SYSTEM, user: buildReviewPrompt(source, det.normalized, job.source_language, target, ctx), maxOutputTokens: 1200, temperature: 0, json: true });
            if (r.finishReason === "blocked") throw new ProviderError(p.id, "content_blocked", "review blocked");
            const parsed = parseJsonLoose<ReviewJson>(r.text);
            if (!parsed || typeof parsed.score !== "number") throw new ProviderError(p.id, "invalid_output", "review JSON invalid");
            return { value: parsed, inputTokens: r.inputTokens, outputTokens: r.outputTokens, model: r.model };
          },
        );
        llmScore = Math.max(0, Math.min(100, res.value.score));
        reviewer = res.provider.id;
        for (const i of res.value.issues ?? []) if (i.comment) llmIssues.push(`${i.paragraph ? `Paragraph ${i.paragraph}: ` : ""}[${i.type ?? "issue"}] ${i.comment}`);
      } catch (e) {
        if (!(e instanceof AllProvidersFailedError)) throw e;
        logger.warn("independent review unavailable", { job: job.job_id, reason: e.reason });
      }
    }
    const combined = combineScores(det, llmScore, profile.passScore);
    // An explicit "revise" verdict with serious findings also triggers a revision pass.
    const needsRevision = combined.needsRevision || (llmIssues.length >= 3 && llmScore !== null && llmScore < profile.passScore + 10);
    return {
      score: combined.score,
      needsRevision,
      issues: [...det.issues.map((i) => `${i.paragraph ? `Paragraph ${i.paragraph}: ` : ""}[${i.type}] ${i.comment}`), ...llmIssues].slice(0, 12),
      reviewer,
      detIssues: det.issues,
      flaggedInjection: source.some(looksLikeInjection),
    };
  }

  async revise(job: TranslatorJob, source: string[], translation: string[], issues: string[], ctx: TranslationContext): Promise<TranslateOutcome> {
    const target = job.target_language ?? "fa";
    const tokens = estimateTokens(source.join("\n")) * 2 + 900;
    const res = await this.deps.router.execute({ job: routeInfo(job), role: "review", estimatedInputTokens: tokens }, async (p) => {
      if (!isLlm(p)) throw new ProviderError(p.id, "unsupported", "revision requires an LLM");
      const r = await p.complete({
        system: buildSystemPrompt(job.source_language, target, ctx),
        user: buildRevisePrompt(source, translation, issues, job.source_language, target, ctx),
        maxOutputTokens: Math.min(p.config.max_output_tokens, Math.ceil(tokens * 1.6)),
        temperature: p.config.temperature ?? undefined,
      });
      if (r.finishReason === "blocked") throw new ProviderError(p.id, "content_blocked", "blocked");
      if (r.finishReason === "length") throw new ProviderError(p.id, "truncated", "truncated");
      return { value: parseTaggedParagraphs(p.id, r.text, source.length), inputTokens: r.inputTokens, outputTokens: r.outputTokens, model: r.model };
    });
    return { paragraphs: normalizeTranslation(res.value, target), provider: res.provider.id, model: res.model };
  }

  /** Review -> (bounded) revise -> re-review. Keeps the best-scoring version. */
  async reviewAndImprove(job: TranslatorJob, source: string[], translation: string[], ctx: TranslationContext, translatorId: string | null): Promise<ImproveOutcome> {
    const profile = this.profileFor(job);
    let current = deterministicChecks(source, translation, { sourceLang: job.source_language, targetLang: job.target_language ?? "fa" }).normalized;
    let outcome = await this.review(job, source, current, ctx, translatorId);
    let revisions = 0;
    while (outcome.needsRevision && revisions < profile.maxRevisions) {
      let revised: TranslateOutcome;
      try {
        revised = await this.revise(job, source, current, outcome.issues, ctx);
      } catch (e) {
        if (e instanceof AllProvidersFailedError) break;
        throw e;
      }
      revisions++;
      const next = await this.review(job, source, revised.paragraphs, ctx, translatorId);
      if (next.score >= outcome.score) {
        current = revised.paragraphs;
        outcome = next;
      } else break;
    }
    return { translation: current, score: outcome.score, issues: outcome.issues, revisions, reviewer: outcome.reviewer };
  }

  /* ------------------------- memory / book context ---------------------- */

  private async aux(job: TranslatorJob, user: string, maxOut: number, json = false): Promise<string | null> {
    try {
      const res = await this.deps.router.execute(
        { job: routeInfo(job), role: "aux", estimatedInputTokens: estimateTokens(user) + 200, estimatedOutputTokens: maxOut },
        async (p: TranslationProvider) => {
          if (!isLlm(p)) throw new ProviderError(p.id, "unsupported", "LLM required");
          const r = await p.complete({ system: AUX_SYSTEM, user, maxOutputTokens: maxOut, temperature: 0.2, json });
          if (r.finishReason === "blocked") throw new ProviderError(p.id, "content_blocked", "blocked");
          return { value: r.text, inputTokens: r.inputTokens, outputTokens: r.outputTokens, model: r.model };
        },
      );
      return res.value;
    } catch (e) {
      if (e instanceof AllProvidersFailedError) {
        logger.warn("auxiliary LLM task skipped", { job: job.job_id, reason: e.reason });
        return null;
      }
      throw e;
    }
  }

  /** Builds the per-book translation memory: user terms, proper-name renderings and author style notes. */
  async buildMemory(job: TranslatorJob, blocks: Block[]): Promise<{ entries: number; styleNotes: string | null }> {
    const target = job.target_language ?? "fa";
    let entries = 0;
    for (const t of parseTermLines(job.specialist_terms ?? "")) {
      await upsertTm(this.deps.db, job.job_id, "term", t.source, t.target, true);
      entries++;
    }
    const candidates = getLanguage(job.source_language)?.script === "latin" || !job.source_language ? extractNameCandidates(blocks) : [];
    for (let i = 0; i < candidates.length; i += 60) {
      const batch = candidates.slice(i, i + 60);
      const text = await this.aux(job, buildGlossaryPrompt(batch, job.source_language, target, job.genre, job.specialist_topic), 2500, true);
      const parsed = text ? parseJsonLoose<{ entries?: { source?: string; target?: string; kind?: string }[] }>(text) : null;
      for (const e of parsed?.entries ?? []) {
        if (!e.source || !e.target || e.source.length > 80 || e.target.length > 120) continue;
        const kind = ["character", "place", "organization"].includes(e.kind ?? "") ? e.kind! : "term";
        await upsertTm(this.deps.db, job.job_id, kind, e.source, e.target, false);
        entries++;
      }
    }
    const sample = flattenBlocks(blocks.filter((b) => b.kind === "paragraph")).slice(0, 6).join("\n\n").slice(0, 2500);
    const notes = sample ? await this.aux(job, buildStyleNotesPrompt(sample), 220) : null;
    return { entries, styleNotes: notes?.trim().slice(0, 600) ?? null };
  }

  async summarizeChapter(job: TranslatorJob, translatedParagraphs: string[]): Promise<string | null> {
    const text = translatedParagraphs.join("\n").slice(0, 6000);
    if (!text.trim()) return null;
    const out = await this.aux(job, buildSummaryPrompt(text, job.target_language ?? "fa"), 300);
    return out?.trim().slice(0, 900) ?? null;
  }

  async glossaryFor(jobId: string): Promise<(GlossaryEntry & { kind: string })[]> {
    const rows = await listTm(this.deps.db, jobId);
    // approved (user-provided / confirmed) entries first
    return rows.sort((a, b) => b.approved - a.approved).map((r) => ({ source: r.source, target: r.target, kind: r.kind }));
  }
}

export { buildTranslateUserPrompt };

// ============================================================================
// === module: translation-benchmark ===
// ============================================================================
export interface BenchmarkSample {
  id: string;
  style: TranslationStyle;
  text: string;
  /** Renderings expected for target "fa" (terminology check). */
  glossaryFa: GlossaryEntry[];
}

/** Original, synthetic samples (no third-party copyrighted text) covering the main translation styles. */
export const BENCHMARK_SAMPLES: BenchmarkSample[] = [
  {
    id: "literary-narration",
    style: "literary",
    text: "The rain had not stopped for three days when Captain Marlowe finally reached the harbour town of Eastmere. The lamps along the quay flickered like tired stars, and somewhere a bell was tolling for no one in particular. He pulled his coat tighter and thought of the letter in his pocket, the one he had been too afraid to open.",
    glossaryFa: [{ source: "Marlowe", target: "مارلو" }, { source: "Eastmere", target: "ایست‌میر" }],
  },
  {
    id: "literary-dialogue",
    style: "literary",
    text: "\"You came,\" said Anna, not looking up from her book. \"I said I would,\" he answered. \"You say many things.\" She turned a page slowly. \"Sit down, Daniel, before the tea gets cold.\"",
    glossaryFa: [{ source: "Anna", target: "آنا" }, { source: "Daniel", target: "دانیال" }],
  },
  {
    id: "fluent-nonfiction",
    style: "fluent",
    text: "Habits are not formed by willpower alone. Research suggests that small, repeated cues in our environment shape most of what we do every day. If you want to change your behaviour, change the room you are standing in before you try to change your mind.",
    glossaryFa: [],
  },
  {
    id: "academic-abstract",
    style: "academic",
    text: "This study examines the relationship between sleep duration and working memory in 240 undergraduate students (mean age 20.4 years). Participants who slept fewer than six hours performed significantly worse on the n-back task (p < 0.01), suggesting that chronic sleep restriction impairs executive function.",
    glossaryFa: [{ source: "working memory", target: "حافظه کاری" }, { source: "executive function", target: "کارکرد اجرایی" }],
  },
  {
    id: "formal-contract",
    style: "formal",
    text: "The Tenant shall pay the monthly rent of 1,200 euros no later than the fifth day of each calendar month. Failure to do so for more than thirty days entitles the Landlord to terminate this Agreement by written notice.",
    glossaryFa: [{ source: "Tenant", target: "مستأجر" }, { source: "Landlord", target: "موجر" }],
  },
  {
    id: "specialist-medical",
    style: "specialist",
    text: "Hypertension is defined as a sustained systolic blood pressure of 140 mmHg or higher, or a diastolic pressure of 90 mmHg or higher. First-line treatment includes ACE inhibitors, calcium channel blockers and thiazide diuretics.",
    glossaryFa: [{ source: "Hypertension", target: "فشار خون بالا" }],
  },
];

type Metrics = BenchmarkInsert["metrics"];

const METRIC_WEIGHTS: Record<Exclude<keyof Metrics, "overall">, number> = {
  semantic: 0.25,
  fluency: 0.2,
  terminology: 0.15,
  tone: 0.1,
  completeness: 0.15,
  grammar: 0.1,
  consistency: 0.05,
};

export function overallScore(m: Metrics): number | undefined {
  let sum = 0;
  let w = 0;
  for (const [k, weight] of Object.entries(METRIC_WEIGHTS)) {
    const v = m[k as keyof Metrics];
    if (typeof v === "number") {
      sum += v * weight;
      w += weight;
    }
  }
  return w > 0 ? Math.round((sum / w) * 10) / 10 : undefined;
}

const clamp = (n: number) => Math.max(0, Math.min(100, n));

/** Rule-based metrics (the model's own opinion is never the only signal). */
export function ruleMetrics(sample: BenchmarkSample, output: string, target: string): Metrics {
  const det = deterministicChecks([sample.text], [output], { sourceLang: "en", targetLang: target });
  const m: Metrics = { completeness: det.score };
  if (target === "fa") {
    const gl = sample.glossaryFa;
    if (gl.length) {
      const hits = gl.filter((g) => output.includes(g.target)).length;
      m.terminology = (hits / gl.length) * 100;
      m.consistency = m.terminology;
    }
    const arabicLetters = (output.match(/[يك]/g) ?? []).length; // raw output, before normalisation
    const latin = (output.match(/[A-Za-z]/g) ?? []).length / Math.max(output.length, 1);
    m.grammar = clamp(100 - arabicLetters * 5 - (latin > 0.15 ? 25 : 0));
  }
  return m;
}

function pickJudge(registry: ProviderRegistry, excludeId: ProviderId): LlmProvider | null {
  const candidates = [...registry.providers.values()]
    .filter((p): p is LlmProvider => isLlm(p) && p.id !== excludeId && !!p.config.enabled && p.validateConfiguration().ok)
    .sort((a, b) => QUALITY_PRIOR[b.id] - QUALITY_PRIOR[a.id]);
  return candidates[0] ?? null;
}

export interface BenchmarkSummary {
  runId: string;
  providerId: ProviderId;
  model: string;
  judge: ProviderId | null;
  results: { sampleId: string; target: string; overall?: number; error?: string }[];
  average: number | null;
}

/** Runs the internal benchmark for one provider and stores per-sample metrics in D1 (`benchmark_results`). */
export async function runBenchmark(
  deps: { db: D1Database; registry: ProviderRegistry },
  providerId: ProviderId,
  opts: { targets?: string[]; judgeId?: ProviderId; limitSamples?: number } = {},
): Promise<BenchmarkSummary> {
  const provider = deps.registry.providers.get(providerId);
  if (!provider) throw new Error(`Unknown provider: ${providerId}`);
  const v = provider.validateConfiguration();
  if (!v.ok) throw new Error(`Provider not configured: ${v.problems.join(", ")}`);
  const judge = (opts.judgeId ? (deps.registry.providers.get(opts.judgeId) as LlmProvider | undefined) : null) ?? pickJudge(deps.registry, providerId);
  const runId = crypto.randomUUID();
  const model = provider.config.model;
  const summary: BenchmarkSummary = { runId, providerId, model, judge: judge?.id ?? null, results: [], average: null };

  for (const target of opts.targets ?? ["fa"]) {
    for (const sample of BENCHMARK_SAMPLES.slice(0, opts.limitSamples ?? BENCHMARK_SAMPLES.length)) {
      if (!provider.supportsLanguagePair("en", target)) continue;
      const t0 = Date.now();
      try {
        const res = await provider.translate({
          paragraphs: [sample.text],
          sourceLang: "en",
          targetLang: target,
          context: { style: sample.style, genre: null, glossary: target === "fa" ? sample.glossaryFa : [], chapterSummaries: [] },
        });
        const latency = Date.now() - t0;
        await recordUsage(deps.db, { providerId, inputTokens: res.inputTokens, outputTokens: res.outputTokens, costUsd: estimateCostUsd(provider.config, res.inputTokens, res.outputTokens, "ECONOMY"), latencyMs: latency, ok: true });
        const rawOutput = res.paragraphs[0] ?? "";
        const output = normalizeTranslation([rawOutput], target)[0] ?? "";
        const metrics = ruleMetrics(sample, rawOutput, target);
        if (judge) {
          try {
            const j = await judge.complete({ system: JUDGE_SYSTEM, user: buildJudgePrompt(sample.text, output, "en", target, sample.style), maxOutputTokens: 300, temperature: 0, json: true });
            const scores = parseJsonLoose<Record<string, number>>(j.text);
            if (scores) {
              for (const k of ["semantic", "fluency", "tone"] as const) if (typeof scores[k] === "number") metrics[k] = clamp(scores[k]!);
              if (typeof scores.grammar === "number") metrics.grammar = metrics.grammar === undefined ? clamp(scores.grammar) : (metrics.grammar + clamp(scores.grammar)) / 2;
              if (typeof scores.completeness === "number") metrics.completeness = ((metrics.completeness ?? 100) + clamp(scores.completeness)) / 2;
            }
          } catch (e) {
            logger.warn("benchmark judge failed", { judge: judge.id, err: (e as Error).message });
          }
        }
        metrics.overall = overallScore(metrics);
        await insertBenchmark(deps.db, { runId, providerId, model, sampleId: sample.id, targetLang: target, style: sample.style, metrics, latencyMs: latency });
        summary.results.push({ sampleId: sample.id, target, overall: metrics.overall });
      } catch (e) {
        const msg = (e as Error).message.slice(0, 200);
        await recordUsage(deps.db, { providerId, inputTokens: 0, outputTokens: 0, costUsd: 0, latencyMs: Date.now() - t0, ok: false });
        await insertBenchmark(deps.db, { runId, providerId, model, sampleId: sample.id, targetLang: target, style: sample.style, metrics: {}, latencyMs: Date.now() - t0, error: msg });
        summary.results.push({ sampleId: sample.id, target, error: msg });
      }
    }
  }
  const ok = summary.results.filter((r) => typeof r.overall === "number");
  summary.average = ok.length ? Math.round((ok.reduce((n, r) => n + (r.overall ?? 0), 0) / ok.length) * 10) / 10 : null;
  return summary;
}
