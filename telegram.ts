/**
 * telegram.ts - Telegram client, messages (fa/en), keyboards, wizard draft view and status message.
 *
 * (Merged from several small modules so the project needs only a few files. Each section below is marked with
 *  "=== module: <name> ===" - this is the original module boundary.)
 */
import { logger, defaultSleep, escapeHtml } from "./utils";
import { LANGUAGES, languageName, GENRES, TRANSLATION_STYLES, QUALITY_PROFILES, type JobRow, type UserRow, getLanguage, getConfig, type Env, type JobStatus } from "./config";
import { getJob, updateJob } from "./database";

// ============================================================================
// === module: telegram-client ===
// ============================================================================
export interface TgUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  username?: string;
  language_code?: string;
}
export interface TgDocument {
  file_id: string;
  file_unique_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}
export interface TgMessage {
  message_id: number;
  from?: TgUser;
  chat: { id: number; type: string };
  text?: string;
  document?: TgDocument;
  date?: number;
}
export interface TgCallbackQuery {
  id: string;
  from: TgUser;
  message?: TgMessage;
  data?: string;
}
export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: TgCallbackQuery;
}
export interface InlineButton {
  text: string;
  callback_data?: string;
  url?: string;
}
export type InlineKeyboard = { inline_keyboard: InlineButton[][] };

export class TelegramApiError extends Error {
  constructor(
    public readonly method: string,
    public readonly status: number,
    public readonly description: string,
    public readonly retryAfter?: number,
  ) {
    super(`Telegram ${method} failed: ${status} ${description}`);
    this.name = "TelegramApiError";
  }
  get fileTooBig(): boolean {
    return /file is too big/i.test(this.description);
  }
  get notModified(): boolean {
    return /message is not modified/i.test(this.description);
  }
}

interface ApiResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
  parameters?: { retry_after?: number };
}

const MAX_TEXT = 4096;

export class TelegramClient {
  constructor(
    private readonly token: string,
    private readonly sleep: (ms: number) => Promise<void> = defaultSleep,
  ) {}

  private url(method: string): string {
    return `https://api.telegram.org/bot${this.token}/${method}`;
  }

  async call<T>(method: string, params: Record<string, unknown> = {}, attempt = 0): Promise<T> {
    const res = await fetch(this.url(method), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(30_000),
    });
    const data = (await res.json().catch(() => ({ ok: false, description: "invalid json" }))) as ApiResponse<T>;
    if (data.ok) return data.result as T;
    const retryAfter = data.parameters?.retry_after;
    if (res.status === 429 && retryAfter && attempt < 2 && retryAfter <= 20) {
      await this.sleep(retryAfter * 1000);
      return this.call<T>(method, params, attempt + 1);
    }
    throw new TelegramApiError(method, res.status, data.description ?? "unknown", retryAfter);
  }

  sendMessage(chatId: number, text: string, keyboard?: InlineKeyboard): Promise<TgMessage> {
    return this.call<TgMessage>("sendMessage", {
      chat_id: chatId,
      text: text.slice(0, MAX_TEXT),
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      ...(keyboard ? { reply_markup: keyboard } : {}),
    });
  }

  async editMessage(chatId: number, messageId: number, text: string, keyboard?: InlineKeyboard): Promise<void> {
    try {
      await this.call("editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text: text.slice(0, MAX_TEXT),
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        reply_markup: keyboard ?? { inline_keyboard: [] },
      });
    } catch (e) {
      if (e instanceof TelegramApiError && e.notModified) return;
      throw e;
    }
  }

  async answerCallback(id: string, text?: string): Promise<void> {
    try {
      await this.call("answerCallbackQuery", { callback_query_id: id, ...(text ? { text: text.slice(0, 190) } : {}) });
    } catch (e) {
      logger.debug("answerCallback failed", { err: String(e) });
    }
  }

  async deleteMessage(chatId: number, messageId: number): Promise<void> {
    try {
      await this.call("deleteMessage", { chat_id: chatId, message_id: messageId });
    } catch {
      /* already deleted / too old */
    }
  }

  getFile(fileId: string): Promise<{ file_id: string; file_path?: string; file_size?: number }> {
    return this.call("getFile", { file_id: fileId });
  }

  /** Downloads a file with a hard size cap (checks Content-Length and counts streamed bytes). */
  async downloadFile(filePath: string, maxBytes: number): Promise<Uint8Array> {
    const res = await fetch(`https://api.telegram.org/file/bot${this.token}/${filePath}`, { signal: AbortSignal.timeout(120_000) });
    if (!res.ok || !res.body) throw new TelegramApiError("downloadFile", res.status, "download failed");
    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > maxBytes) throw new TelegramApiError("downloadFile", 413, "file too large");
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new TelegramApiError("downloadFile", 413, "file too large");
      }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.byteLength;
    }
    return out;
  }

  async sendDocument(chatId: number, bytes: Uint8Array, filename: string, caption?: string, keyboard?: InlineKeyboard): Promise<TgMessage> {
    const form = new FormData();
    form.set("chat_id", String(chatId));
    form.set("document", new Blob([bytes], { type: "application/pdf" }), filename);
    if (caption) {
      form.set("caption", caption.slice(0, 1024));
      form.set("parse_mode", "HTML");
    }
    if (keyboard) form.set("reply_markup", JSON.stringify(keyboard));
    const res = await fetch(this.url("sendDocument"), { method: "POST", body: form, signal: AbortSignal.timeout(180_000) });
    const data = (await res.json().catch(() => ({ ok: false }))) as ApiResponse<TgMessage>;
    if (!data.ok || !data.result) throw new TelegramApiError("sendDocument", res.status, data.description ?? "unknown", data.parameters?.retry_after);
    return data.result;
  }

  setWebhook(url: string, secret: string): Promise<boolean> {
    return this.call("setWebhook", {
      url,
      secret_token: secret,
      allowed_updates: ["message", "callback_query"],
      drop_pending_updates: false,
      max_connections: 20,
    });
  }

  getWebhookInfo(): Promise<{ url: string; pending_update_count: number; last_error_date?: number; last_error_message?: string; max_connections?: number }> {
    return this.call("getWebhookInfo");
  }

  setMyCommands(commands: { command: string; description: string }[], languageCode?: string): Promise<boolean> {
    return this.call("setMyCommands", { commands, ...(languageCode ? { language_code: languageCode } : {}) });
  }
}

