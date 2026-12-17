/**
 * pdf.ts - PDF pipeline: validation, text extraction, page analysis, structure detection, OCR interface, HTML building, Browser Run rendering, output verification, labels.
 *
 * (Merged from several small modules so the project needs only a few files. Each section below is marked with
 *  "=== module: <name> ===" - this is the original module boundary.)
 */
import { getDocumentProxy } from "unpdf";
import { type AppConfig, detectLanguage, type Block, type DocumentFile, type Env, isRtl, type OutputMode, getLanguage } from "./config";
import { AppError, ProviderError, toBase64, escapeHtml, scriptRatio } from "./utils";
import vazirmatn from "./Vazirmatn-Variable.woff2";

// ============================================================================
// === module: pdf-extractor ===
// ============================================================================
export interface Line {
  text: string;
  /** Column cells (split on large horizontal gaps) — used for table detection. */
  cells: string[];
  x: number;
  /** Baseline distance from the top of the page. */
  y: number;
  size: number;
  width: number;
}

export interface PageContent {
  page: number;
  width: number;
  height: number;
  lines: Line[];
  chars: number;
}

interface RawItem {
  str: string;
  transform: number[];
  width: number;
  height: number;
  hasEOL?: boolean;
}

export type PdfDoc = Awaited<ReturnType<typeof getDocumentProxy>>;

/** Releases pdf.js resources (the runtime object has destroy(); the bundled typings omit it). */
export async function closePdf(pdf: PdfDoc): Promise<void> {
  try {
    await (pdf as unknown as { destroy?: () => Promise<unknown> | void }).destroy?.();
  } catch {
    /* ignore */
  }
}

export async function openPdf(bytes: Uint8Array): Promise<PdfDoc> {
  // pdf.js may transfer/detach the buffer, so always hand it a copy.
  return getDocumentProxy(new Uint8Array(bytes));
}

/** Groups pdf.js text items (in stream order) into visual lines. */
export function groupItems(items: RawItem[], pageHeight: number): Line[] {
  interface Acc {
    parts: { str: string; x: number; w: number }[];
    y: number;
    size: number;
  }
  const accs: Acc[] = [];
  let cur: Acc | null = null;
  for (const it of items) {
    if (typeof it.str !== "string") continue;
    const size = Math.abs(it.transform[3] ?? 0) || it.height || 0;
    const x = it.transform[4] ?? 0;
    const y = pageHeight - (it.transform[5] ?? 0);
    if (it.str.trim() === "" && !it.hasEOL) {
      if (cur && it.str.length) cur.parts.push({ str: " ", x, w: it.width });
      continue;
    }
    if (!cur || Math.abs(y - cur.y) > 0.5 * Math.max(size, cur.size, 1)) {
      cur = { parts: [], y, size };
      accs.push(cur);
    }
    cur.parts.push({ str: it.str, x, w: it.width });
    cur.size = Math.max(cur.size, size);
    if (it.hasEOL) cur = null;
  }

  const lines: Line[] = [];
  for (const a of accs) {
    let text = "";
    const cells: string[] = [];
    let cell = "";
    let prev: { x: number; w: number } | null = null;
    let minX = Infinity;
    let maxX = -Infinity;
    for (const p of a.parts) {
      if (p.str === "") continue;
      minX = Math.min(minX, p.x);
      maxX = Math.max(maxX, p.x + p.w);
      if (prev) {
        const gap = p.x >= prev.x ? p.x - (prev.x + prev.w) : prev.x - (p.x + p.w);
        if (gap > a.size * 1.5) {
          cells.push(cell.trim());
          cell = "";
          text += " ";
        } else if (gap > a.size * 0.18 && !/\s$/.test(text) && !/^\s/.test(p.str)) {
          text += " ";
          cell += " ";
        }
      }
      text += p.str;
      cell += p.str;
      prev = { x: p.x, w: p.w };
    }
    cells.push(cell.trim());
    const clean = text.replace(/\s+/g, " ").trim();
    if (!clean) continue;
    lines.push({ text: clean, cells: cells.filter(Boolean), x: minX, y: a.y, size: a.size, width: maxX - minX });
  }
  return lines;
}

export async function extractPages(pdf: PdfDoc, from: number, to: number): Promise<PageContent[]> {
  const out: PageContent[] = [];
  const last = Math.min(to, pdf.numPages);
  for (let p = from; p <= last; p++) {
    const page = await pdf.getPage(p);
    const viewport = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    const lines = groupItems(content.items as unknown as RawItem[], viewport.height);
    out.push({ page: p, width: viewport.width, height: viewport.height, lines, chars: lines.reduce((n, l) => n + l.text.length, 0) });
    page.cleanup();
  }
  return out;
}

