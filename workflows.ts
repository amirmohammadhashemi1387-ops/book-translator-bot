/**
 * workflows.ts - Cloudflare Workflow "book-translation": idempotent steps and orchestration.
 *
 * (Merged from several small modules so the project needs only a few files. Each section below is marked with
 *  "=== module: <name> ===" - this is the original module boundary.)
 */
import { NonRetryableError } from "cloudflare:workflows";
import { getConfig, type AppConfig, detectLanguage, getLanguage, isRtl, type Block, type ChunkFile, type DocumentFile, type Env, type JobRow } from "./config";
import { chunkProgress, getJob, getChunk, insertChunkIfAbsent, listChunks, recentSummaries, saveSummary, updateChunk, updateJob, first, logError } from "./database";
import { markTerminal, deliverOutput, type OutputManifest } from "./bot";
import { closePdf, extractPages, openPdf, pageFromMarkdown, type PageContent, partitionBlocks, pdfLabels, getOcrProvider, emptyPageNumbers, verifyPdfOutput, renderBook, detectStructure } from "./pdf";
import { exists, getBytes, getJson, keys, putBytes, putJson, AllProvidersFailedError, AppError, ProviderError, errorCode, makeChunkId, sha256Hex, logger, escapeHtml, titleFromFilename } from "./utils";
import { failedKeyboard, hasKey, t, updateStatusMessage, TelegramClient } from "./telegram";
import { applyTranslation, buildChunks, chunkTokenBudget, flattenBlocks, splitOversizedBlocks, ModelRouter, BookTranslator, type TranslatorJob, selectRelevantGlossary } from "./translation";
import { loadRegistry, type ProviderRegistry, type TranslationContext } from "./providers";
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";

// ============================================================================
// === module: workflows-steps ===
// ============================================================================
export interface RunOptions {
  registry?: ProviderRegistry;
  sleep?: (ms: number) => Promise<void>;
  tg?: TelegramClient;
}

export interface BlockedInfo {
  reason: string;
  detail: string;
}

export const CANCELLED = "CANCELLED";

/* ------------------------------ helpers ------------------------------ */

async function requireJob(env: Env, jobId: string): Promise<JobRow> {
  const job = await getJob(env.DB, jobId);
  if (!job || job.deleted_at) throw new NonRetryableError("JOB_NOT_FOUND: job no longer exists");
  return job;
}

/** Throws a non-retryable CANCELLED error as soon as the user cancelled the job. */
async function activeJob(env: Env, jobId: string): Promise<JobRow> {
  const job = await requireJob(env, jobId);
  if (job.status === "CANCELLED") throw new NonRetryableError(`${CANCELLED}: job was cancelled`);
  return job;
}

async function makeCtx(env: Env, opts: RunOptions) {
  const cfg = getConfig(env);
  const registry = opts.registry ?? (await loadRegistry(env));
  const router = new ModelRouter({ db: env.DB, registry, sleep: opts.sleep });
  const translator = new BookTranslator({ db: env.DB, router, config: cfg });
  const tg = opts.tg ?? new TelegramClient(env.TELEGRAM_BOT_TOKEN);
  return { cfg, registry, router, translator, tg };
}

const asTranslatorJob = (j: JobRow): TranslatorJob => j;

export function pageRanges(pageCount: number, size: number): [number, number][] {
  const out: [number, number][] = [];
  for (let from = 1; from <= pageCount; from += size) out.push([from, Math.min(pageCount, from + size - 1)]);
  return out;
}

async function loadChunk(env: Env, jobId: string, idx: number): Promise<ChunkFile> {
  const cf = await getJson<ChunkFile>(env.BUCKET, keys.chunk(jobId, idx));
  if (!cf) throw new AppError("CHUNK_MISSING", `Chunk ${idx} file is missing`, { retryable: false });
  return cf;
}

/* ------------------------------- steps ------------------------------- */