// ============================================================================
// === module: telegram-messages ===
// ============================================================================
/**
 * Localization. Every user-facing string lives here. To add a UI language, add a dictionary to DICTS and its
 * code to UI_LANGUAGES — no other file needs to change. Persian output is right-to-left (RLM-prefixed lines).
 */
export const UI_LANGUAGES = [
  { code: "fa", label: "🇮🇷 فارسی" },
  { code: "en", label: "🇬🇧 English" },
] as const;

type Dict = Record<string, string>;

const fa: Dict = {
  welcome: "👋 سلام! من ربات ترجمه کتاب هستم.\n\nفایل PDF کتاب را برایم بفرستید، زبان مقصد و سبک ترجمه را انتخاب کنید و نسخه ترجمه‌شده را به‌صورت PDF تحویل بگیرید.\n\n📎 برای شروع، فایل PDF را ارسال کنید (حداکثر {maxMb} مگابایت).",
  help: "📖 <b>راهنما</b>\n\n۱. فایل PDF را بفرستید.\n۲. زبان مقصد، سبک ترجمه، ژانر و کیفیت را انتخاب کنید.\n۳. مجوز پردازش فایل را تأیید کنید.\n۴. پیشرفت کار را در همین گفتگو ببینید و PDF ترجمه‌شده را دریافت کنید.\n\n<b>فرمان‌ها</b>\n/start – منوی اصلی\n/status – وضعیت پردازش\n/cancel – لغو ترجمه جاری\n/language – زبان ربات و زبان مقصد پیش‌فرض\n/settings – تنظیمات\n/history – تاریخچه ترجمه‌ها\n/help – راهنما\n\n⚠️ ترجمه خودکار است؛ برای متن‌های مهم بازبینی انسانی توصیه می‌شود. فایل‌ها پس از {hours} ساعت حذف می‌شوند.",
  menu_title: "منوی اصلی:",
  btn_translate: "📚 ترجمه کتاب",
  btn_language: "🌐 انتخاب زبان",
  btn_style: "🎨 سبک ترجمه",
  btn_history: "🗂 تاریخچه",
  btn_status: "⏳ وضعیت پردازش",
  btn_help: "❓ راهنما",
  btn_settings: "⚙️ تنظیمات",
  btn_back: "↩️ بازگشت",
  btn_cancel: "✖️ لغو",
  btn_start: "✅ تأیید و شروع ترجمه",
  btn_change_source: "🔤 تغییر زبان مبدأ",
  btn_auto: "🤖 تشخیص خودکار",
  btn_delete: "🗑 حذف",
  btn_retry: "🔄 تلاش دوباره",
  btn_download: "📥 دریافت فایل",
  btn_wait: "⏱ ۱۵ دقیقه صبر و تلاش دوباره",
  btn_use_mt: "⚡️ ادامه با ترجمه ماشینی (کیفیت پایین‌تر)",
  send_pdf: "📎 فایل PDF کتاب را ارسال کنید (حداکثر {maxMb} مگابایت).",
  not_pdf: "❌ فقط فایل PDF پذیرفته می‌شود.",
  file_too_large: "❌ حجم فایل بیش از حد مجاز است. حداکثر حجم قابل دریافت از تلگرام {maxMb} مگابایت است.",
  too_many_pages: "❌ تعداد صفحات بیش از حد مجاز است (حداکثر {max} صفحه).",
  pdf_encrypted: "❌ فایل رمزگذاری‌شده است. نسخه بدون رمز را ارسال کنید.",
  pdf_corrupt: "❌ فایل PDF خراب یا ناقص است و خوانده نشد.",
  pdf_active: "❌ فایل شامل محتوای فعال (اسکریپت/فایل جاسازی‌شده) است و به دلایل امنیتی پذیرفته نمی‌شود.",
  download_failed: "❌ دریافت فایل از تلگرام ناموفق بود. دوباره تلاش کنید.",
  rate_limited: "⏳ درخواست‌های شما زیاد است. لطفاً {sec} ثانیه دیگر تلاش کنید.",
  upload_limited: "⏳ سقف ارسال فایل در ساعت پر شده است. بعداً دوباره تلاش کنید.",
  active_limit: "⚠️ شما هم‌اکنون {n} ترجمه فعال دارید. تا پایان یا لغو آن صبر کنید (/status).",
  global_busy: "⚠️ ظرفیت سیستم موقتاً پر است. چند دقیقه دیگر دوباره تلاش کنید.",
  daily_limit: "⚠️ سقف {n} ترجمه در روز پر شده است. فردا دوباره تلاش کنید.",
  banned: "⛔️ دسترسی شما به این ربات مسدود شده است.",
  duplicate_job: "ℹ️ همین فایل هم‌اکنون در حال پردازش است (/status).",
  downloading: "⬇️ در حال دریافت و بررسی فایل…",
  received:
    "📚 <b>کتاب دریافت شد</b>\n\n📄 نام فایل: {name}\n📑 تعداد صفحات: {pages}\n🔤 زبان مبدأ (تشخیص خودکار): {source}\n{scanned}",
  scanned_notice: "🖼 این فایل به نظر اسکن‌شده است و برای ترجمه به OCR نیاز دارد.",
  ask_target: "🌐 به کدام زبان ترجمه شود؟",
  ask_source: "🔤 زبان مبدأ کتاب را انتخاب کنید:",
  ask_style: "🎨 سبک ترجمه را انتخاب کنید:",
  ask_specialist: "🧪 موضوع تخصصی کتاب را بنویسید. در صورت تمایل، از خط بعد اصطلاحات را به شکل «اصطلاح = معادل» (هر مورد در یک خط) اضافه کنید.\n\nمثال:\nپزشکی قلب\nstent = استنت\nheart failure = نارسایی قلبی",
  ask_genre: "📖 ژانر یا موضوع کتاب را انتخاب کنید:",
  ask_quality: "⚖️ پروفایل کیفیت را انتخاب کنید:\n\n🆓 <b>رایگان</b>: فقط مدل‌ها و سهمیه‌های رایگان، بررسی قاعده‌محور.\n💼 <b>حرفه‌ای</b>: مدل باکیفیت + یک مرحله بازبینی مستقل.\n🏆 <b>حداکثر کیفیت</b>: بهترین مدل بر اساس Benchmark، حافظه کتاب، بازبینی مستقل و اصلاح بخش‌های ضعیف.",
  ask_consent:
    "📋 <b>خلاصه سفارش</b>\n\n📄 {name}\n🔤 از: {source}  ➜  🌐 به: {target}\n🎨 سبک: {style}\n📖 ژانر: {genre}\n⚖️ کیفیت: {quality}\n\n⚠️ ترجمه توسط هوش مصنوعی انجام می‌شود و امتیاز کیفیت فقط یک تخمین است؛ برای کاربردهای مهم بازبینی انسانی لازم است.\n\n🔐 با زدن دکمه زیر <b>تأیید می‌کنید که مجوز لازم برای ترجمه و پردازش این فایل را دارید</b> و می‌پذیرید که فایل برای ترجمه به سرویس‌های هوش مصنوعی ارسال شود. فایل‌ها پس از {hours} ساعت حذف می‌شوند.",
  no_providers: "⚠️ برای این ترکیب زبان و کیفیت هیچ سرویس ترجمه‌ی فعالی در دسترس نیست. پروفایل یا زبان دیگری را امتحان کنید یا بعداً دوباره تلاش کنید.",
  ocr_required: "🖼 این PDF اسکن‌شده است و برای استخراج متن به OCR نیاز دارد، اما OCR روی این ربات پیکربندی نشده است. متن جعلی یا ناقص تولید نمی‌کنم. لطفاً نسخه دارای متن (غیراسکن) را ارسال کنید.",
  started: "🚀 ترجمه شروع شد. پیشرفت در همین پیام به‌روز می‌شود.",
  status_title: "📚 <b>{name}</b>",
  step_check: "🔍 بررسی فایل",
  step_extract: "📖 استخراج متن",
  step_analyze: "🧠 تحلیل ساختار و واژه‌نامه",
  step_translate: "📝 ترجمه فصل‌ها",
  step_review: "🔎 کنترل کیفیت",
  step_pdf: "📄 ساخت PDF",
  st_done: "تکمیل شد",
  st_running: "در حال انجام",
  st_waiting: "در انتظار",
  status_cost: "💰 هزینه تخمینی تاکنون: {cost}$",
  none_active: "هیچ ترجمه فعالی ندارید.",
  cancelled: "🛑 ترجمه لغو شد.",
  cancel_none: "ترجمه فعالی برای لغو وجود ندارد.",
  completed: "✅ <b>ترجمه کامل شد</b>\n\n📄 {name}\n🎯 امتیاز کیفیت تخمینی: {score}/۱۰۰\n⚠️ بخش‌های نیازمند بازبینی انسانی: {low}\n🤖 مدل اصلی: {model}\n\nاین امتیاز فقط تخمین است و جایگزین بازبینی انسانی نیست.",
  part_caption: "📦 بخش {i} از {n}",
  failed: "❌ <b>پردازش ناموفق بود</b>\n\n📄 {name}\nعلت: {reason}\n\nمی‌توانید با دکمه زیر دوباره تلاش کنید؛ ترجمه‌های انجام‌شده حفظ شده‌اند.",
  reason_default: "خطای داخلی (کد {code})",
  reason_BUDGET_EXCEEDED: "سقف هزینه این ترجمه پر شد",
  reason_PROVIDERS_UNAVAILABLE: "هیچ سرویس ترجمه‌ای در دسترس نبود",
  reason_NO_PROVIDERS: "هیچ سرویس ترجمه‌ی مناسبی در دسترس نیست",
  reason_OCR_REQUIRED: "فایل اسکن‌شده است و OCR پیکربندی نشده",
  reason_NO_TEXT: "متنی در فایل پیدا نشد",
  reason_PDF_RENDER_FAILED: "ساخت PDF خروجی ناموفق بود",
  reason_OUTPUT_INVALID: "فایل خروجی در بررسی سلامت رد شد",
  reason_OUTPUT_TOO_LARGE: "حجم خروجی از سقف ارسال تلگرام بیشتر است",
  reason_CONTENT_BLOCKED: "سرویس‌های ترجمه بخشی از متن را مسدود کردند",
  reason_DELIVERY_FAILED: "ارسال فایل نهایی به تلگرام ناموفق بود",
  decision_title: "⚠️ <b>سرویس‌های هوش مصنوعی در دسترس نیستند</b>\n\nدلیل: {reason}\nپردازش متوقف شد و هیچ ترجمه‌ی کم‌کیفیتی بدون اجازه شما انجام نمی‌شود. چه کنیم؟",
  budget_warning: "💰 مصرف این ترجمه به ۸۰٪ سقف هزینه ({budget}$) رسید. در صورت رسیدن به سقف، پردازش متوقف می‌شود.",
  history_title: "🗂 <b>تاریخچه ترجمه‌ها</b>",
  history_empty: "هنوز ترجمه‌ای ندارید.",
  deleted: "🗑 فایل‌ها و اطلاعات این ترجمه حذف شد.",
  expired: "⌛️ فایل این ترجمه منقضی و حذف شده است.",
  settings_title: "⚙️ <b>تنظیمات</b>\n\n🌐 زبان مقصد پیش‌فرض: {target}\n🎨 سبک پیش‌فرض: {style}\n⚖️ کیفیت پیش‌فرض: {quality}\n💳 حالت مصرف: {cost}\n📄 نوع خروجی: {output}\n⚡️ اجازه ترجمه ماشینی: {mt}\n\nبرای موضوع تخصصی: <code>/topic متن</code> و برای اصطلاحات: <code>/terms</code> (هر خط «اصطلاح = معادل»).",
  on: "فعال",
  off: "غیرفعال",
  auto: "خودکار",
  lang_prompt: "زبان رابط ربات و زبان مقصد پیش‌فرض را انتخاب کنید:",
  saved: "✅ ذخیره شد.",
  not_found: "یافت نشد.",
  output_professional: "حرفه‌ای",
  output_simple: "ساده",
  output_both: "هر دو",
  cost_FREE: "رایگان",
  cost_ECONOMY: "اقتصادی",
  cost_QUALITY: "کیفیت",
  quality_FREE: "رایگان",
  quality_PROFESSIONAL: "حرفه‌ای",
  quality_MAX_QUALITY: "حداکثر کیفیت",
  style_literary: "ادبی",
  style_fluent: "روان",
  style_faithful: "وفادار",
  style_academic: "دانشگاهی",
  style_formal: "رسمی",
  style_specialist: "تخصصی",
  genre_novel: "رمان",
  genre_short_story: "داستان کوتاه",
  genre_philosophy: "فلسفه",
  genre_psychology: "روان‌شناسی",
  genre_history: "تاریخ",
  genre_politics: "علوم سیاسی",
  genre_management: "مدیریت",
  genre_medicine: "پزشکی",
  genre_technology: "فناوری",
  genre_economics: "اقتصاد",
  genre_law: "حقوق",
  genre_other: "سایر موضوعات",
  pdf_note: "ترجمه خودکار با هوش مصنوعی – بازبینی انسانی توصیه می‌شود",
  pdf_toc: "فهرست مطالب",
  pdf_part: "بخش {i} از {n}",
  unknown: "نامشخص",
  generic_error: "⚠️ خطایی رخ داد. لطفاً دوباره تلاش کنید.",
  unknown_command: "دستور نامعتبر است. /help",
  topic_saved: "✅ موضوع تخصصی ذخیره شد.",
  terms_saved: "✅ {n} اصطلاح ذخیره شد.",
};

