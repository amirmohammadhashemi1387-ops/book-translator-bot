# 📚 Book Translator Bot — ربات تلگرام ترجمه کتاب (Cloudflare)

کاربر یک فایل **PDF** برای ربات می‌فرستد، زبان مقصد / سبک ترجمه / ژانر / کیفیت را انتخاب می‌کند، تأیید می‌کند که اجازهٔ پردازش فایل را دارد و در پایان یک **PDF ترجمه‌شده** (راست‌چین، با فونت وزیرمتن) دریافت می‌کند.

* آدرس Worker: `https://book-translator-bot.lycorising.workers.dev`
* آدرس Webhook: `https://book-translator-bot.lycorising.workers.dev/telegram/webhook`
* دیتابیس D1: نام `book-translator` — Binding: `DB`

> راهنمای کامل مرحله‌به‌مرحله برای گوشی اندروید (با دکمه‌های دقیق) در همان صفحه‌ای است که این فایل‌ها را از آن دانلود کردید.

---

## همه‌چیز روی Cloudflare اجرا می‌شود

| بخش | کاربرد | Binding |
|---|---|---|
| Worker | دریافت Webhook تلگرام، پنل مدیریت، Cron | — |
| **Workflows** | پردازش طولانی و **ماندگار** ترجمه کتاب (مرحله‌به‌مرحله، با تلاش مجدد و ادامه پس از خطا) | `BOOK_WORKFLOW` |
| D1 | کاربران، کارها، تکه‌های ترجمه، حافظهٔ ترجمه، آمار، وضعیت Updateها | `DB` |
| R2 | ذخیرهٔ خصوصی PDF ورودی، تکه‌ها و خروجی | `BUCKET` |
| Workers AI | یکی از ارائه‌دهندگان ترجمه (اختیاری، بدون کلید) | `AI` |
| Browser Run | ساخت PDF فارسی از HTML با Chromium | `BROWSER` |

خط لولهٔ کار: `استخراج متن (unpdf)` → `تحلیل ساختار` → `حافظهٔ کتاب (اصطلاحات/سبک)` → `ترجمهٔ دسته‌ای فصل‌به‌فصل` → `بازبینی (قواعد + مدل مستقل)` → `ساخت PDF` → `ارسال به کاربر` → `حذف فایل‌ها پس از ۲۴ ساعت`.

## فایل‌های پروژه (همه در ریشهٔ Repository؛ بدون پوشه)

| فایل | محتوا |
|---|---|
| `worker.ts` | **نقطهٔ ورود Worker** (`fetch` + `scheduled`)، نگهداری/بازیابی، پنل مدیریت وب |
| `bot.ts` | منطق ربات: Webhook قابل‌بازیابی، پردازش Update، دریافت PDF، دستورات، تحویل خروجی، دستورات مدیر |
| `telegram.ts` | کلاینت Telegram API، پیام‌ها (فارسی/انگلیسی)، کیبوردها، ویزارد انتخاب، پیام وضعیت |
| `workflows.ts` | Workflow `book-translation` (کلاس `BookWorkflow`) و مرحله‌های idempotent آن |
| `translation.ts` | تکه‌بندی، روتر مدل‌ها، مترجم، حافظهٔ ترجمه، کنترل کیفیت، بنچمارک |
| `providers.ts` | رابط ارائه‌دهنده + پرامپت‌ها + آداپتورها (Gemini، Groq، OpenRouter، Mistral، OpenAI-compatible، Workers AI، DeepL، Azure، Google، Amazon) |
| `pdf.ts` | اعتبارسنجی PDF، استخراج متن، تحلیل صفحه/ساختار، OCR، ساخت HTML، رندر، بررسی خروجی |
| `database.ts` | کار با D1، ریپازیتوری‌ها، ردیابی Updateها، **ساخت خودکار جدول‌ها** |
| `security.ts` | محدودیت نرخ، اعتبارسنجی ورودی، احراز هویت Webhook/ادمین |
| `config.ts` | نوع‌ها، تنظیمات (متغیرهای محیطی)، زبان‌ها |
| `utils.ts` | ابزارهای کمکی (خطا، شناسه، لاگ، retry، متن، R2) |
| `0001_initial.sql`, `0002_update_recovery.sql` | ساختار دیتابیس (قابل اجرای مجدد) |
| `Vazirmatn-Variable.woff2` | فونت وزیرمتن (مجوز SIL OFL) برای PDF |
| `globals.d.ts`, `tsconfig.json` | تعریف نوع‌ها (فقط برای ویرایشگر) |
| `package.json`, `package-lock.json`, `wrangler.jsonc` | وابستگی‌ها و تنظیمات Cloudflare |

## اصلاح‌های نسبت به نسخهٔ قبلی

1. **فایل‌ها داخل `worker.zip` بودند** و `wrangler.jsonc` ریشه به `src/index.ts` اشاره می‌کرد که در Repository وجود نداشت. اکنون همه‌چیز در ریشه است و `main` برابر `worker.ts` است.
2. **ثبت Update قبل از پردازش** (باگ اصلی): قبلاً `update_id` ثبت می‌شد و اگر پردازش شکست می‌خورد، Update برای همیشه از دست می‌رفت. اکنون هر Update با وضعیت ذخیره می‌شود:
   `PROCESSING` ← (موفق) `DONE` | (خطا) `FAILED` ← (Cron هر ۵ دقیقه، حداکثر ۳ تلاش) `DONE` یا `DEAD`.
   اگر Worker وسط کار از بین برود، پس از پایان «اجارهٔ ۵ دقیقه‌ای» Update دوباره برداشته می‌شود. اگر D1 در دسترس نباشد، پاسخ `503` داده می‌شود تا تلگرام خودش دوباره بفرستد. محتوای پیام پس از موفقیت از دیتابیس پاک می‌شود.