export async function initStep(env: Env, jobId: string): Promise<{ pages: number; scanned: boolean }> {
  const job = await activeJob(env, jobId);
  const cfg = getConfig(env);
  if (!job.input_r2_key || !(await exists(env.BUCKET, job.input_r2_key))) throw new NonRetryableError("INPUT_MISSING: the uploaded file is no longer available");
  if (!job.target_language || !job.quality_mode) throw new NonRetryableError("INVALID_JOB: missing options");
  if (job.scanned && !getOcrProvider(env, cfg)) throw new NonRetryableError("OCR_REQUIRED: scanned PDF but no OCR provider is configured");
  await updateJob(env.DB, jobId, { status: "EXTRACTING", error_code: null, error_message: null });
  await updateStatusMessage(env, jobId, { force: true });
  return { pages: job.page_count ?? 0, scanned: !!job.scanned };
}

export async function extractRangeStep(env: Env, jobId: string, from: number, to: number): Promise<{ empty: number[] }> {
  const job = await activeJob(env, jobId);
  const key = keys.pages(jobId, from, to);
  const cached = await getJson<PageContent[]>(env.BUCKET, key);
  if (cached) return { empty: emptyPageNumbers(cached) };

  const bytes = await getBytes(env.BUCKET, job.input_r2_key!);
  if (!bytes) throw new NonRetryableError("INPUT_MISSING: the uploaded file is no longer available");
  let pages: PageContent[];
  if (job.scanned) {
    const ocr = getOcrProvider(env, getConfig(env));
    if (!ocr) throw new NonRetryableError("OCR_REQUIRED: OCR provider not configured");
    const numbers = Array.from({ length: to - from + 1 }, (_, i) => from + i);
    try {
      const res = await ocr.recognizePages(bytes, numbers);
      pages = numbers.map((n) => pageFromMarkdown(n, res.find((r) => r.page === n)?.markdown ?? ""));
    } catch (e) {
      if (e instanceof ProviderError && e.permanent) throw new NonRetryableError(`OCR_REQUIRED: OCR provider rejected the request (${e.kind})`);
      throw e;
    }
  } else {
    const pdf = await openPdf(bytes);
    try {
      pages = await extractPages(pdf, from, to);
    } finally {
      await closePdf(pdf);
    }
  }
  await putJson(env.BUCKET, key, pages);
  await updateStatusMessage(env, jobId);
  return { empty: emptyPageNumbers(pages) };
}

export async function analyzeStep(env: Env, jobId: string, ranges: [number, number][], opts: RunOptions): Promise<{ chunks: number; chapters: number; blocks: number }> {
  const job = await activeJob(env, jobId);
  const { cfg, registry } = await makeCtx(env, opts);
  await updateJob(env.DB, jobId, { status: "ANALYZING" });
  await updateStatusMessage(env, jobId, { force: true });

  const existing = await getJson<DocumentFile>(env.BUCKET, keys.document(jobId));
  if (existing && job.total_chunks > 0) return { chunks: job.total_chunks, chapters: existing.chapters.length, blocks: existing.blocks.length };

  const pages: PageContent[] = [];
  for (const [from, to] of ranges) {
    const part = await getJson<PageContent[]>(env.BUCKET, keys.pages(jobId, from, to));
    if (!part) throw new AppError("PAGES_MISSING", `Extracted pages ${from}-${to} missing`);
    pages.push(...part);
  }
  const totalChars = pages.reduce((n, p) => n + p.chars, 0);
  if (totalChars < 200) throw new NonRetryableError("NO_TEXT: no extractable text found in the document");

  let sourceLang = job.source_language;
  if (!sourceLang) {
    sourceLang = detectLanguage(pages.slice(0, 20).flatMap((p) => p.lines.map((l) => l.text)).join(" "));
    if (sourceLang) await updateJob(env.DB, jobId, { source_language: sourceLang, source_language_auto: sourceLang });
  }
  const doc = detectStructure(pages, { sourceRtl: isRtl(sourceLang) });

  const llms = [...registry.providers.values()].filter((p) => p.kind === "llm" && p.config.enabled && p.validateConfiguration().ok).map((p) => p.config);
  const expansion = getLanguage(job.target_language)?.expansion ?? 1.5;
  const budget = chunkTokenBudget(llms, expansion, cfg.maxChunkTokens);
  const blocks = splitOversizedBlocks(doc.blocks, budget, sourceLang ?? undefined);
  const planned = buildChunks(blocks, budget);
  await putJson(env.BUCKET, keys.document(jobId), { ...doc, blocks });

  for (let i = 0; i < planned.length; i += 25) {
    const slice = planned.slice(i, i + 25);
    await Promise.all(
      slice.map(async (c) => {
        const sourceHash = await sha256Hex(flattenBlocks(c.blocks).join("\u0001"));
        const chunkId = await makeChunkId(jobId, c.idx, sourceHash);
        const file: ChunkFile = { idx: c.idx, chunkId, chapter: c.chapter, blocks: c.blocks, translation: null };
        await putJson(env.BUCKET, keys.chunk(jobId, c.idx), file);
        await insertChunkIfAbsent(env.DB, { job_id: jobId, idx: c.idx, chapter_idx: c.chapter, chunk_id: chunkId, source_hash: sourceHash, token_estimate: c.tokenEstimate, r2_key: keys.chunk(jobId, c.idx) });
      }),
    );
  }
  await updateJob(env.DB, jobId, { total_chunks: planned.length, completed_chunks: 0, reviewed_chunks: 0 });
  return { chunks: planned.length, chapters: new Set(planned.map((c) => c.chapter)).size, blocks: blocks.length };
}