const en: Dict = {
  welcome: "👋 Hi! I'm the book translation bot.\n\nSend me a PDF, pick the target language and translation style, and get a translated PDF back.\n\n📎 To begin, send a PDF file (max {maxMb} MB).",
  help: "📖 <b>Help</b>\n\n1. Send a PDF.\n2. Choose target language, style, genre and quality.\n3. Confirm you are allowed to process the file.\n4. Follow the progress here and receive the translated PDF.\n\n<b>Commands</b>\n/start – main menu\n/status – processing status\n/cancel – cancel current job\n/language – bot language & default target\n/settings – settings\n/history – history\n/help – this help\n\n⚠️ Translations are automatic; human review is recommended for important texts. Files are deleted after {hours} h.",
  menu_title: "Main menu:",
  btn_translate: "📚 Translate a book",
  btn_language: "🌐 Language",
  btn_style: "🎨 Translation style",
  btn_history: "🗂 History",
  btn_status: "⏳ Status",
  btn_help: "❓ Help",
  btn_settings: "⚙️ Settings",
  btn_back: "↩️ Back",
  btn_cancel: "✖️ Cancel",
  btn_start: "✅ Confirm & start",
  btn_change_source: "🔤 Change source language",
  btn_auto: "🤖 Auto-detect",
  btn_delete: "🗑 Delete",
  btn_retry: "🔄 Retry",
  btn_download: "📥 Download",
  btn_wait: "⏱ Wait 15 min and retry",
  btn_use_mt: "⚡️ Continue with machine translation (lower quality)",
  send_pdf: "📎 Send the book as a PDF file (max {maxMb} MB).",
  not_pdf: "❌ Only PDF files are accepted.",
  file_too_large: "❌ The file is too large. Telegram allows bots to download files up to {maxMb} MB.",
  too_many_pages: "❌ Too many pages (max {max}).",
  pdf_encrypted: "❌ The file is password-protected. Please send an unprotected copy.",
  pdf_corrupt: "❌ The PDF is corrupt or incomplete and could not be read.",
  pdf_active: "❌ The PDF contains active content (scripts/embedded files) and is rejected for security reasons.",
  download_failed: "❌ Could not download the file from Telegram. Please try again.",
  rate_limited: "⏳ Too many requests. Try again in {sec} s.",
  upload_limited: "⏳ Hourly upload limit reached. Please try later.",
  active_limit: "⚠️ You already have {n} active job(s). Wait for it to finish or cancel it (/status).",
  global_busy: "⚠️ The system is at capacity right now. Please try again in a few minutes.",
  daily_limit: "⚠️ Daily limit of {n} translations reached. Try again tomorrow.",
  banned: "⛔️ Your access to this bot has been blocked.",
  duplicate_job: "ℹ️ This file is already being processed (/status).",
  downloading: "⬇️ Downloading and checking the file…",
  received: "📚 <b>Book received</b>\n\n📄 File: {name}\n📑 Pages: {pages}\n🔤 Source language (auto-detected): {source}\n{scanned}",
  scanned_notice: "🖼 This file looks scanned and needs OCR.",
  ask_target: "🌐 Translate into which language?",
  ask_source: "🔤 Choose the source language:",
  ask_style: "🎨 Choose the translation style:",
  ask_specialist: "🧪 Write the book's subject. Optionally add glossary lines (one per line) as “term = translation”.\n\nExample:\nCardiology\nstent = stent\nheart failure = insuffisance cardiaque",
  ask_genre: "📖 Choose the book's genre / subject:",
  ask_quality: "⚖️ Choose a quality profile:\n\n🆓 <b>Free</b>: free models/quotas only, rule-based checks.\n💼 <b>Professional</b>: high-quality model + one independent review.\n🏆 <b>Max quality</b>: best benchmarked model, book memory, independent review and repair of weak parts.",
  ask_consent:
    "📋 <b>Order summary</b>\n\n📄 {name}\n🔤 From: {source}  ➜  🌐 To: {target}\n🎨 Style: {style}\n📖 Genre: {genre}\n⚖️ Quality: {quality}\n\n⚠️ Translation is done by AI and the quality score is only an estimate; human review is needed for critical uses.\n\n🔐 By pressing the button below you <b>confirm that you have the right to translate and process this file</b> and accept that its text is sent to AI services for translation. Files are deleted after {hours} h.",
  no_providers: "⚠️ No translation service is currently available for this language/quality combination. Try another profile or language, or retry later.",
  ocr_required: "🖼 This PDF is scanned and needs OCR to extract text, but OCR is not configured on this bot. I will not fabricate or guess text. Please send a text-based (non-scanned) PDF.",
  started: "🚀 Translation started. Progress is updated in this message.",
  status_title: "📚 <b>{name}</b>",
  step_check: "🔍 File check",
  step_extract: "📖 Text extraction",
  step_analyze: "🧠 Structure & glossary",
  step_translate: "📝 Translating chapters",
  step_review: "🔎 Quality control",
  step_pdf: "📄 Building PDF",
  st_done: "done",
  st_running: "in progress",
  st_waiting: "waiting",
  status_cost: "💰 Estimated cost so far: ${cost}",
  none_active: "You have no active translation.",
  cancelled: "🛑 Translation cancelled.",
  cancel_none: "There is no active translation to cancel.",
  completed: "✅ <b>Translation complete</b>\n\n📄 {name}\n🎯 Estimated quality score: {score}/100\n⚠️ Parts needing human review: {low}\n🤖 Main model: {model}\n\nThe score is only an estimate and does not replace human review.",
  part_caption: "📦 Part {i} of {n}",
  failed: "❌ <b>Processing failed</b>\n\n📄 {name}\nReason: {reason}\n\nYou can retry with the button below; completed translations are kept.",
  reason_default: "Internal error (code {code})",
  reason_BUDGET_EXCEEDED: "the budget for this translation was reached",
  reason_PROVIDERS_UNAVAILABLE: "no translation service was available",
  reason_NO_PROVIDERS: "no suitable translation service is available",
  reason_OCR_REQUIRED: "the file is scanned and OCR is not configured",
  reason_NO_TEXT: "no text was found in the file",
  reason_PDF_RENDER_FAILED: "building the output PDF failed",
  reason_OUTPUT_INVALID: "the output file failed the integrity check",
  reason_OUTPUT_TOO_LARGE: "the output exceeds Telegram's upload limit",
  reason_CONTENT_BLOCKED: "translation services blocked part of the text",
  reason_DELIVERY_FAILED: "sending the final file to Telegram failed",
  decision_title: "⚠️ <b>AI services are unavailable</b>\n\nReason: {reason}\nProcessing is paused and no lower-quality translation will be produced without your consent. What now?",
  budget_warning: "💰 This translation has used 80% of its budget (${budget}). Processing stops if the cap is reached.",
  history_title: "🗂 <b>Translation history</b>",
  history_empty: "No translations yet.",
  deleted: "🗑 Files and data of this job were deleted.",
  expired: "⌛️ The file of this job has expired and was deleted.",
  settings_title: "⚙️ <b>Settings</b>\n\n🌐 Default target: {target}\n🎨 Default style: {style}\n⚖️ Default quality: {quality}\n💳 Cost mode: {cost}\n📄 Output: {output}\n⚡️ Allow machine translation: {mt}\n\nSpecialist subject: <code>/topic text</code>; glossary: <code>/terms</code> (one “term = translation” per line).",
  on: "on",
  off: "off",
  auto: "auto",
  lang_prompt: "Choose the bot language and the default target language:",
  saved: "✅ Saved.",
  not_found: "Not found.",
  output_professional: "Professional",
  output_simple: "Simple",
  output_both: "Both",
  cost_FREE: "Free",
  cost_ECONOMY: "Economy",
  cost_QUALITY: "Quality",
  quality_FREE: "Free",
  quality_PROFESSIONAL: "Professional",
  quality_MAX_QUALITY: "Max quality",
  style_literary: "Literary",
  style_fluent: "Fluent",
  style_faithful: "Faithful",
  style_academic: "Academic",
  style_formal: "Formal",
  style_specialist: "Specialist",
  genre_novel: "Novel",
  genre_short_story: "Short story",
  genre_philosophy: "Philosophy",
  genre_psychology: "Psychology",
  genre_history: "History",
  genre_politics: "Political science",
  genre_management: "Management",
  genre_medicine: "Medicine",
  genre_technology: "Technology",
  genre_economics: "Economics",
  genre_law: "Law",
  genre_other: "Other",
  pdf_note: "Machine translation by AI – human review recommended",
  pdf_toc: "Table of contents",
  pdf_part: "Part {i} of {n}",
  unknown: "unknown",
  generic_error: "⚠️ Something went wrong. Please try again.",
  unknown_command: "Unknown command. /help",
  topic_saved: "✅ Specialist subject saved.",
  terms_saved: "✅ {n} term(s) saved.",
};