/** Builds PageContent from OCR markdown (one Line per paragraph, heading sizes derived from # levels). */
export function pageFromMarkdown(page: number, markdown: string): PageContent {
  const base = 12;
  const lines: Line[] = [];
  let y = 60;
  for (const raw of markdown.split(/\n{2,}/)) {
    const para = raw.trim();
    if (!para || /^!\[.*\]\(.*\)$/.test(para)) continue;
    const m = para.match(/^(#{1,3})\s+(.*)$/s);
    const size = m ? (m[1]!.length === 1 ? base * 2 : m[1]!.length === 2 ? base * 1.6 : base * 1.3) : base;
    const text = (m ? m[2]! : para).replace(/[*_`]+/g, "").replace(/\s*\n\s*/g, " ").trim();
    if (!text) continue;
    y += size + 22;
    lines.push({ text, cells: [text], x: 60, y, size, width: 400 });
  }
  return { page, width: 595, height: 842, lines, chars: lines.reduce((n, l) => n + l.text.length, 0) };
}

// ============================================================================
// === module: pdf-validator ===
// ============================================================================
/** Real PDF signature: `%PDF-` within the first 1024 bytes. File extension / MIME type alone are never trusted. */
export function hasPdfSignature(bytes: Uint8Array): boolean {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 1024));
  return head.includes("%PDF-");
}

export function hasEofMarker(bytes: Uint8Array): boolean {
  const tail = new TextDecoder("latin1").decode(bytes.subarray(Math.max(0, bytes.length - 2048)));
  return tail.includes("%%EOF");
}

const ACTIVE_CONTENT = [/\/Launch\b/, /\/JavaScript\b/, /\/JS\s*[(<]/, /\/EmbeddedFile\b/, /\/OpenAction\b[^>]*\/S\s*\/(?:Launch|URI|SubmitForm)/];

/** Heuristic scan of uncompressed object dictionaries. The bot never executes PDF content; this is defence in depth. */
export function findActiveContent(bytes: Uint8Array): string | null {
  const text = new TextDecoder("latin1").decode(bytes);
  for (const re of ACTIVE_CONTENT) if (re.test(text)) return re.source;
  return null;
}

export function validateFilename(name: string | undefined, mime: string | undefined): void {
  const okExt = !!name && /\.pdf$/i.test(name);
  const okMime = !mime || mime === "application/pdf" || mime === "application/octet-stream" || mime === "application/x-pdf";
  if (!okExt || !okMime) throw new AppError("NOT_A_PDF", "Only .pdf files are accepted");
}

export interface PdfValidation {
  pageCount: number;
}

export async function validatePdf(bytes: Uint8Array, cfg: Pick<AppConfig, "maxDownloadBytes" | "maxPages" | "rejectActiveContent">): Promise<PdfValidation> {
  if (bytes.length === 0) throw new AppError("EMPTY_FILE", "Empty file");
  if (bytes.length > cfg.maxDownloadBytes) throw new AppError("FILE_TOO_LARGE", "File exceeds the size limit");
  if (!hasPdfSignature(bytes)) throw new AppError("NOT_A_PDF", "Missing PDF signature");
  if (!hasEofMarker(bytes)) throw new AppError("PDF_CORRUPT", "Missing %%EOF marker (truncated file?)");
  if (cfg.rejectActiveContent && findActiveContent(bytes)) throw new AppError("PDF_ACTIVE_CONTENT", "PDF contains active content");
  try {
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    const pageCount = pdf.numPages;
    await closePdf(pdf);
    if (pageCount < 1) throw new AppError("PDF_CORRUPT", "No pages");
    if (pageCount > cfg.maxPages) throw new AppError("TOO_MANY_PAGES", `Page count ${pageCount} exceeds ${cfg.maxPages}`);
    return { pageCount };
  } catch (e) {
    if (e instanceof AppError) throw e;
    const name = (e as { name?: string }).name ?? "";
    if (name === "PasswordException") throw new AppError("PDF_ENCRYPTED", "Password-protected PDF");
    throw new AppError("PDF_CORRUPT", `Cannot parse PDF (${name || "error"})`);
  }
}

// ============================================================================
// === module: pdf-page-analyzer ===
// ============================================================================
export const MIN_CHARS_FOR_TEXT_PAGE = 25;

export interface PdfAnalysis {
  pageCount: number;
  sampledPages: number;
  textPages: number;
  scanned: boolean;
  detectedLanguage: string | null;
  sampleText: string;
}

/** Evenly spaced sample of up to `n` pages (1-based). */
export function samplePageNumbers(pageCount: number, n = 8): number[] {
  if (pageCount <= n) return Array.from({ length: pageCount }, (_, i) => i + 1);
  const set = new Set<number>();
  for (let i = 0; i < n; i++) set.add(1 + Math.floor((i * (pageCount - 1)) / (n - 1)));
  return [...set];
}

export function isEmptyPage(p: PageContent): boolean {
  return p.chars < MIN_CHARS_FOR_TEXT_PAGE;
}

/** Quick intake analysis: scanned-vs-text detection and source language, using a small page sample. */
export async function analyzePdf(pdf: PdfDoc): Promise<PdfAnalysis> {
  const numbers = samplePageNumbers(pdf.numPages);
  const pages: PageContent[] = [];
  for (const n of numbers) pages.push(...(await extractPages(pdf, n, n)));
  const textPages = pages.filter((p) => !isEmptyPage(p)).length;
  const sampleText = pages.map((p) => p.lines.map((l) => l.text).join(" ")).join("\n").slice(0, 8000);
  return {
    pageCount: pdf.numPages,
    sampledPages: pages.length,
    textPages,
    // Scanned: most of the sampled pages have (almost) no extractable text.
    scanned: pages.length > 0 && textPages / pages.length < 0.3,
    detectedLanguage: detectLanguage(sampleText),
    sampleText,
  };
}

/** Page numbers (1-based) without extractable text — reported to the user, never guessed. */
export function emptyPageNumbers(pages: PageContent[]): number[] {
  return pages.filter(isEmptyPage).map((p) => p.page);
}

// ============================================================================
// === module: pdf-structure-detector ===
// ============================================================================
const TERMINAL = /[.!?…:;"”»)\]؟۔。！？]$/;
const CHAPTER_RE = /^(?:chapter|part|book|section|prologue|epilogue|introduction|preface|foreword|appendix|contents|capitolo|kapitel|chapitre|capítulo|глава|часть|فصل|بخش|第.{1,4}[章节部])\b/i;
const LIST_RE = /^(?:[\u2022\u25CF\u25AA\-–*]|\(?\d{1,3}[.)]|\(?[a-z][.)])\s+/;
const FOOTNOTE_START = /^(?:\d{1,3}|[*†‡§])[\s.)]/;

export interface DetectOptions {
  /** Target-independent hint: source text is right-to-left (disables indent-based paragraph rule). */
  sourceRtl?: boolean;
  /** Fallback pseudo-chapter length in pages when no headings are found. */
  fallbackChapterPages?: number;
}

function modeSize(pages: PageContent[]): number {
  const hist = new Map<number, number>();
  for (const p of pages)
    for (const l of p.lines) {
      const k = Math.round(l.size * 2) / 2;
      hist.set(k, (hist.get(k) ?? 0) + l.text.length);
    }
  let best = 11;
  let bestN = -1;
  for (const [k, n] of hist) if (n > bestN) [best, bestN] = [k, n];
  return best || 11;
}

const normKey = (s: string) => s.toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ").trim();
const isPageNumberLine = (s: string) => /^[\divxlcdm\s\-–—.]{1,8}$/i.test(s.trim());

/** Drops repeating running headers/footers and bare page numbers. */
export function removeHeadersFooters(pages: PageContent[]): PageContent[] {
  const counts = new Map<string, number>();
  const zone = (p: PageContent, l: Line) => (l.y < p.height * 0.09 ? "top" : l.y > p.height * 0.91 ? "bottom" : null);
  for (const p of pages) {
    const seen = new Set<string>();
    for (const l of p.lines) {
      const z = zone(p, l);
      if (!z) continue;
      const k = `${z}:${normKey(l.text)}`;
      if (!seen.has(k)) {
        seen.add(k);
        counts.set(k, (counts.get(k) ?? 0) + 1);
      }
    }
  }
  const threshold = Math.max(3, Math.ceil(pages.length * 0.3));
  return pages.map((p) => ({
    ...p,
    lines: p.lines.filter((l) => {
      const z = zone(p, l);
      if (!z) return true;
      if (isPageNumberLine(l.text)) return false;
      return pages.length < 4 ? true : (counts.get(`${z}:${normKey(l.text)}`) ?? 0) < threshold;
    }),
  }));
}

function joinLines(lines: string[]): string {
  let out = "";
  for (const l of lines) {
    if (!out) out = l;
    else if (/[A-Za-zÀ-ÿ]-$/.test(out) && /^[a-zà-ÿ]/.test(l)) out = out.slice(0, -1) + l; // de-hyphenate
    else out += " " + l;
  }
  return out.replace(/\s+/g, " ").trim();
}

function headingLevel(size: number, body: number, text: string): number | null {
  const ratio = size / body;
  const words = text.split(/\s+/).length;
  if (ratio >= 1.8) return 1;
  if (CHAPTER_RE.test(text) && words <= 12) return 1;
  if (ratio >= 1.4 && words <= 20) return 2;
  if (ratio >= 1.2 && words <= 20 && !TERMINAL.test(text)) return 3;
  const letters = text.replace(/[^\p{L}]/gu, "");
  if (letters.length >= 4 && words <= 10 && text.length <= 70 && letters === letters.toUpperCase() && /\p{Lu}/u.test(letters) && !/[.,;]$/.test(text) && ratio >= 0.98) return 3;
  return null;
}

/** Converts cleaned pages into an ordered list of semantic blocks with chapter assignment. */
export function detectStructure(rawPages: PageContent[], opts: DetectOptions = {}): DocumentFile {
  const pages = removeHeadersFooters(rawPages);
  const body = modeSize(pages);
  const blocks: Block[] = [];
  let nextId = 0;
  let chapter = 0;
  let chapterHasContent = false;
  const chapterTitles: { idx: number; title: string; startPage: number }[] = [{ idx: 0, title: "", startPage: pages[0]?.page ?? 1 }];

  const push = (b: Omit<Block, "id" | "chapter">) => {
    if (b.kind === "heading" && b.level === 1 && chapterHasContent) {
      chapter++;
      chapterTitles.push({ idx: chapter, title: b.text ?? "", startPage: b.page });
    } else if (b.kind === "heading" && b.level === 1 && !chapterTitles[chapter]!.title) {
      chapterTitles[chapter]!.title = b.text ?? "";
      chapterTitles[chapter]!.startPage = b.page;
    }
    if (b.kind !== "title" && b.kind !== "heading") chapterHasContent = true;
    blocks.push({ ...b, id: nextId++, chapter });
  };

  let para: { lines: string[]; size: number; page: number; lastY: number; lastLine: Line } | null = null;
  let head: { lines: string[]; size: number; page: number; lastY: number; level: number } | null = null;
  let table: { rows: string[][]; page: number } | null = null;

  const flushPara = () => {
    if (para) {
      const text = joinLines(para.lines);
      if (text) push({ kind: "paragraph", text, page: para.page });
      para = null;
    }
  };
  const flushHead = () => {
    if (head) {
      const text = head.lines.join(" — ").replace(/\s+/g, " ").trim();
      if (text) {
        const isTitle = blocks.length === 0 && head.page === (pages[0]?.page ?? 1) && head.size / body >= 1.8 && !CHAPTER_RE.test(text);
        push(isTitle ? { kind: "title", text, page: head.page } : { kind: "heading", level: head.level, text, page: head.page });
      }
      head = null;
    }
  };
  const flushTable = () => {
    if (table) {
      if (table.rows.length >= 2) {
        const cols = Math.max(...table.rows.map((r) => r.length));
        push({ kind: "table", rows: table.rows.map((r) => [...r, ...Array(cols - r.length).fill("")]), page: table.page });
      } else {
        for (const r of table.rows) {
          para = { lines: [r.join(" ")], size: body, page: table.page, lastY: 0, lastLine: { text: "", cells: [], x: 0, y: 0, size: body, width: 0 } };
          flushPara();
        }
      }
      table = null;
    }
  };
  const flushAll = () => {
    flushTable();
    flushHead();
    flushPara();
  };

  for (const page of pages) {
    const bodyLines = page.lines.filter((l) => !(l.size <= body * 0.85 && l.y > page.height * 0.7));
    const noteLines = page.lines.filter((l) => l.size <= body * 0.85 && l.y > page.height * 0.7);
    const xs = bodyLines.map((l) => l.x).sort((a, b) => a - b);
    const leftMargin = xs.length ? xs[Math.floor(xs.length * 0.1)]! : 0;
    const maxWidth = Math.max(1, ...bodyLines.map((l) => l.width));
    let prev: Line | null = null;

    for (const l of bodyLines) {
      const text = l.text;
      // --- tables: consecutive multi-cell lines
      if (l.cells.length >= 3) {
        flushHead();
        flushPara();
        if (!table) table = { rows: [], page: page.page };
        table.rows.push(l.cells);
        prev = l;
        continue;
      }
      flushTable();

      // --- headings
      const level = l.size / body >= 1.15 || CHAPTER_RE.test(text) || text === text.toUpperCase() ? headingLevel(l.size, body, text) : null;
      if (level !== null) {
        flushPara();
        if (head && Math.abs(head.size - l.size) < 0.6 && l.y - head.lastY < l.size * 2.2) {
          head.lines.push(text);
          head.lastY = l.y;
        } else {
          flushHead();
          head = { lines: [text], size: l.size, page: page.page, lastY: l.y, level };
        }
        prev = l;
        continue;
      }
      flushHead();

      // --- paragraphs
      const startsNew = (() => {
        if (!para) return true;
        if (prev && l.y > prev.y && l.y - prev.y > 1.45 * Math.max(prev.size, l.size)) return true;
        if (prev && Math.abs(prev.size - l.size) / body > 0.08) return true;
        if (LIST_RE.test(text)) return true;
        if (!opts.sourceRtl && l.x - leftMargin > 0.9 * l.size && TERMINAL.test(para.lines[para.lines.length - 1] ?? "")) return true;
        if (prev && prev.width < maxWidth * 0.6 && TERMINAL.test(prev.text) && prev.y === prev.y) return !/^[a-zà-ÿ]/.test(text);
        return false;
      })();
      if (startsNew) {
        flushPara();
        para = { lines: [text], size: l.size, page: page.page, lastY: l.y, lastLine: l };
      } else if (para) {
        para.lines.push(text);
        para.lastY = l.y;
        para.lastLine = l;
      }
      prev = l;
    }

    // paragraphs may continue onto the next page unless sentence-terminated
    flushTable();
    flushHead();
    const lastText = (para as { lines: string[] } | null)?.lines.at(-1) ?? "";
    if (para && TERMINAL.test(lastText)) flushPara();

    // --- footnotes (small text at the bottom of the page)
    if (noteLines.length) {
      let cur: string[] = [];
      const emit = () => {
        if (cur.length) {
          flushPara();
          push({ kind: "footnote", text: joinLines(cur), page: page.page });
          cur = [];
        }
      };
      for (const nl of noteLines) {
        if (FOOTNOTE_START.test(nl.text) && cur.length) emit();
        cur.push(nl.text);
      }
      emit();
    }
  }
  flushAll();

  // Fallback: no usable chapter headings in a long document => pseudo-chapters by page window.
  const lastPage = pages.at(-1)?.page ?? 1;
  if (chapterTitles.length <= 1 && lastPage > 40) {
    const win = opts.fallbackChapterPages ?? 30;
    const seen = new Map<number, number>();
    for (const b of blocks) {
      const c = Math.floor((b.page - 1) / win);
      if (!seen.has(c)) seen.set(c, seen.size);
      b.chapter = seen.get(c)!;
    }
    chapterTitles.length = 0;
    for (const [c, idx] of seen) chapterTitles.push({ idx, title: "", startPage: c * win + 1 });
  }

  const title = blocks.find((b) => b.kind === "title")?.text ?? null;
  return { title, pageCount: lastPage, chapters: chapterTitles, blocks };
}

// ============================================================================
// === module: pdf-ocr-interface ===
// ============================================================================
export interface OcrPage {
  page: number; // 1-based
  markdown: string;
}

/**
 * OCR is a pluggable provider. Implement this interface to add Google Document AI,
 * Azure Document Intelligence, AWS Textract, etc.; register it in `getOcrProvider`.
 */
export interface OcrProvider {
  readonly id: string;
  isConfigured(): boolean;
  recognizePages(pdf: Uint8Array, pages: number[]): Promise<OcrPage[]>;
}

/** Mistral OCR (POST /v1/ocr). Pages are 0-based in the API. Docs: docs.mistral.ai/studio/document-processing */
export class MistralOcrProvider implements OcrProvider {
  readonly id = "mistral-ocr";
  constructor(private readonly apiKey: string | undefined) {}

  isConfigured(): boolean {
    return !!this.apiKey;
  }

  async recognizePages(pdf: Uint8Array, pages: number[]): Promise<OcrPage[]> {
    if (!this.apiKey) throw new ProviderError(this.id, "auth", "MISTRAL_API_KEY is not set");
    const res = await fetch("https://api.mistral.ai/v1/ocr", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({
        model: "mistral-ocr-latest",
        document: { type: "document_url", document_url: `data:application/pdf;base64,${toBase64(pdf)}` },
        pages: pages.map((p) => p - 1),
      }),
      signal: AbortSignal.timeout(170_000),
    });
    if (!res.ok) {
      const kind = res.status === 401 || res.status === 403 ? "auth" : res.status === 429 ? "rate_limit" : res.status >= 500 ? "server" : "bad_request";
      throw new ProviderError(this.id, kind, `OCR HTTP ${res.status}`, res.status);
    }
    const data = (await res.json()) as { pages?: { index: number; markdown: string }[] };
    return (data.pages ?? []).map((p) => ({ page: p.index + 1, markdown: p.markdown ?? "" }));
  }
}

export function getOcrProvider(env: Env, cfg: Pick<AppConfig, "ocrProvider">): OcrProvider | null {
  if (cfg.ocrProvider === "mistral-ocr") {
    const p = new MistralOcrProvider(env.MISTRAL_API_KEY);
    return p.isConfigured() ? p : null;
  }
  return null;
}

// ============================================================================
// === module: pdf-html-builder ===
// ============================================================================
export interface RenderLabels {
  toc: string;
  note: string;
  part: (index: number, total: number) => string;
}

export interface BuildHtmlOptions {
  title: string;
  blocks: Block[];
  targetLang: string;
  mode: Exclude<OutputMode, "both">;
  fontBase64: string;
  labels: RenderLabels;
  part?: { index: number; total: number };
}

/** Wraps Latin/digit runs inside RTL text in <span dir="ltr"> so mixed-direction text displays correctly. */
const LTR_RUN = /([A-Za-z0-9][A-Za-z0-9\s.,'’\-:/()&%+@#_]*[A-Za-z0-9)%]|[A-Za-z0-9])/g;

export function rtlText(s: string): string {
  return s
    .split(LTR_RUN)
    .map((piece, i) => (i % 2 === 1 ? `<span dir="ltr">${escapeHtml(piece)}</span>` : escapeHtml(piece)))
    .join("")
    .replace(/\n/g, "<br>");
}

/** Joins sentence-split continuation blocks back into one paragraph. */
export function mergeContinuations(blocks: Block[]): Block[] {
  const out: Block[] = [];
  for (const b of blocks) {
    const prev = out[out.length - 1];
    if (b.cont && prev && prev.kind === "paragraph" && b.kind === "paragraph") out[out.length - 1] = { ...prev, text: `${prev.text ?? ""} ${b.text ?? ""}`.trim() };
    else out.push({ ...b });
  }
  return out;
}

/** Splits blocks into parts of at most `maxChars`, preferring chapter (level-1 heading) boundaries. */
export function partitionBlocks(blocks: Block[], maxChars: number): Block[][] {
  const size = (b: Block) => (b.kind === "table" ? (b.rows ?? []).flat().join("").length : (b.text ?? "").length);
  const total = blocks.reduce((n, b) => n + size(b), 0);
  if (total <= maxChars) return [blocks];
  const parts: Block[][] = [];
  let cur: Block[] = [];
  let curSize = 0;
  for (const b of blocks) {
    const startsChapter = b.kind === "heading" && b.level === 1;
    if (cur.length && curSize + size(b) > maxChars && (startsChapter || curSize + size(b) > maxChars * 1.35)) {
      parts.push(cur);
      cur = [];
      curSize = 0;
    }
    cur.push(b);
    curSize += size(b);
  }
  if (cur.length) parts.push(cur);
  return parts;
}

export function buildBookHtml(o: BuildHtmlOptions): string {
  const rtl = isRtl(o.targetLang);
  const dir = rtl ? "rtl" : "ltr";
  const t = (s: string) => (rtl ? rtlText(s) : escapeHtml(s).replace(/\n/g, "<br>"));
  const blocks = mergeContinuations(o.blocks);
  const professional = o.mode === "professional";

  const toc: { id: string; text: string }[] = [];
  let chapterNo = 0;
  const body: string[] = [];
  for (const b of blocks) {
    switch (b.kind) {
      case "title":
        if (!professional) body.push(`<h1 class="doc-title">${t(b.text ?? "")}</h1>`);
        break;
      case "heading": {
        const level = Math.min(b.level ?? 2, 3);
        if (level === 1) {
          const id = `ch-${++chapterNo}`;
          toc.push({ id, text: b.text ?? "" });
          body.push(`<h1 id="${id}" class="${professional ? "chapter" : "chapter-simple"}">${t(b.text ?? "")}</h1>`);
        } else body.push(`<h${level}>${t(b.text ?? "")}</h${level}>`);
        break;
      }
      case "paragraph":
        if (b.text) body.push(`<p>${t(b.text)}</p>`);
        break;
      case "footnote":
        if (b.text) body.push(`<p class="fn">${t(b.text)}</p>`);
        break;
      case "table":
        body.push(`<table>${(b.rows ?? []).map((r) => `<tr>${r.map((c) => `<td>${t(c)}</td>`).join("")}</tr>`).join("")}</table>`);
        break;
    }
  }

  const partLabel = o.part && o.part.total > 1 ? o.labels.part(o.part.index, o.part.total) : "";
  const cover = professional
    ? `<section class="cover"><div class="cover-rule"></div><h1 class="cover-title">${t(o.title)}</h1><div class="cover-rule"></div>${partLabel ? `<p class="cover-part">${t(partLabel)}</p>` : ""}<p class="cover-note">${t(o.labels.note)}</p></section>`
    : "";
  const tocHtml =
    professional && toc.length > 1
      ? `<section class="toc"><h2>${t(o.labels.toc)}</h2><ol>${toc.map((e) => `<li><a href="#${e.id}">${t(e.text)}</a></li>`).join("")}</ol></section>`
      : "";

  return `<!doctype html>
<html lang="${o.targetLang}" dir="${dir}">
<head>
<meta charset="utf-8">
<title>${escapeHtml(o.title)}</title>
<style>
@font-face{font-family:"Vazirmatn";src:url(data:font/woff2;base64,${o.fontBase64}) format("woff2");font-weight:100 900;font-style:normal;font-display:block}
@page{size:A5;margin:18mm 16mm 22mm 16mm}
*{box-sizing:border-box}
html{direction:${dir}}
body{margin:0;font-family:"Vazirmatn","Noto Naskh Arabic","Noto Sans","Noto Sans CJK SC","Noto Sans CJK JP","DejaVu Sans",sans-serif;font-size:10.5pt;line-height:${rtl ? 2 : 1.65};color:#161616;text-align:${rtl ? "justify" : "justify"};orphans:3;widows:3;font-feature-settings:"kern" 1;word-spacing:0}
p{margin:0 0 .8em}
h1,h2,h3{font-weight:700;line-height:1.5;break-after:avoid;page-break-after:avoid;text-align:${rtl ? "right" : "left"}}
h1.chapter{break-before:page;page-break-before:always;font-size:19pt;text-align:center;margin:28mm 0 12mm}
h1.chapter-simple,h1.doc-title{font-size:17pt;text-align:center;margin:10mm 0 6mm}
h2{font-size:14pt;margin:1.4em 0 .6em}
h3{font-size:12pt;margin:1.2em 0 .5em}
.fn{font-size:8.5pt;line-height:1.7;color:#444;border-top:.5pt solid #bbb;padding-top:3px}
table{border-collapse:collapse;width:100%;margin:0 0 1em;font-size:9pt;line-height:1.6;break-inside:avoid}
td{border:.5pt solid #8a8a8a;padding:3px 6px;vertical-align:top;text-align:${rtl ? "right" : "left"}}
.cover{break-after:page;page-break-after:always;text-align:center;padding-top:48mm}
.cover-title{font-size:26pt;font-weight:800;text-align:center;margin:10mm 0;line-height:1.6}
.cover-rule{width:40mm;height:1.2pt;background:#333;margin:0 auto}
.cover-part{font-size:13pt;margin-top:12mm;text-align:center}
.cover-note{position:absolute;left:0;right:0;bottom:6mm;font-size:8.5pt;color:#666;text-align:center}
.toc{break-after:page;page-break-after:always}
.toc h2{text-align:center;font-size:16pt;margin-bottom:8mm}
.toc ol{padding:0;margin:0;list-style-position:inside}
.toc li{margin:0 0 .5em;border-bottom:.5pt dotted #aaa;padding-bottom:.25em}
.toc a{color:inherit;text-decoration:none}
span[dir=ltr]{unicode-bidi:isolate;font-family:"Vazirmatn","Noto Sans",sans-serif}
</style>
</head>
<body>
${cover}${tocHtml}${body.join("\n")}
</body>
</html>`;
}

// ============================================================================
// === module: pdf-renderer ===
// ============================================================================
// Vazirmatn (SIL OFL 1.1) is bundled as binary data by the wrangler `rules` entry in wrangler.jsonc.

let cachedFont: string | null = null;
export function getFontBase64(): string {
  cachedFont ??= toBase64(new Uint8Array(vazirmatn));
  return cachedFont;
}

const FOOTER = `<div style="width:100%;font-size:9px;text-align:center;color:#666;font-family:sans-serif;"><span class="pageNumber"></span></div>`;

/** Renders HTML to PDF with Cloudflare Browser Run (headless Chromium) via @cloudflare/puppeteer. */
export async function htmlToPdf(env: Env, html: string): Promise<Uint8Array> {
  const { default: puppeteer } = await import("@cloudflare/puppeteer");
  const browser = await puppeteer.launch(env.BROWSER, { keep_alive: 600_000 });
  try {
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: "load", timeout: 120_000 });
    // make sure the embedded font is fully decoded before printing
    await page.evaluate("document.fonts.ready.then(() => true)");
    const pdf = await page.pdf({
      preferCSSPageSize: true,
      printBackground: true,
      displayHeaderFooter: true,
      headerTemplate: "<span></span>",
      footerTemplate: FOOTER,
      timeout: 280_000,
    });
    return new Uint8Array(pdf as unknown as ArrayBufferLike);
  } catch (e) {
    throw new AppError("PDF_RENDER_FAILED", `Browser rendering failed: ${(e as Error).message.slice(0, 150)}`, { retryable: true });
  } finally {
    await browser.close().catch(() => undefined);
  }
}

export async function renderBook(env: Env, opts: Omit<BuildHtmlOptions, "fontBase64">): Promise<Uint8Array> {
  return htmlToPdf(env, buildBookHtml({ ...opts, fontBase64: getFontBase64() }));
}

export type { Block };

// ============================================================================
// === module: pdf-output-check ===
// ============================================================================
export interface OutputCheck {
  ok: boolean;
  pages: number;
  problems: string[];
  warnings: string[];
}

/** Verifies the generated PDF before delivery: structure, page count, extractable text in the target script. */
export async function verifyPdfOutput(bytes: Uint8Array, opts: { targetLang: string; maxBytes: number }): Promise<OutputCheck> {
  const problems: string[] = [];
  const warnings: string[] = [];
  if (!hasPdfSignature(bytes)) problems.push("missing PDF signature");
  if (!hasEofMarker(bytes)) problems.push("missing EOF marker");
  if (bytes.length > opts.maxBytes) problems.push(`file is ${(bytes.length / 1048576).toFixed(1)} MB, above the delivery limit`);
  let pages = 0;
  if (problems.length === 0) {
    try {
      const pdf = await getDocumentProxy(new Uint8Array(bytes));
      pages = pdf.numPages;
      if (pages < 1) problems.push("no pages");
      else {
        const sample = [...new Set([1, 2, Math.ceil(pages / 2), pages])].filter((p) => p >= 1 && p <= pages);
        let text = "";
        for (const p of sample) {
          const [c] = await extractPages(pdf, p, p);
          text += c?.lines.map((l) => l.text).join(" ") ?? "";
        }
        const letters = (text.match(/\p{L}/gu) ?? []).length;
        if (letters < 20) problems.push("no extractable text layer");
        else {
          const lang = getLanguage(opts.targetLang);
          if (lang && lang.script !== "latin" && scriptRatio(text, lang.script) < 0.35) warnings.push(`only ${(scriptRatio(text, lang.script) * 100).toFixed(0)}% of sampled letters are in the ${lang.en} script`);
        }
      }
      await closePdf(pdf);
    } catch (e) {
      problems.push(`cannot re-open generated PDF (${(e as Error).name})`);
    }
  }
  // Informational: embedded fonts show up as /FontFile* entries (may be hidden inside compressed object streams).
  if (problems.length === 0 && !new TextDecoder("latin1").decode(bytes).includes("/FontFile")) warnings.push("could not confirm embedded font entries");
  return { ok: problems.length === 0, pages, problems, warnings };
}

// ============================================================================
// === module: pdf-labels ===
// ============================================================================
/** Static labels printed inside generated PDFs, in the target language of the book. */
export const PDF_LABELS: Record<string, { toc: string; part: string; note?: string }> = {
  fa: { toc: "فهرست مطالب", part: "بخش {i} از {n}", note: "ترجمه خودکار با هوش مصنوعی – بازبینی انسانی توصیه می‌شود" },
  en: { toc: "Table of contents", part: "Part {i} of {n}", note: "Machine translation by AI – human review recommended" },
  de: { toc: "Inhaltsverzeichnis", part: "Teil {i} von {n}" },
  fr: { toc: "Table des matières", part: "Partie {i} sur {n}" },
  ar: { toc: "فهرس المحتويات", part: "الجزء {i} من {n}" },
  es: { toc: "Índice", part: "Parte {i} de {n}" },
  it: { toc: "Indice", part: "Parte {i} di {n}" },
  tr: { toc: "İçindekiler", part: "Bölüm {i} / {n}" },
  ru: { toc: "Содержание", part: "Часть {i} из {n}" },
  zh: { toc: "目录", part: "第 {i} 部分，共 {n} 部分" },
  ja: { toc: "目次", part: "第{i}部（全{n}部）" },
  pt: { toc: "Índice", part: "Parte {i} de {n}" },
  nl: { toc: "Inhoudsopgave", part: "Deel {i} van {n}" },
};

export function pdfLabels(lang: string) {
  const l = PDF_LABELS[lang] ?? PDF_LABELS.en!;
  return {
    toc: l.toc,
    note: l.note ?? "",
    part: (i: number, n: number) => l.part.replace("{i}", String(i)).replace("{n}", String(n)),
  };
}