export async function memoryStep(env: Env, jobId: string, opts: RunOptions): Promise<{ entries: number }> {
  const job = await activeJob(env, jobId);
  if (job.style_notes !== null) return { entries: 0 }; // already built (idempotent)
  const { cfg, translator } = await makeCtx(env, opts);
  const profile = cfg.profiles[job.quality_mode ?? "FREE"];
  if (!profile.bookMemory) {
    await updateJob(env.DB, jobId, { style_notes: "" });
    return { entries: 0 };
  }
  const doc = await getJson<DocumentFile>(env.BUCKET, keys.document(jobId));
  const { entries, styleNotes } = await translator.buildMemory(asTranslatorJob(job), doc?.blocks ?? []);
  await updateJob(env.DB, jobId, { style_notes: styleNotes ?? "" });
  return { entries };
}

export async function planStep(env: Env, jobId: string): Promise<{ chapters: { chapter: number; idxs: number[] }[] }> {
  const rows = await listChunks(env.DB, jobId);
  const byChapter = new Map<number, number[]>();
  for (const r of rows) byChapter.set(r.chapter_idx, [...(byChapter.get(r.chapter_idx) ?? []), r.idx]);
  return { chapters: [...byChapter.entries()].sort((a, b) => a[0] - b[0]).map(([chapter, idxs]) => ({ chapter, idxs })) };
}

async function buildContext(env: Env, job: JobRow, chunk: ChunkFile, glossaryAll: { source: string; target: string; kind: string }[], bookMemory: boolean): Promise<TranslationContext> {
  const paragraphs = flattenBlocks(chunk.blocks);
  let previous: TranslationContext["previous"] = null;
  if (chunk.idx > 0) {
    const prev = await getJson<ChunkFile>(env.BUCKET, keys.chunk(job.job_id, chunk.idx - 1));
    if (prev?.translation?.length) {
      const src = flattenBlocks(prev.blocks);
      previous = { source: src.at(-1)?.slice(0, 600) ?? "", translation: prev.translation.at(-1)?.slice(0, 600) ?? "" };
    }
  }
  const summaries = bookMemory ? (await recentSummaries(env.DB, job.job_id, chunk.chapter, 3)).map((s) => s.summary) : [];
  return {
    style: job.translation_style ?? "fluent",
    genre: job.genre,
    specialistTopic: job.specialist_topic,
    glossary: selectRelevantGlossary(glossaryAll, paragraphs.join("\n")),
    chapterSummaries: summaries,
    styleNotes: job.style_notes || null,
    previous,
  };
}

