-- Book Translator Bot - initial schema (Cloudflare D1 / SQLite)
-- Idempotent: every statement can be re-run safely (IF NOT EXISTS / INSERT OR IGNORE).
-- Timestamps are ISO-8601 UTC strings unless a column name ends in _ms.

CREATE TABLE IF NOT EXISTS users (
  telegram_user_id INTEGER PRIMARY KEY,
  username TEXT,
  ui_lang TEXT NOT NULL DEFAULT 'fa',
  default_target TEXT NOT NULL DEFAULT 'fa',
  default_style TEXT NOT NULL DEFAULT 'fluent',
  default_genre TEXT NOT NULL DEFAULT 'other',
  default_quality TEXT NOT NULL DEFAULT 'FREE',
  default_cost_mode TEXT,
  output_mode TEXT NOT NULL DEFAULT 'professional',
  allow_mt INTEGER NOT NULL DEFAULT 0,
  specialist_topic TEXT,
  specialist_terms TEXT,
  banned INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
  job_id TEXT PRIMARY KEY,
  telegram_user_id INTEGER NOT NULL,
  chat_id INTEGER NOT NULL,
  original_filename TEXT NOT NULL,
  file_id TEXT,
  file_unique_id TEXT,
  file_size INTEGER NOT NULL DEFAULT 0,
  source_language TEXT,
  source_language_auto TEXT,
  target_language TEXT,
  translation_style TEXT,
  genre TEXT,
  quality_mode TEXT,
  cost_mode TEXT,
  output_mode TEXT NOT NULL DEFAULT 'professional',
  allow_mt INTEGER NOT NULL DEFAULT 0,
  specialist_topic TEXT,
  specialist_terms TEXT,
  provider_used TEXT,
  model_used TEXT,
  page_count INTEGER,
  scanned INTEGER NOT NULL DEFAULT 0,
  completed_chunks INTEGER NOT NULL DEFAULT 0,
  total_chunks INTEGER NOT NULL DEFAULT 0,
  reviewed_chunks INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  draft_step TEXT NOT NULL DEFAULT 'target',
  awaiting_input TEXT,
  ui_lang TEXT NOT NULL DEFAULT 'fa',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  error_code TEXT,
  error_message TEXT,
  input_r2_key TEXT,
  output_r2_key TEXT,
  consent_at TEXT,
  confirmed_at TEXT,
  status_message_id INTEGER,
  last_notify_at INTEGER NOT NULL DEFAULT 0,
  budget_usd REAL NOT NULL DEFAULT 0,
  estimated_cost_usd REAL NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  avg_quality REAL,
  low_quality_chunks INTEGER NOT NULL DEFAULT 0,
  output_parts INTEGER NOT NULL DEFAULT 0,
  workflow_instance_id TEXT,
  style_notes TEXT,
  budget_warned INTEGER NOT NULL DEFAULT 0,
  blocked_reason TEXT,
  expires_at TEXT,
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_jobs_user ON jobs (telegram_user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs (status);
CREATE INDEX IF NOT EXISTS idx_jobs_expiry ON jobs (expires_at);

CREATE TABLE IF NOT EXISTS chunks (
  job_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  chapter_idx INTEGER NOT NULL,
  chunk_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  source_hash TEXT NOT NULL,
  token_estimate INTEGER NOT NULL DEFAULT 0,
  provider TEXT,
  model TEXT,
  quality_score REAL,
  qa_issues INTEGER NOT NULL DEFAULT 0,
  revisions INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  r2_key TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (job_id, idx)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_chunks_chunk_id ON chunks (chunk_id);

-- Per-book translation memory (glossary, names, rules)
CREATE TABLE IF NOT EXISTS tm_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  source TEXT NOT NULL,
  target TEXT NOT NULL,
  approved INTEGER NOT NULL DEFAULT 0,
  UNIQUE (job_id, kind, source)
);

CREATE TABLE IF NOT EXISTS chapter_summaries (
  job_id TEXT NOT NULL,
  chapter_idx INTEGER NOT NULL,
  summary TEXT NOT NULL,
  PRIMARY KEY (job_id, chapter_idx)
);

CREATE TABLE IF NOT EXISTS provider_config (
  provider_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  priority INTEGER NOT NULL DEFAULT 100,
  model TEXT NOT NULL,
  rpm_limit INTEGER NOT NULL DEFAULT 10,
  max_output_tokens INTEGER NOT NULL DEFAULT 4096,
  context_window INTEGER NOT NULL DEFAULT 8192,
  timeout_ms INTEGER NOT NULL DEFAULT 90000,
  max_retries INTEGER NOT NULL DEFAULT 2,
  cost_in_per_m REAL NOT NULL DEFAULT 0,
  cost_out_per_m REAL NOT NULL DEFAULT 0,
  daily_request_limit INTEGER NOT NULL DEFAULT 0,
  daily_token_limit INTEGER NOT NULL DEFAULT 0,
  is_free INTEGER NOT NULL DEFAULT 0,
  temperature REAL,
  health_status TEXT NOT NULL DEFAULT 'unknown',
  health_checked_at TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  disabled_until TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS provider_usage (
  day TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  rate_limited INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  latency_ms_total INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, provider_id)
);

CREATE TABLE IF NOT EXISTS benchmark_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  model TEXT NOT NULL,
  sample_id TEXT NOT NULL,
  target_lang TEXT NOT NULL,
  style TEXT NOT NULL,
  semantic REAL,
  fluency REAL,
  terminology REAL,
  tone REAL,
  completeness REAL,
  grammar REAL,
  consistency REAL,
  overall REAL,
  latency_ms INTEGER,
  error TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bench_provider ON benchmark_results (provider_id, created_at);

CREATE TABLE IF NOT EXISTS rate_counters (
  key TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (key, window_start)
);

CREATE TABLE IF NOT EXISTS error_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  scope TEXT NOT NULL,
  job_id TEXT,
  code TEXT NOT NULL,
  message TEXT NOT NULL
);

-- Default provider settings. Model ids and prices are DEFAULTS taken from the providers'
-- public documentation at the time of writing and MUST be re-verified before production use
-- (they can be changed at runtime from the admin panel / Telegram admin commands).
INSERT OR IGNORE INTO provider_config
 (provider_id, kind, enabled, priority, model, rpm_limit, max_output_tokens, context_window, timeout_ms, max_retries, cost_in_per_m, cost_out_per_m, daily_request_limit, daily_token_limit, is_free, temperature, updated_at)
VALUES
 ('gemini','llm',1,10,'gemini-3.5-flash-lite',10,16384,1048576,120000,2,0.30,2.50,0,0,1,NULL,datetime('now')),
 ('groq','llm',1,20,'openai/gpt-oss-120b',30,8192,131072,90000,2,0.15,0.60,0,0,1,0.3,datetime('now')),
 ('cloudflare-ai','llm',1,25,'@cf/meta/llama-3.3-70b-instruct-fp8-fast',30,4096,24000,90000,2,0.293,2.253,0,0,1,0.3,datetime('now')),
 ('openrouter','llm',1,30,'openrouter/free',15,4096,32768,120000,2,0,0,200,0,1,0.3,datetime('now')),
 ('mistral','llm',1,40,'mistral-small-latest',30,8192,32768,90000,2,0.10,0.30,0,0,0,0.3,datetime('now')),
 ('openai-compatible','llm',1,45,'custom',30,8192,32768,120000,2,0,0,0,0,0,0.3,datetime('now')),
 ('cloudflare-mt','mt',1,60,'@cf/meta/m2m100-1.2b',30,4096,4096,60000,2,0,0,0,0,1,NULL,datetime('now')),
 ('deepl','mt',1,50,'deepl-nmt',60,0,0,60000,2,25,25,0,0,1,NULL,datetime('now')),
 ('azure','mt',1,52,'azure-translator-v3',60,0,0,60000,2,10,10,0,0,1,NULL,datetime('now')),
 ('google-translate','mt',1,54,'nmt-v2',60,0,0,60000,2,20,20,0,0,1,NULL,datetime('now')),
 ('amazon-translate','mt',1,56,'aws-translate',60,0,0,60000,2,15,15,0,0,0,NULL,datetime('now'));
