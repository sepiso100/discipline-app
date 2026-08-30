-- DISCIPLINE app — D1 schema
-- Run this once in Cloudflare dashboard: D1 > your database > Console > paste and run

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS missions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'NOT STARTED',
  target TEXT,
  next_action TEXT,
  size_minutes INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS friction_log (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  mission_id TEXT,
  mission_title TEXT,
  domain TEXT,
  friction_type TEXT NOT NULL,
  attempted_action TEXT,
  outcome TEXT NOT NULL,
  intervention_applied TEXT,
  intervention_worked INTEGER,
  timestamp TEXT NOT NULL,
  hour INTEGER,
  FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS patterns (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  friction_type TEXT NOT NULL,
  summary TEXT NOT NULL,
  rule_text TEXT NOT NULL,
  detected_at TEXT NOT NULL,
  sample_size INTEGER,
  FOREIGN KEY (user_id) REFERENCES users(id)
);

-- Stage 2: every mission attempt (success OR miss), with time and size,
-- so the pattern engine can find time-of-day and size correlations,
-- not just friction-type frequency.
CREATE TABLE IF NOT EXISTS attempt_log (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  mission_id TEXT,
  outcome TEXT NOT NULL,          -- 'SUCCESS' | 'MISSED'
  hour INTEGER NOT NULL,          -- 0-23, when the attempt was resolved
  time_bucket TEXT NOT NULL,      -- 'MORNING' | 'AFTERNOON' | 'EVENING' | 'NIGHT'
  size_minutes INTEGER,           -- estimated size of the action, minutes (nullable if unknown)
  timestamp TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS idx_attempts_user ON attempt_log(user_id);

CREATE INDEX IF NOT EXISTS idx_missions_user ON missions(user_id);
CREATE INDEX IF NOT EXISTS idx_friction_user ON friction_log(user_id);
CREATE INDEX IF NOT EXISTS idx_patterns_user ON patterns(user_id);