/** Translates a batch of chunks. Already-translated chunks are skipped, so re-runs are idempotent. */
export async function translateBatchStep(env: Env, jobId: string, idxs: number[], opts: RunOptions): Promise<{ translated: number; blocked: BlockedInfo | null }> {
  let job = await activeJob(env, jobId);
  const { cfg, translator } = await makeCtx(env, opts);
  if (job.status !== "TRANSLATING") {
    await updateJob(env.DB, jobId, { status: "TRANSLATING" });
    await updateStatusMessage(env, jobId, { force: true });
  }
  const profile = cfg.profiles[job.quality_mode ?? "FREE"];
  const glossary = await translator.glossaryFor(jobId);
  let translated = 0;
  let blocked: BlockedInfo | null = null;

  for (const idx of idxs) {
    const row = await getChunk(env.DB, jobId, idx);
    if (!row || row.status !== "PENDING") continue;
    const chunk = await loadChunk(env, jobId, idx);
    if (chunk.translation) {
      await updateChunk(env.DB, jobId, idx, { status: "TRANSLATED" });
      continue;
    }
    try {
      const ctx = await buildContext(env, job, chunk, glossary, profile.bookMemory);
      const out = await translator.translateParagraphs(asTranslatorJob(job), flattenBlocks(chunk.blocks), ctx);
      await putJson(env.BUCKET, keys.chunk(jobId, idx), { ...chunk, translation: out.paragraphs, provider: out.provider, model: out.model } satisfies ChunkFile);
      await updateChunk(env.DB, jobId, idx, { status: "TRANSLATED", provider: out.provider, model: out.model, attempts: row.attempts + 1 });
      translated++;
    } catch (e) {
      if (e instanceof AllProvidersFailedError) {
        if (e.lastError?.kind === "content_blocked") throw new NonRetryableError(`CONTENT_BLOCKED: chunk ${idx} was blocked by every provider`);
        blocked = { reason: e.reason, detail: e.lastError?.kind ?? e.reason };
        break;
      }
      throw e;
    }
  }
  const p = await chunkProgress(env.DB, jobId);
  await updateJob(env.DB, jobId, { completed_chunks: p.translated });
  job = (await getJob(env.DB, jobId)) ?? job;
  await updateStatusMessage(env, job);
  return { translated, blocked };
}

/** After a chapter is translated, store a short summary so later chapters stay consistent without re-sending the text. */
export async function summaryStep(env: Env, jobId: string, chapter: number, idxs: number[], opts: RunOptions): Promise<{ saved: boolean }> {
  const job = await activeJob(env, jobId);
  const { cfg, translator } = await makeCtx(env, opts);
  if (!cfg.profiles[job.quality_mode ?? "FREE"].bookMemory) return { saved: false };
  const already = await first<{ n: number }>(env.DB, "SELECT COUNT(*) n FROM chapter_summaries WHERE job_id = ? AND chapter_idx = ?", jobId, chapter);
  if (already?.n) return { saved: true };
  const texts: string[] = [];
  for (const idx of idxs) {
    const c = await getJson<ChunkFile>(env.BUCKET, keys.chunk(jobId, idx));
    if (c?.translation) texts.push(...c.translation);
    if (texts.join("\n").length > 6000) break;
  }
  const summary = await translator.summarizeChapter(asTranslatorJob(job), texts);
  if (summary) await saveSummary(env.DB, jobId, chapter, summary);
  return { saved: !!summary };
}

export async function reviewBatchStep(env: Env, jobId: string, idxs: number[], opts: RunOptions): Promise<{ reviewed: number }> {
  let job = await activeJob(env, jobId);
  const { cfg, translator } = await makeCtx(env, opts);
  if (job.status !== "REVIEWING") {
    await updateJob(env.DB, jobId, { status: "REVIEWING" });
    await updateStatusMessage(env, jobId, { force: true });
  }
  const profile = cfg.profiles[job.quality_mode ?? "FREE"];
  const glossary = await translator.glossaryFor(jobId);
  let reviewed = 0;
  for (const idx of idxs) {
    const row = await getChunk(env.DB, jobId, idx);
    if (!row || row.status !== "TRANSLATED") continue;
    const chunk = await loadChunk(env, jobId, idx);
    if (!chunk.translation) continue;
    const ctx = await buildContext(env, job, chunk, glossary, profile.bookMemory);
    const source = flattenBlocks(chunk.blocks);
    const out = await translator.reviewAndImprove(asTranslatorJob(job), source, chunk.translation, ctx, row.provider);
    await putJson(env.BUCKET, keys.chunk(jobId, idx), { ...chunk, translation: out.translation, qualityScore: out.score, issues: out.issues.slice(0, 6) } satisfies ChunkFile);
    await updateChunk(env.DB, jobId, idx, { status: "REVIEWED", quality_score: out.score, qa_issues: out.issues.length, revisions: out.revisions });
    reviewed++;
  }
  const p = await chunkProgress(env.DB, jobId);
  await updateJob(env.DB, jobId, { reviewed_chunks: p.reviewed });
  job = (await getJob(env.DB, jobId)) ?? job;
  await updateStatusMessage(env, job);
  return { reviewed };
}