3. خطاهای موقت دیگر بی‌صدا قورت داده نمی‌شوند؛ فقط خطاهای دائمی (۴۰۰/۴۰۳ تلگرام) «رسیدگی‌شده» حساب می‌شوند. توکن اشتباه (۴۰۱) دوباره تلاش می‌شود.
4. کارهای دریافت فایل که وسط راه قطع شده‌اند هر ۵ دقیقه شناسایی و `FAILED` می‌شوند تا کاربر بتواند دوباره بفرستد.
5. **ساخت خودکار دیتابیس**: Worker در اولین درخواست جدول‌ها را می‌سازد (`CREATE TABLE IF NOT EXISTS`)؛ نیازی به اجرای دستی Migration نیست. فایل‌های SQL هنوز برای اجرای دستی/`wrangler d1 migrations apply` معتبرند.
6. دکمهٔ **«Register webhook»** در پنل `/admin` (برای گوشی؛ بدون `curl`) و آدرس `/admin/webhook-info` برای بررسی وضعیت Webhook. صفحهٔ `/` و `/health` پاسخ مشخص می‌دهند.
7. Cron دوم (`*/5 * * * *`) برای بازیابی افزوده شد؛ Cron ساعتی نگهداری (`17 * * * *`) سر جایش است.

## Secrets (فقط در داشبورد Cloudflare؛ هرگز در GitHub)

Worker ← **Settings** ← **Variables and Secrets** ← **Add** ← نوع **Secret**:

| نام | الزامی؟ | توضیح |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | ✅ | توکن از BotFather |
| `TELEGRAM_WEBHOOK_SECRET` | ✅ | رشتهٔ تصادفی ۱۶ تا ۶۴ نویسه، فقط `A-Z a-z 0-9 _ -` |
| `ADMIN_PANEL_TOKEN` | ✅ | رمز پنل `/admin` (حداقل ۱۲ نویسه) |
| `ADMIN_TELEGRAM_IDS` | ✅ | شناسهٔ عددی تلگرام شما (چند مدیر: با کاما) |
| `GEMINI_API_KEY` | پیشنهادی | کلید Google AI Studio (دارای سهمیهٔ رایگان) |
| `GROQ_API_KEY`, `OPENROUTER_API_KEY`, `MISTRAL_API_KEY` | اختیاری | ارائه‌دهندگان LLM بیشتر |
| `OPENAI_COMPAT_API_KEY`, `OPENAI_COMPAT_BASE_URL`, `OPENAI_COMPAT_MODEL` | اختیاری | هر سرویس سازگار با OpenAI |
| `DEEPL_API_KEY`, `AZURE_TRANSLATOR_KEY` (+`AZURE_TRANSLATOR_REGION`), `GOOGLE_TRANSLATE_API_KEY`, `AWS_ACCESS_KEY_ID`+`AWS_SECRET_ACCESS_KEY` | اختیاری | ترجمهٔ ماشینی (فقط با اجازهٔ صریح کاربر) |
| `MISTRAL_API_KEY` + در `wrangler.jsonc` مقدار `"OCR_PROVIDER": "mistral-ocr"` | اختیاری | OCR برای PDF اسکن‌شده |

با کامپیوتر: `npx wrangler secret put TELEGRAM_BOT_TOKEN` و بقیه به همین شکل.
Workers AI (`cloudflare-ai`) بدون کلید کار می‌کند، اما کیفیت ترجمهٔ فارسی آن از Gemini پایین‌تر است.

## منابع لازم در Cloudflare (یک‌بار)

1. D1 به نام **`book-translator`** (شناسهٔ ثبت‌شده در `wrangler.jsonc`: `8582fb54-ba0c-423b-be65-e9d893e4954a` — از Repository قبلی برداشته شده؛ در داشبورد تطبیق دهید).
2. R2 Bucket به نام **`book-translator-files`**.
3. پلن **Workers Paid** (تجزیهٔ PDF و تعداد درخواست‌های داخلی از سقف پلن رایگان بیشتر است).

## دستورات مدیر (در تلگرام، فقط ادمین‌ها)

`/admin stats | providers | enable|disable <p> | priority <p> <n> | model <p> <id> | limit <p> rpm|daily <n> | health <p|all> | benchmark <p> | bench-results | errors | ban|unban <id> | config`

## محدودیت‌های شناخته‌شده (صادقانه)

* ساخت PDF با Browser Run روی Cloudflare واقعی تست نشده؛ پس از Deploy یک PDF کوچک بفرستید و خروجی را بررسی کنید (اتصال حروف فارسی، نیم‌فاصله).
* شناسه و قیمت مدل‌ها در جدول `provider_config` پیش‌فرض‌اند و باید با مستندات رسمی تطبیق داده شوند (`/admin health all`).
* خروجی یک کتاب **بازچینی‌شده** است (جلد، فهرست، فصل، شماره صفحه)؛ تصاویر و چیدمان دقیق PDF اصلی منتقل نمی‌شوند.
* PDF اسکن‌شده بدون OCR پردازش نمی‌شود؛ ربات هرگز متن را حدس نمی‌زند.
* امتیاز کیفیت فقط یک تخمین است.
* DeepL از فارسی پشتیبانی نمی‌کند؛ روتر آن را برای فارسی کنار می‌گذارد.

## مجوزها

فونت Vazirmatn تحت SIL Open Font License 1.1 است. کاربر مسئول داشتن حق پردازش فایل‌هایی است که می‌فرستد.
