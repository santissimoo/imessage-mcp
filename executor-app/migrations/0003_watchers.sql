CREATE TABLE watchers (
  id TEXT PRIMARY KEY NOT NULL,
  t3_thread TEXT NOT NULL,
  target TEXT NOT NULL,
  chat_id INTEGER,
  sender TEXT,
  label TEXT,
  webhook_url TEXT NOT NULL,
  require_ack INTEGER NOT NULL DEFAULT 0 CHECK (require_ack IN (0, 1)),
  include_message_text INTEGER NOT NULL DEFAULT 1 CHECK (include_message_text IN (0, 1)),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  last_seen_rowid INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  wakes INTEGER NOT NULL DEFAULT 0,
  last_event_at INTEGER,
  last_polled_at INTEGER,
  last_ok_at INTEGER,
  last_error TEXT,
  error_count INTEGER NOT NULL DEFAULT 0,
  last_delivery_error TEXT,
  created_at INTEGER NOT NULL,
  CHECK (chat_id IS NOT NULL OR sender IS NOT NULL),
  UNIQUE (t3_thread, target)
);

INSERT INTO watchers (id, t3_thread, target, chat_id, webhook_url, include_message_text, last_seen_rowid, expires_at, wakes, last_polled_at, last_ok_at, last_error, error_count, created_at)
SELECT 'msgw_' || lower(hex(randomblob(8))), t3_thread, 'chat:' || CAST(chat_id AS INTEGER), chat_id, webhook_url, include_message_text, last_seen_rowid, expires_at, wakes, last_polled_at, last_ok_at, last_error, error_count,
  CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
FROM watches;

DROP TABLE watches;

CREATE TABLE watcher_events (
  watcher_id TEXT NOT NULL,
  event_key TEXT NOT NULL,
  chat_id INTEGER,
  after_rowid INTEGER NOT NULL,
  latest_rowid INTEGER NOT NULL,
  message_count INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'awaiting_ack', 'acked', 'exhausted')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  last_posted_at INTEGER,
  last_status TEXT,
  acked_at INTEGER,
  exhausted_at INTEGER,
  PRIMARY KEY (watcher_id, event_key)
);

CREATE INDEX watcher_events_due ON watcher_events (state, next_attempt_at);