export async function finalizeReviewStep(env: Env, jobId: string): Promise<{ avg: number | null; low: number }> {
  const p = await chunkProgress(env.DB, jobId);
  const main = await first<{ provider: string | null; model: string | null }>(env.DB, "SELECT provider, model FROM chunks WHERE job_id = ? AND provider IS NOT NULL GROUP BY provider, model ORDER BY COUNT(*) DESC LIMIT 1", jobId);
  await updateJob(env.DB, jobId, {
    avg_quality: p.avg === null ? null : Math.round(p.avg),
    low_quality_chunks: p.low,
    provider_used: main?.provider ?? null,
    model_used: main?.model ?? null,
    reviewed_chunks: p.reviewed,
    completed_chunks: p.translated,
  });
  return { avg: p.avg === null ? null : Math.round(p.avg), low: p.low };
}

/* ----------------------------------- PDF ----------------------------------- */

interface Assembled {
  title: string;
  parts: Block[][];
}

export async function pdfPlanStep(env: Env, jobId: string): Promise<{ parts: number; title: string }> {
  const job = await activeJob(env, jobId);
  const cfg = getConfig(env);
  await updateJob(env.DB, jobId, { status: "GENERATING_PDF" });
  await updateStatusMessage(env, jobId, { force: true });
  const rows = await listChunks(env.DB, jobId);
  const blocks: Block[] = [];
  for (const r of rows) {
    const cf = await loadChunk(env, jobId, r.idx);
    if (!cf.translation) throw new AppError("TRANSLATION_MISSING", `Chunk ${r.idx} has no translation`);
    blocks.push(...applyTranslation(cf.blocks, cf.translation));
  }
  const title = blocks.find((b) => b.kind === "title")?.text || titleFromFilename(job.original_filename) || "Book";
  const parts = partitionBlocks(blocks, cfg.pdfPartMaxChars);
  await putJson(env.BUCKET, "jobs/" + jobId + "/assembled.json", { title, parts } satisfies Assembled);
  return { parts: parts.length, title };
}

export async function pdfPartStep(env: Env, jobId: string, partIdx: number, variant: "professional" | "simple"): Promise<{ key: string; pages: number; warnings: string[] }> {
  const job = await activeJob(env, jobId);
  const cfg = getConfig(env);
  const key = keys.output(jobId, partIdx + 1, variant);
  if (await exists(env.BUCKET, key)) return { key, pages: 0, warnings: [] };
  const assembled = await getJson<Assembled>(env.BUCKET, "jobs/" + jobId + "/assembled.json");
  if (!assembled) throw new AppError("ASSEMBLED_MISSING", "Assembled document missing");
  const target = job.target_language ?? "fa";
  const bytes = await renderBook(env, {
    title: assembled.title,
    blocks: assembled.parts[partIdx] ?? [],
    targetLang: target,
    mode: variant,
    labels: pdfLabels(target),
    part: { index: partIdx + 1, total: assembled.parts.length },
  });
  const check = await verifyPdfOutput(bytes, { targetLang: target, maxBytes: cfg.maxUploadBytes });
  if (!check.ok) {
    const tooLarge = check.problems.some((p) => p.includes("delivery limit"));
    if (tooLarge) throw new NonRetryableError("OUTPUT_TOO_LARGE: generated PDF exceeds the Telegram upload limit");
    throw new AppError("OUTPUT_INVALID", `Generated PDF failed validation: ${check.problems.join("; ")}`, { retryable: true });
  }
  await putBytes(env.BUCKET, key, bytes, "application/pdf");
  return { key, pages: check.pages, warnings: check.warnings };
}