const DICTS: Record<string, Dict> = { fa, en };
const RLM = "\u200F";

export function t(lang: string, key: string, params: Record<string, string | number> = {}): string {
  const dict = DICTS[lang] ?? en;
  let s = dict[key] ?? en[key] ?? key;
  for (const [k, v] of Object.entries(params)) s = s.replaceAll(`{${k}}`, String(v));
  return lang === "fa" ? rtl(s) : s;
}

export function hasKey(lang: string, key: string): boolean {
  return (DICTS[lang] ?? en)[key] !== undefined || en[key] !== undefined;
}

/** Marks every line as right-to-left so emoji/Latin-leading lines are laid out correctly in Telegram. */
export function rtl(s: string): string {
  return s
    .split("\n")
    .map((l) => (l.trim() && !l.startsWith(RLM) ? RLM + l : l))
    .join("\n");
}

export const isUiLanguage = (code: string): boolean => code in DICTS;

// ============================================================================
// === module: telegram-keyboards ===
// ============================================================================
/** callback_data layout (<= 64 bytes): `j:<jobId>:<action>[:<value>]`, `m:<action>`, `u:<lang>`, `dt:<lang>`, `s:<field>:<value>`. */
export const jobCb = (jobId: string, action: string, value?: string): string => `j:${jobId}:${action}${value ? `:${value}` : ""}`;

