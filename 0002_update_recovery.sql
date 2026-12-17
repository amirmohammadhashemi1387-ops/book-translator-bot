-- Recoverable Telegram update tracking (replaces the old "processed_updates" table).
--
-- Old behaviour: update_id was stored BEFORE processing, so a crash/failure meant the update was lost forever.
-- New behaviour: every update is stored with a status and its payload:
--   PROCESSING  claimed by a worker invocation; "locked_until" is a lease. After the lease expires the update may be re-claimed.
--   DONE        processed successfully (payload is erased for privacy). Replays are ignored.
--   FAILED      processing threw an error; will be retried by the cron (every 5 minutes) up to the max attempts.
--   DEAD        gave up after the max attempts (the user was notified). Kept for diagnostics.

DROP TABLE IF EXISTS processed_updates;

CREATE TABLE IF NOT EXISTS telegram_updates (
  update_id INTEGER PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'PROCESSING',
  attempts INTEGER NOT NULL DEFAULT 1,
  payload TEXT NOT NULL DEFAULT '',
  locked_until INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_updates_status ON telegram_updates (status, updated_at);