export async function manifestStep(env: Env, jobId: string, files: { key: string; part: number; parts: number; variant: string }[], multiVariant: boolean): Promise<{ files: number }> {
  const job = await activeJob(env, jobId);
  const slug = titleFromFilename(job.original_filename).replace(/[^\p{L}\p{N}_-]+/gu, "_").replace(/^_+|_+$/g, "").slice(0, 50) || "Book";
  const manifest: OutputManifest = {
    files: files.map((f) => ({
      ...f,
      filename: `Translated_${slug}_${job.target_language}${multiVariant && f.variant === "simple" ? "_simple" : ""}${f.parts > 1 ? `_part${f.part}` : ""}.pdf`,
    })),
    summary: { score: job.avg_quality, low: job.low_quality_chunks, model: job.model_used ?? "" },
  };
  const key = "jobs/" + jobId + "/output/manifest.json";
  await putJson(env.BUCKET, key, manifest);
  await updateJob(env.DB, jobId, { output_r2_key: key, output_parts: files.length });
  return { files: files.length };
}

export async function deliverStep(env: Env, jobId: string, opts: RunOptions): Promise<void> {
  const job = await activeJob(env, jobId);
  const tg = opts.tg ?? new TelegramClient(env.TELEGRAM_BOT_TOKEN);
  await updateJob(env.DB, jobId, { status: "UPLOADING" });
  await updateStatusMessage(env, jobId, { force: true }, tg);
  try {
    await deliverOutput(env, (await getJob(env.DB, jobId)) ?? job, tg);
  } catch (e) {
    if (e instanceof AppError && e.code === "OUTPUT_TOO_LARGE") throw new NonRetryableError(`OUTPUT_TOO_LARGE: ${e.message}`);
    throw e;
  }
}

export async function completeStep(env: Env, jobId: string, opts: RunOptions): Promise<void> {
  await markTerminal(env, jobId, "COMPLETED");
  const job = await getJob(env.DB, jobId);
  if (job) await updateStatusMessage(env, job, { force: true, text: undefined }, opts.tg);
}

/* ------------------------------ blocked / failure ------------------------------ */

export async function notifyBlockedStep(env: Env, jobId: string, info: BlockedInfo, opts: RunOptions): Promise<void> {
  const { decisionKeyboard } = await import("./telegram");
  const job = await requireJob(env, jobId);
  await updateJob(env.DB, jobId, { blocked_reason: info.reason });
  const mtAvailable = !job.allow_mt;
  await updateStatusMessage(env, job, { force: true, text: t(job.ui_lang, "decision_title", { reason: escapeHtml(`${info.reason} (${info.detail})`) }), keyboard: decisionKeyboard(jobId, job.ui_lang, mtAvailable) }, opts.tg);
}

export async function cancelStep(env: Env, jobId: string): Promise<void> {
  const job = await getJob(env.DB, jobId);
  if (job && !["COMPLETED", "FAILED", "CANCELLED"].includes(job.status)) await markTerminal(env, jobId, "CANCELLED");
}

export async function clearBlockedStep(env: Env, jobId: string): Promise<void> {
  await updateJob(env.DB, jobId, { blocked_reason: null });
  await updateStatusMessage(env, jobId, { force: true });
}

export async function budgetWarningStep(env: Env, jobId: string, opts: RunOptions): Promise<void> {
  const job = await requireJob(env, jobId);
  if (job.budget_usd > 0 && !job.budget_warned && job.estimated_cost_usd >= job.budget_usd * 0.8) {
    await updateJob(env.DB, jobId, { budget_warned: 1 });
    const tg = opts.tg ?? new TelegramClient(env.TELEGRAM_BOT_TOKEN);
    await tg.sendMessage(job.chat_id, t(job.ui_lang, "budget_warning", { budget: job.budget_usd.toFixed(2) })).catch(() => undefined);
  }
}

