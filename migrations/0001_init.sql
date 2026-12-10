-- 提供版 D1 スキーマ（全業務テーブルに user_id。時刻は ISO8601 の JST 表記 '2026-12-09T23:59:00+09:00'）
CREATE TABLE users (
  id TEXT PRIMARY KEY,                 -- 'u_' + ランダム
  display_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','left')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- kind: full=スクリプト＋Muse（読み書き） / view=Space・ICS用（読み取りのみ）
CREATE TABLE tokens (
  hash TEXT PRIMARY KEY,               -- SHA-256(hex)。平文は持たない
  user_id TEXT NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL CHECK (kind IN ('full','view')),
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  revoked_at TEXT
);
CREATE INDEX tokens_user ON tokens(user_id);

CREATE TABLE terms (
  id TEXT PRIMARY KEY,                 -- '2026-後期'
  starts_on TEXT NOT NULL,
  ends_on TEXT NOT NULL
);

CREATE TABLE courses (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  term_id TEXT NOT NULL,
  source TEXT NOT NULL,                -- 'campusweb' | 'lms' | 'muse'
  source_id TEXT NOT NULL,
  title TEXT NOT NULL,
  teacher TEXT, room TEXT,
  weekday INTEGER, period INTEGER,     -- 1=月, 時限
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (user_id, source, source_id)
);

CREATE TABLE sessions (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  term_id TEXT NOT NULL,
  course_title TEXT,
  source TEXT NOT NULL, source_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('class','cancel','ondemand','change','exam','event')),
  title TEXT NOT NULL,
  starts_at TEXT NOT NULL, ends_at TEXT,
  room TEXT, note TEXT,
  estimated INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (user_id, source, source_id)
);
CREATE INDEX sessions_user_time ON sessions(user_id, starts_at);

CREATE TABLE tasks (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  term_id TEXT NOT NULL,
  course_title TEXT,
  source TEXT NOT NULL, source_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'assignment' CHECK (kind IN ('assignment','quiz','form','report','other')),
  title TEXT NOT NULL,
  due_at TEXT,
  estimated INTEGER NOT NULL DEFAULT 0, -- 1 なら表示で必ず【推定】
  url TEXT, note TEXT,
  done_at TEXT, done_by TEXT,           -- 'lms' | 'user' | 'muse'。一度付いた完了は取り込みで消さない
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (user_id, source, source_id)
);
CREATE INDEX tasks_user_due ON tasks(user_id, done_at, due_at);

CREATE TABLE bulletins (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  term_id TEXT NOT NULL,
  source TEXT NOT NULL, source_id TEXT NOT NULL,
  course_title TEXT, title TEXT NOT NULL,
  body TEXT,                            -- 先頭2,000字まで（容量対策）
  posted_at TEXT, url TEXT,
  triaged_at TEXT,
  UNIQUE (user_id, source, source_id)
);

CREATE TABLE materials (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  term_id TEXT NOT NULL,
  source TEXT NOT NULL, source_id TEXT NOT NULL,
  course_title TEXT, title TEXT NOT NULL, url TEXT,
  no_download INTEGER NOT NULL DEFAULT 0, -- 「ダウンロードしないで」の資料
  read_at TEXT,
  UNIQUE (user_id, source, source_id)
);

-- 読めなかった情報源（原則3）。朝の報告で必ず出す
CREATE TABLE alerts (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  source TEXT NOT NULL, target TEXT NOT NULL, message TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at TEXT,
  UNIQUE (user_id, source, target)
);

CREATE TABLE logs (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL,
  job TEXT NOT NULL, result TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX logs_user_time ON logs(user_id, created_at);

-- LMS iCal（URL は AES-GCM で暗号化して保存）
CREATE TABLE ical_feeds (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  url_enc TEXT NOT NULL,
  last_run_at TEXT, last_ok_at TEXT, fail_count INTEGER NOT NULL DEFAULT 0, last_error TEXT
);

-- ICS 配信用の推測できないキー（再発行可）
CREATE TABLE ics_keys (
  hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), active INTEGER NOT NULL DEFAULT 1
);

-- 書き込み件数の1日上限（1人の暴走で全員の無料枠を使い切らない）
CREATE TABLE usage (
  user_id TEXT NOT NULL, day TEXT NOT NULL, rows INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);