const rows = (buttons: InlineButton[], perRow: number): InlineButton[][] => {
  const out: InlineButton[][] = [];
  for (let i = 0; i < buttons.length; i += perRow) out.push(buttons.slice(i, i + perRow));
  return out;
};

export function mainMenu(lang: string): InlineKeyboard {
  return {
    inline_keyboard: [
      [{ text: t(lang, "btn_translate").replace(/\u200F/g, ""), callback_data: "m:new" }],
      [
        { text: t(lang, "btn_language").replace(/\u200F/g, ""), callback_data: "m:lang" },
        { text: t(lang, "btn_style").replace(/\u200F/g, ""), callback_data: "m:settings" },
      ],
      [
        { text: t(lang, "btn_history").replace(/\u200F/g, ""), callback_data: "m:hist" },
        { text: t(lang, "btn_status").replace(/\u200F/g, ""), callback_data: "m:status" },
      ],
      [{ text: t(lang, "btn_help").replace(/\u200F/g, ""), callback_data: "m:help" }],
    ],
  };
}

const label = (lang: string, key: string) => t(lang, key).replace(/\u200F/g, "");

export function languageGrid(jobId: string, action: string, lang: string, withAuto = false): InlineKeyboard {
  const btns = LANGUAGES.map((l) => ({ text: `${l.flag} ${languageName(l.code, lang)}`, callback_data: jobCb(jobId, action, l.code) }));
  const kb = rows(btns, 2);
  if (withAuto) kb.push([{ text: label(lang, "btn_auto"), callback_data: jobCb(jobId, action, "auto") }]);
  kb.push([{ text: label(lang, "btn_back"), callback_data: jobCb(jobId, "back") }]);
  return { inline_keyboard: kb };
}