/** Extracts `CODE` from `CODE: message` (the convention used for NonRetryableError messages). */
export function codeFromError(e: unknown): string {
  const m = e instanceof Error ? /^([A-Z][A-Z0-9_]+):/.exec(e.message) : null;
  return m?.[1] ?? errorCode(e);
}

export async function failStep(env: Env, jobId: string, code: string, message: string, opts: RunOptions): Promise<void> {
  const job = await getJob(env.DB, jobId);
  if (!job || job.status === "CANCELLED") return;
  await markTerminal(env, jobId, "FAILED", { error_code: code, error_message: message.slice(0, 300) });
  await logError(env.DB, "workflow", code, message, jobId);
  const lang = job.ui_lang;
  const reason = hasKey(lang, `reason_${code}`) ? t(lang, `reason_${code}`) : t(lang, "reason_default", { code });
  const retryable = !["OCR_REQUIRED", "NO_TEXT", "INPUT_MISSING", "JOB_NOT_FOUND", "OUTPUT_TOO_LARGE"].includes(code);
  await updateStatusMessage(env, (await getJob(env.DB, jobId)) ?? job, { force: true, text: t(lang, "failed", { name: escapeHtml(job.original_filename), reason }), keyboard: failedKeyboard(jobId, lang, retryable) }, opts.tg);
  logger.error("job failed", { job: jobId, code });
}

export type { AppConfig };

// ============================================================================
// === module: workflows-book-workflow ===
// ============================================================================
export interface BookParams {
  jobId: string;
}

/** Default retry policy for steps: transient failures are retried with exponential backoff. */
const STEP: WorkflowStepConfig = { retries: { limit: 3, delay: "15 seconds", backoff: "exponential" }, timeout: "15 minutes" };
/** Delivery is not idempotent at the Telegram level, so retry sparingly. */
const DELIVERY: WorkflowStepConfig = { retries: { limit: 1, delay: "20 seconds", backoff: "constant" }, timeout: "10 minutes" };
const PDF_STEP: WorkflowStepConfig = { retries: { limit: 2, delay: "30 seconds", backoff: "exponential" }, timeout: "10 minutes" };

const MAX_BLOCK_CYCLES = 8;

export class BookWorkflow extends WorkflowEntrypoint<Env, BookParams> {
  override async run(event: WorkflowEvent<BookParams>, step: WorkflowStep): Promise<void> {
    await runBookWorkflow(this.env, event.payload.jobId, step);
  }
}

/**
 * The whole book pipeline, expressed as durable steps:
 * init -> extract (page ranges) -> analyze -> memory -> translate (per chapter, batches) -> review -> PDF -> deliver.
 * Only ids / small counters flow through step state; text lives in R2. Every step is idempotent, so a replay or a
 * manual retry resumes from the last completed chunk.
 */
