// server/db.js
// Single SQLite connection for the whole app. better-sqlite3 is synchronous,
// which keeps route handlers simple (no callback/promise juggling) and is
// plenty fast for an app of this size (thousands of users, not millions).
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const DATA_DIR = path.join(__dirname, '..', 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const DB_PATH = process.env.DB_PATH || path.join(DATA_DIR, 'app.db');
const db = new Database(DB_PATH);

// WAL mode: better concurrent read/write behaviour, safer against corruption
// on unclean shutdowns than the default rollback journal.
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  name                  TEXT NOT NULL,
  email                 TEXT NOT NULL UNIQUE,
  password_hash         TEXT NOT NULL,
  role                  TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('user','admin')),
  daily_goal            INTEGER NOT NULL DEFAULT 15,
  email_verified        INTEGER NOT NULL DEFAULT 0,
  verify_token_hash     TEXT,
  verify_token_expires  TEXT,
  created_at            TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS questions (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id       INTEGER REFERENCES users(id) ON DELETE CASCADE,
  is_shared      INTEGER NOT NULL DEFAULT 0,
  subject        TEXT NOT NULL DEFAULT 'General',
  topic          TEXT NOT NULL DEFAULT 'Uncategorised',
  subtopic       TEXT NOT NULL DEFAULT '',
  month          TEXT NOT NULL DEFAULT '',
  month_slug     TEXT NOT NULL DEFAULT '',
  difficulty     TEXT NOT NULL DEFAULT 'Medium' CHECK(difficulty IN ('Easy','Medium','Hard')),
  question_type  TEXT NOT NULL DEFAULT 'Direct' CHECK(question_type IN ('Matching','Assertion-Reason','Chronology','Multi-Statement','Direct')),
  hacked_trick_used TEXT NOT NULL DEFAULT '',
  question       TEXT NOT NULL,
  options        TEXT NOT NULL,
  correct_index  INTEGER NOT NULL,
  explanation    TEXT NOT NULL DEFAULT '',
  source         TEXT NOT NULL DEFAULT '',
  date_added     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_questions_owner ON questions(owner_id);
CREATE INDEX IF NOT EXISTS idx_questions_shared ON questions(is_shared);
CREATE INDEX IF NOT EXISTS idx_questions_subject ON questions(subject);
CREATE INDEX IF NOT EXISTS idx_questions_topic ON questions(topic);
CREATE INDEX IF NOT EXISTS idx_questions_month_slug ON questions(month_slug);
CREATE INDEX IF NOT EXISTS idx_questions_shared_subject ON questions(is_shared, subject);

CREATE TABLE IF NOT EXISTS question_history (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  question_id   INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  question      TEXT,
  options       TEXT,
  correct_index INTEGER,
  explanation   TEXT,
  edited_on     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_history_question ON question_history(question_id);

CREATE TABLE IF NOT EXISTS progress (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  question_id   INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  attempts      INTEGER NOT NULL DEFAULT 0,
  correct       INTEGER NOT NULL DEFAULT 0,
  wrong         INTEGER NOT NULL DEFAULT 0,
  last_correct  INTEGER,
  marked        INTEGER NOT NULL DEFAULT 0,
  sr_interval   INTEGER NOT NULL DEFAULT 0,
  sr_ease       REAL NOT NULL DEFAULT 2.5,
  sr_reps       INTEGER NOT NULL DEFAULT 0,
  sr_due_date   TEXT,
  root_cause_tag TEXT CHECK(root_cause_tag IS NULL OR root_cause_tag IN (
    'Type A: Knowledge Gap','Type B: Revision Void','Type C: Logic Fail','Type D: Trick Failure','Type E: Silly Mistake'
  )),
  UNIQUE(user_id, question_id)
);
CREATE INDEX IF NOT EXISTS idx_progress_user ON progress(user_id);
CREATE INDEX IF NOT EXISTS idx_progress_question ON progress(question_id);

CREATE TABLE IF NOT EXISTS agg_stats (
  question_id INTEGER PRIMARY KEY REFERENCES questions(id) ON DELETE CASCADE,
  attempts    INTEGER NOT NULL DEFAULT 0,
  wrong       INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS daily_log (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date    TEXT NOT NULL,
  count   INTEGER NOT NULL DEFAULT 0,
  UNIQUE(user_id, date)
);
CREATE INDEX IF NOT EXISTS idx_daily_user ON daily_log(user_id);
`);

// Migration for databases created before email verification was added —
// CREATE TABLE IF NOT EXISTS above is a no-op on an existing users table,
// so any new columns need to be added by hand for upgraders.
const userColumns = new Set(db.prepare('PRAGMA table_info(users)').all().map((c) => c.name));
if (!userColumns.has('email_verified')) {
  db.exec('ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0');
  // Existing accounts predate verification — treat them as already verified
  // so nobody already using the app gets locked out by this upgrade.
  db.exec('UPDATE users SET email_verified = 1');
}
if (!userColumns.has('verify_token_hash')) {
  db.exec('ALTER TABLE users ADD COLUMN verify_token_hash TEXT');
}
if (!userColumns.has('verify_token_expires')) {
  db.exec('ALTER TABLE users ADD COLUMN verify_token_expires TEXT');
}

// Migration for databases created before question-type / trick / root-cause
// tagging was added. SQLite's ALTER TABLE ADD COLUMN can't attach a CHECK
// constraint retroactively, so these are validated at the application layer
// instead (see server/utils/validators.js) for upgraded databases.
const questionColumns = new Set(db.prepare('PRAGMA table_info(questions)').all().map((c) => c.name));
if (!questionColumns.has('question_type')) {
  db.exec("ALTER TABLE questions ADD COLUMN question_type TEXT NOT NULL DEFAULT 'Direct'");
}
if (!questionColumns.has('hacked_trick_used')) {
  db.exec("ALTER TABLE questions ADD COLUMN hacked_trick_used TEXT NOT NULL DEFAULT ''");
}
// Runs every startup regardless of whether the column pre-existed (fresh
// install) or was just added above (upgrade) — CREATE INDEX IF NOT EXISTS
// is cheap and idempotent either way.
db.exec('CREATE INDEX IF NOT EXISTS idx_questions_type ON questions(question_type)');

const progressColumns = new Set(db.prepare('PRAGMA table_info(progress)').all().map((c) => c.name));
if (!progressColumns.has('root_cause_tag')) {
  db.exec('ALTER TABLE progress ADD COLUMN root_cause_tag TEXT');
}

// Migration for databases created before admin account suspension existed.
if (!userColumns.has('disabled')) {
  db.exec('ALTER TABLE users ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0');
}

module.exports = db;