export function styleKeyboard(job: JobRow, lang: string): InlineKeyboard {
  const kb = rows(TRANSLATION_STYLES.map((s) => ({ text: label(lang, `style_${s}`), callback_data: jobCb(job.job_id, "sty", s) })), 2);
  kb.push([
    { text: label(lang, "btn_back"), callback_data: jobCb(job.job_id, "back") },
    { text: label(lang, "btn_cancel"), callback_data: jobCb(job.job_id, "can") },
  ]);
  return { inline_keyboard: kb };
}

export function genreKeyboard(job: JobRow, lang: string): InlineKeyboard {
  const kb = rows(GENRES.map((g) => ({ text: label(lang, `genre_${g}`), callback_data: jobCb(job.job_id, "gen", g) })), 3);
  kb.push([{ text: label(lang, "btn_back"), callback_data: jobCb(job.job_id, "back") }]);
  return { inline_keyboard: kb };
}

export function qualityKeyboard(job: JobRow, lang: string): InlineKeyboard {
  const icons: Record<string, string> = { FREE: "🆓", PROFESSIONAL: "💼", MAX_QUALITY: "🏆" };
  const kb = QUALITY_PROFILES.map((q) => [{ text: `${icons[q]} ${label(lang, `quality_${q}`)}`, callback_data: jobCb(job.job_id, "qlt", q) }]);
  kb.push([{ text: label(lang, "btn_back"), callback_data: jobCb(job.job_id, "back") }]);
  return { inline_keyboard: kb };
}

export function consentKeyboard(job: JobRow, lang: string): InlineKeyboard {
  return {
    inline_keyboard: [
      [{ text: label(lang, "btn_start"), callback_data: jobCb(job.job_id, "ok") }],
      [{ text: label(lang, "btn_change_source"), callback_data: jobCb(job.job_id, "src") }],
      [
        { text: label(lang, "btn_back"), callback_data: jobCb(job.job_id, "back") },
        { text: label(lang, "btn_cancel"), callback_data: jobCb(job.job_id, "can") },
      ],
    ],
  };
}