export async function runBookWorkflow(env: Env, jobId: string, step: WorkflowStep, opts: RunOptions = {}): Promise<void> {
  const cfg = getConfig(env);
  try {
    const init = await step.do("init", STEP, () => initStep(env, jobId));

    /* ---- 1. extract text ---- */
    const size = init.scanned ? cfg.ocrPagesPerStep : cfg.extractPagesPerStep;
    const ranges = pageRanges(init.pages, size);
    for (const [from, to] of ranges) await step.do(`extract-${from}-${to}`, STEP, () => extractRangeStep(env, jobId, from, to));

    /* ---- 2. structure, chunks, translation memory ---- */
    await step.do("analyze", STEP, () => analyzeStep(env, jobId, ranges, opts));
    await step.do("memory", STEP, () => memoryStep(env, jobId, opts));
    const plan = await step.do("plan", STEP, () => planStep(env, jobId));

    /* ---- 3. translate chapter by chapter ---- */
    let cycle = 0;
    const handleBlocked = async (blocked: BlockedInfo, name: string): Promise<"retry" | "cancel" | "fail"> => {
      if (blocked.reason === "BUDGET_EXCEEDED") return "fail";
      if (++cycle > MAX_BLOCK_CYCLES) return "fail";
      await step.do(`notify-blocked-${cycle}`, STEP, () => notifyBlockedStep(env, jobId, blocked, opts));
      let choice = "cancel";
      try {
        const ev = await step.waitForEvent<{ choice: string }>(`decision-${cycle}`, { type: "decision", timeout: "12 hours" });
        choice = ev.payload?.choice ?? "cancel";
      } catch {
        return "fail"; // nobody answered in time
      }
      if (choice === "cancel") return "cancel";
      if (choice === "retry") await step.sleep(`backoff-${name}-${cycle}`, blocked.reason === "QUOTA_EXHAUSTED" ? "1 hour" : "15 minutes");
      await step.do(`unblock-${cycle}`, STEP, () => clearBlockedStep(env, jobId));
      return "retry"; // "mt": the user consent was already stored by the Telegram handler
    };

    const batchSize = cfg.chunkBatchSize;
    for (const chapter of plan.chapters) {
      for (let b = 0; b * batchSize < chapter.idxs.length; b++) {
        const idxs = chapter.idxs.slice(b * batchSize, (b + 1) * batchSize);
        for (let attempt = 0; ; attempt++) {
          const res = await step.do(`translate-c${chapter.chapter}-b${b}-a${attempt}`, STEP, () => translateBatchStep(env, jobId, idxs, opts));
          if (!res.blocked) break;
          const decision = await handleBlocked(res.blocked, `t${chapter.chapter}-${b}`);
          if (decision === "cancel") {
            await step.do("cancel", STEP, () => cancelStep(env, jobId));
            return;
          }
          if (decision === "fail") throw new NonRetryableError(`${res.blocked.reason === "BUDGET_EXCEEDED" ? "BUDGET_EXCEEDED" : "PROVIDERS_UNAVAILABLE"}: ${res.blocked.detail}`);
        }
        await step.do(`budget-c${chapter.chapter}-b${b}`, STEP, () => budgetWarningStep(env, jobId, opts));
      }
      await step.do(`summary-c${chapter.chapter}`, STEP, () => summaryStep(env, jobId, chapter.chapter, chapter.idxs, opts));
    }

    /* ---- 4. quality control ---- */
    const all = plan.chapters.flatMap((c) => c.idxs);
    for (let b = 0; b * batchSize < all.length; b++) {
      const idxs = all.slice(b * batchSize, (b + 1) * batchSize);
      await step.do(`review-b${b}`, STEP, () => reviewBatchStep(env, jobId, idxs, opts));
    }
    await step.do("review-finalize", STEP, () => finalizeReviewStep(env, jobId));

    /* ---- 5. PDF generation ---- */
    const pdfPlan = await step.do("pdf-plan", STEP, () => pdfPlanStep(env, jobId));
    const job = await step.do("read-output-mode", STEP, async () => {
      const j = await getJob(env.DB, jobId);
      return { mode: j?.output_mode ?? "professional" };
    });
    const variants: ("professional" | "simple")[] = job.mode === "both" ? ["professional", "simple"] : [job.mode === "simple" ? "simple" : "professional"];
    const files: { key: string; part: number; parts: number; variant: string }[] = [];
    for (const variant of variants) {
      for (let p = 0; p < pdfPlan.parts; p++) {
        const out = await step.do(`pdf-${variant}-part${p + 1}`, PDF_STEP, () => pdfPartStep(env, jobId, p, variant));
        files.push({ key: out.key, part: p + 1, parts: pdfPlan.parts, variant });
      }
    }
    await step.do("manifest", STEP, () => manifestStep(env, jobId, files, variants.length > 1));

    /* ---- 6. deliver ---- */
    await step.do("deliver", DELIVERY, () => deliverStep(env, jobId, opts));
    await step.do("complete", STEP, () => completeStep(env, jobId, opts));
  } catch (e) {
    const code = codeFromError(e);
    if (code === CANCELLED) {
      logger.info("workflow stopped: job cancelled", { job: jobId });
      return;
    }
    const message = e instanceof Error ? e.message : String(e);
    logger.error("workflow failed", { job: jobId, code });
    await step.do("fail", { retries: { limit: 2, delay: "5 seconds" }, timeout: "2 minutes" }, () => failStep(env, jobId, code, message, opts));
  }
}