export function cancelOnly(jobId: string, lang: string): InlineKeyboard {
  return { inline_keyboard: [[{ text: label(lang, "btn_cancel"), callback_data: jobCb(jobId, "can") }]] };
}

export function failedKeyboard(jobId: string, lang: string, canRetry = true): InlineKeyboard {
  const row: InlineButton[] = [];
  if (canRetry) row.push({ text: label(lang, "btn_retry"), callback_data: jobCb(jobId, "rt") });
  row.push({ text: label(lang, "btn_delete"), callback_data: jobCb(jobId, "del") });
  return { inline_keyboard: [row] };
}

export function decisionKeyboard(jobId: string, lang: string, mtAvailable: boolean): InlineKeyboard {
  const kb: InlineButton[][] = [[{ text: label(lang, "btn_wait"), callback_data: jobCb(jobId, "dec", "retry") }]];
  if (mtAvailable) kb.push([{ text: label(lang, "btn_use_mt"), callback_data: jobCb(jobId, "dec", "mt") }]);
  kb.push([{ text: label(lang, "btn_cancel"), callback_data: jobCb(jobId, "dec", "cancel") }]);
  return { inline_keyboard: kb };
}

export function historyKeyboard(jobs: JobRow[], lang: string): InlineKeyboard {
  const kb: InlineButton[][] = [];
  for (const j of jobs) {
    const icon = j.status === "COMPLETED" ? "✅" : j.status === "FAILED" ? "❌" : j.status === "CANCELLED" ? "🛑" : "⏳";
    const name = j.original_filename.slice(0, 24);
    const row: InlineButton[] = [{ text: `${icon} ${name}`.slice(0, 40), callback_data: jobCb(j.job_id, "info") }];
    if (j.status === "COMPLETED" && j.output_r2_key) row.push({ text: "📥", callback_data: jobCb(j.job_id, "dl") });
    if (j.status === "FAILED") row.push({ text: "🔄", callback_data: jobCb(j.job_id, "rt") });
    row.push({ text: "🗑", callback_data: jobCb(j.job_id, "del") });
    kb.push(row);
  }
  kb.push([{ text: label(lang, "btn_translate"), callback_data: "m:new" }]);
  return { inline_keyboard: kb };
}

export function languageSettingsKeyboard(lang: string): InlineKeyboard {
  const kb: InlineButton[][] = [UI_LANGUAGES.map((l) => ({ text: l.label, callback_data: `u:${l.code}` }))];
  kb.push(...rows(LANGUAGES.map((l) => ({ text: `${l.flag} ${languageName(l.code, lang)}`, callback_data: `dt:${l.code}` })), 3));
  return { inline_keyboard: kb };
}

export function settingsKeyboard(user: UserRow, lang: string): InlineKeyboard {
  const cycle = <T extends string>(list: readonly T[], cur: T): T => list[(list.indexOf(cur) + 1) % list.length]!;
  return {
    inline_keyboard: [
      [{ text: `🎨 ${label(lang, `style_${user.default_style}`)}`, callback_data: `s:style:${cycle(TRANSLATION_STYLES, user.default_style)}` }],
      [{ text: `📖 ${label(lang, `genre_${user.default_genre}`)}`, callback_data: `s:genre:${cycle(GENRES, user.default_genre)}` }],
      [{ text: `⚖️ ${label(lang, `quality_${user.default_quality}`)}`, callback_data: `s:qlt:${cycle(QUALITY_PROFILES, user.default_quality)}` }],
      [{ text: `💳 ${user.default_cost_mode ? label(lang, `cost_${user.default_cost_mode}`) : label(lang, "auto")}`, callback_data: `s:cost:${cycle(["auto", "FREE", "ECONOMY", "QUALITY"] as const, user.default_cost_mode ?? "auto")}` }],
      [{ text: `📄 ${label(lang, `output_${user.output_mode}`)}`, callback_data: `s:out:${cycle(["professional", "simple", "both"] as const, user.output_mode)}` }],
      [{ text: `⚡️ MT: ${user.allow_mt ? label(lang, "on") : label(lang, "off")}`, callback_data: `s:mt:${user.allow_mt ? "0" : "1"}` }],
      [{ text: label(lang, "btn_language"), callback_data: "m:lang" }],
    ],
  };
}

// ============================================================================
// === module: telegram-draft ===
// ============================================================================
export const DRAFT_STEPS = ["target", "style", "genre", "quality", "consent"] as const;

export function receivedText(job: JobRow, lang: string): string {
  return t(lang, "received", {
    name: escapeHtml(job.original_filename),
    pages: job.page_count ?? t(lang, "unknown"),
    source: job.source_language ? `${getLanguage(job.source_language)?.flag ?? ""} ${languageName(job.source_language, lang)}`.trim() : t(lang, "unknown"),
    scanned: job.scanned ? t(lang, "scanned_notice") : "",
  });
}

export function consentText(job: JobRow, lang: string, env: Pick<Env, "RETENTION_HOURS">): string {
  return t(lang, "ask_consent", {
    name: escapeHtml(job.original_filename),
    source: job.source_language ? languageName(job.source_language, lang) : t(lang, "unknown"),
    target: languageName(job.target_language, lang),
    style: t(lang, `style_${job.translation_style ?? "fluent"}`),
    genre: t(lang, `genre_${job.genre ?? "other"}`),
    quality: t(lang, `quality_${job.quality_mode ?? "FREE"}`),
    hours: getConfig(env).retentionHours,
  });
}

/** Renders the current step of the pre-start wizard (all state lives in the job row). */
export function renderDraft(job: JobRow, env: Pick<Env, "RETENTION_HOURS">): { text: string; keyboard: InlineKeyboard } {
  const lang = job.ui_lang;
  switch (job.draft_step) {
    case "source":
      return { text: t(lang, "ask_source"), keyboard: languageGrid(job.job_id, "ssrc", lang, true) };
    case "style":
      return { text: t(lang, "ask_style"), keyboard: styleKeyboard(job, lang) };
    case "specialist": {
      const kb = cancelOnly(job.job_id, lang);
      kb.inline_keyboard.unshift([{ text: t(lang, "btn_back").replace(/\u200F/g, ""), callback_data: jobCb(job.job_id, "back") }]);
      return { text: t(lang, "ask_specialist"), keyboard: kb };
    }
    case "genre":
      return { text: t(lang, "ask_genre"), keyboard: genreKeyboard(job, lang) };
    case "quality":
      return { text: t(lang, "ask_quality"), keyboard: qualityKeyboard(job, lang) };
    case "consent":
      return { text: consentText(job, lang, env), keyboard: consentKeyboard(job, lang) };
    case "target":
    default: {
      const kb = languageGrid(job.job_id, "tgt", lang);
      kb.inline_keyboard.pop(); // no "back" on the first step: replace with source/cancel row
      kb.inline_keyboard.push([{ text: t(lang, "btn_change_source").replace(/\u200F/g, ""), callback_data: jobCb(job.job_id, "src") }]);
      kb.inline_keyboard.push([{ text: t(lang, "btn_cancel").replace(/\u200F/g, ""), callback_data: jobCb(job.job_id, "can") }]);
      return { text: `${receivedText(job, lang)}\n\n${t(lang, "ask_target")}`, keyboard: kb };
    }
  }
}

export function previousStep(job: JobRow): string {
  switch (job.draft_step) {
    case "style":
      return "target";
    case "specialist":
    case "genre":
      return "style";
    case "quality":
      return "genre";
    case "consent":
      return "quality";
    case "source":
      return job.quality_mode ? "consent" : "target";
    default:
      return "target";
  }
}

// ============================================================================
// === module: telegram-status ===
// ============================================================================
/** Pipeline stage index per status (used to render ✅ / ⏳ / 🕓). */
const STAGE: Record<JobStatus, number> = {
  PENDING: 0,
  DOWNLOADING: 0,
  EXTRACTING: 1,
  ANALYZING: 2,
  TRANSLATING: 3,
  REVIEWING: 4,
  GENERATING_PDF: 5,
  UPLOADING: 5,
  COMPLETED: 6,
  FAILED: -1,
  CANCELLED: -1,
};

export function renderStatusText(job: JobRow, lang: string): string {
  const stage = STAGE[job.status];
  const line = (idx: number, key: string, detail = ""): string => {
    const state = stage > idx ? "✅" : stage === idx ? "⏳" : "🕓";
    const word = stage > idx ? t(lang, "st_done") : stage === idx ? t(lang, "st_running") : t(lang, "st_waiting");
    return `${state} ${t(lang, key)}: ${word}${stage === idx ? detail : ""}`.replace(/\u200F/g, "");
  };
  const progress = (n: number) => (job.total_chunks > 0 ? ` (${n}/${job.total_chunks})` : "");
  const lines = [
    t(lang, "status_title", { name: escapeHtml(job.original_filename) }),
    "",
    line(-1, "step_check"),
    line(1, "step_extract", job.page_count ? ` (${job.page_count} p)` : ""),
    line(2, "step_analyze"),
    line(3, "step_translate", progress(job.completed_chunks)),
    line(4, "step_review", progress(job.reviewed_chunks)),
    line(5, "step_pdf"),
  ];
  if (job.estimated_cost_usd > 0) lines.push("", t(lang, "status_cost", { cost: job.estimated_cost_usd.toFixed(3) }));
  return lang === "fa" ? lines.map((l) => (l ? `\u200F${l.replace(/\u200F/g, "")}` : l)).join("\n") : lines.join("\n");
}

export interface NotifyOptions {
  force?: boolean;
  text?: string;
  keyboard?: InlineKeyboard;
}

/**
 * Updates the single status message of a job (edits it in place). Throttled so users are not spammed and
 * Telegram rate limits are respected, unless `force` is set (state changes that matter).
 */
export async function updateStatusMessage(env: Env, jobOrId: JobRow | string, opts: NotifyOptions = {}, tg = new TelegramClient(env.TELEGRAM_BOT_TOKEN)): Promise<void> {
  const job = typeof jobOrId === "string" ? await getJob(env.DB, jobOrId) : jobOrId;
  if (!job) return;
  const cfg = getConfig(env);
  const now = Date.now();
  if (!opts.force && now - job.last_notify_at < cfg.statusMinIntervalMs) return;
  const text = opts.text ?? renderStatusText(job, job.ui_lang);
  const terminal = ["COMPLETED", "FAILED", "CANCELLED"].includes(job.status);
  const keyboard = opts.keyboard ?? (terminal ? { inline_keyboard: [] } : cancelOnly(job.job_id, job.ui_lang));
  try {
    if (job.status_message_id) {
      await tg.editMessage(job.chat_id, job.status_message_id, text, keyboard);
    } else {
      const msg = await tg.sendMessage(job.chat_id, text, keyboard);
      await updateJob(env.DB, job.job_id, { status_message_id: msg.message_id });
    }
    await updateJob(env.DB, job.job_id, { last_notify_at: now });
  } catch (e) {
    // Status messages are best-effort; never fail a job because Telegram hiccupped.
    console.warn(JSON.stringify({ level: "warn", event: "status update failed", job: job.job_id, err: String(e).slice(0, 120) }));
  }
}
