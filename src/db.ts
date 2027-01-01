import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Exported for the test of the upgrade. */
export const migrations = [`
CREATE TABLE chats (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  workspace TEXT NOT NULL,
  network INTEGER NOT NULL DEFAULT 0 CHECK (network IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  agent TEXT NOT NULL CHECK (agent IN ('claude', 'codex')),
  model TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('chat', 'review')),
  status TEXT NOT NULL CHECK (status IN
    ('queued', 'running', 'succeeded', 'failed', 'stopped', 'quota_exhausted')),
  error_code TEXT,
  error_message TEXT,
  prompt_seq INTEGER,
  before_snapshot TEXT,
  after_snapshot TEXT,
  pid INTEGER,
  pid_started TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  ended_at INTEGER
) STRICT;
CREATE UNIQUE INDEX one_active_run_per_chat
  ON runs(chat_id) WHERE status IN ('queued', 'running');
CREATE TABLE messages (
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  author TEXT NOT NULL CHECK (author IN ('user', 'claude', 'codex')),
  kind TEXT NOT NULL CHECK (kind IN ('chat', 'review')),
  text TEXT NOT NULL,
  partial INTEGER NOT NULL DEFAULT 0 CHECK (partial IN (0, 1)),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (chat_id, seq)
) STRICT;
CREATE TABLE agent_state (
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  agent TEXT NOT NULL CHECK (agent IN ('claude', 'codex')),
  session_id TEXT,
  seen_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (chat_id, agent)
) STRICT;
CREATE TABLE run_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX run_events_by_run ON run_events(run_id, id);
CREATE TABLE attachments (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
`, `
ALTER TABLE runs ADD COLUMN effort TEXT;
ALTER TABLE chats ADD COLUMN starred INTEGER NOT NULL DEFAULT 0 CHECK (starred IN (0, 1));
`, `
CREATE TABLE new_runs (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  agent TEXT NOT NULL CHECK (agent IN ('claude', 'codex', 'gemini')),
  model TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('chat', 'review')),
  status TEXT NOT NULL CHECK (status IN
    ('queued', 'running', 'succeeded', 'failed', 'stopped', 'quota_exhausted')),
  error_code TEXT,
  error_message TEXT,
  prompt_seq INTEGER,
  before_snapshot TEXT,
  after_snapshot TEXT,
  pid INTEGER,
  pid_started TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  ended_at INTEGER,
  effort TEXT
) STRICT;
INSERT INTO new_runs SELECT * FROM runs ORDER BY rowid;
DROP TABLE runs;
ALTER TABLE new_runs RENAME TO runs;
CREATE UNIQUE INDEX one_active_run_per_chat
  ON runs(chat_id) WHERE status IN ('queued', 'running');
CREATE TABLE new_messages (
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  author TEXT NOT NULL CHECK (author IN ('user', 'claude', 'codex', 'gemini')),
  kind TEXT NOT NULL CHECK (kind IN ('chat', 'review')),
  text TEXT NOT NULL,
  partial INTEGER NOT NULL DEFAULT 0 CHECK (partial IN (0, 1)),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (chat_id, seq)
) STRICT;
INSERT INTO new_messages SELECT * FROM messages ORDER BY rowid;
DROP TABLE messages;
ALTER TABLE new_messages RENAME TO messages;
CREATE TABLE new_agent_state (
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  agent TEXT NOT NULL CHECK (agent IN ('claude', 'codex', 'gemini')),
  session_id TEXT,
  seen_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (chat_id, agent)
) STRICT;
INSERT INTO new_agent_state SELECT * FROM agent_state;
DROP TABLE agent_state;
ALTER TABLE new_agent_state RENAME TO agent_state;
`, `
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  workspace TEXT NOT NULL,
  instructions TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;
ALTER TABLE chats ADD COLUMN project_id TEXT REFERENCES projects(id) ON DELETE SET NULL;
`, `
CREATE TABLE run_files (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  change TEXT NOT NULL CHECK (change IN ('added', 'changed', 'deleted')),
  PRIMARY KEY (run_id, path)
) STRICT;
`, `
ALTER TABLE runs ADD COLUMN replaced_at INTEGER;
`, `
ALTER TABLE projects ADD COLUMN agent TEXT CHECK (agent IN ('claude', 'codex', 'gemini'));
ALTER TABLE projects ADD COLUMN links TEXT NOT NULL DEFAULT '[]';
`, `
CREATE TABLE new_runs (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  agent TEXT NOT NULL CHECK (agent IN ('claude', 'codex', 'gemini')),
  model TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('chat', 'review', 'side')),
  status TEXT NOT NULL CHECK (status IN
    ('queued', 'running', 'succeeded', 'failed', 'stopped', 'quota_exhausted')),
  error_code TEXT,
  error_message TEXT,
  prompt_seq INTEGER,
  before_snapshot TEXT,
  after_snapshot TEXT,
  pid INTEGER,
  pid_started TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  ended_at INTEGER,
  effort TEXT,
  replaced_at INTEGER
) STRICT;
INSERT INTO new_runs SELECT * FROM runs ORDER BY rowid;
DROP TABLE runs;
ALTER TABLE new_runs RENAME TO runs;
CREATE UNIQUE INDEX one_active_run_per_chat
  ON runs(chat_id) WHERE status IN ('queued', 'running') AND kind != 'side';
CREATE UNIQUE INDEX one_active_side_run_per_chat
  ON runs(chat_id) WHERE status IN ('queued', 'running') AND kind = 'side';
CREATE TABLE new_messages (
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  author TEXT NOT NULL CHECK (author IN ('user', 'claude', 'codex', 'gemini')),
  kind TEXT NOT NULL CHECK (kind IN ('chat', 'review', 'side')),
  text TEXT NOT NULL,
  partial INTEGER NOT NULL DEFAULT 0 CHECK (partial IN (0, 1)),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (chat_id, seq)
) STRICT;
INSERT INTO new_messages SELECT * FROM messages ORDER BY rowid;
DROP TABLE messages;
ALTER TABLE new_messages RENAME TO messages;
`, `
ALTER TABLE chats ADD COLUMN role TEXT NOT NULL DEFAULT 'chat' CHECK (role IN ('chat', 'coordinator', 'task'));
ALTER TABLE chats ADD COLUMN parent_chat_id TEXT REFERENCES chats(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX one_coordinator_per_project ON chats(project_id) WHERE role = 'coordinator';
CREATE TABLE task_proposals (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  agent TEXT NOT NULL CHECK (agent IN ('claude', 'codex', 'gemini')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'started', 'dismissed')),
  task_chat_id TEXT REFERENCES chats(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
) STRICT;
`, `
CREATE TABLE queued_messages (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  agent TEXT NOT NULL CHECK (agent IN ('claude', 'codex', 'gemini')),
  model TEXT,
  effort TEXT,
  text TEXT NOT NULL,
  problem TEXT,
  paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX queued_messages_by_chat ON queued_messages(chat_id, created_at);
ALTER TABLE attachments ADD COLUMN queued_id TEXT REFERENCES queued_messages(id) ON DELETE CASCADE;
`, `
ALTER TABLE chats ADD COLUMN closed_at INTEGER;
ALTER TABLE runs ADD COLUMN origin TEXT NOT NULL DEFAULT 'user' CHECK (origin IN ('user', 'report', 'schedule'));
ALTER TABLE queued_messages ADD COLUMN origin TEXT NOT NULL DEFAULT 'user' CHECK (origin IN ('user', 'report'));
`, `
ALTER TABLE projects ADD COLUMN auto_start INTEGER NOT NULL DEFAULT 1 CHECK (auto_start IN (0, 1));
ALTER TABLE task_proposals ADD COLUMN reason TEXT;
ALTER TABLE runs ADD COLUMN unattended INTEGER NOT NULL DEFAULT 0 CHECK (unattended IN (0, 1));
`, `
CREATE TABLE memory (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  text TEXT NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
`, `
ALTER TABLE projects ADD COLUMN memory TEXT NOT NULL DEFAULT '';
CREATE TABLE memory_proposals (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'saved', 'dismissed')),
  created_at INTEGER NOT NULL
) STRICT;
`, `
CREATE TABLE schedules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  text TEXT NOT NULL,
  agent TEXT NOT NULL CHECK (agent IN ('claude', 'codex', 'gemini')),
  model TEXT,
  effort TEXT,
  workspace TEXT NOT NULL,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  network INTEGER NOT NULL DEFAULT 0 CHECK (network IN (0, 1)),
  days INTEGER NOT NULL CHECK (days BETWEEN 1 AND 127),
  minute_of_day INTEGER NOT NULL CHECK (minute_of_day BETWEEN 0 AND 1439),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  next_at INTEGER,
  last_chat_id TEXT REFERENCES chats(id) ON DELETE SET NULL,
  last_problem TEXT,
  created_at INTEGER NOT NULL
) STRICT;
`, `
ALTER TABLE attachments ADD COLUMN files INTEGER;
`, `
ALTER TABLE queued_messages ADD COLUMN unattended INTEGER NOT NULL DEFAULT 0 CHECK (unattended IN (0, 1));
`, `
ALTER TABLE projects ADD COLUMN max_parallel INTEGER NOT NULL DEFAULT 2 CHECK (max_parallel BETWEEN 1 AND 3);
ALTER TABLE task_proposals ADD COLUMN independent INTEGER NOT NULL DEFAULT 0 CHECK (independent IN (0, 1));
ALTER TABLE chats ADD COLUMN copy_workspace TEXT;
ALTER TABLE chats ADD COLUMN copy_base_snapshot TEXT;
ALTER TABLE chats ADD COLUMN copy_status TEXT CHECK (copy_status IN ('copying', 'open', 'accepting', 'accepted', 'discarded', 'fallback', 'missing'));
ALTER TABLE chats ADD COLUMN copy_reason TEXT;
ALTER TABLE chats ADD COLUMN copy_independent INTEGER NOT NULL DEFAULT 0 CHECK (copy_independent IN (0, 1));
ALTER TABLE chats ADD COLUMN accept_snapshot TEXT;
`, `
ALTER TABLE chats ADD COLUMN accepted_snapshot TEXT;
ALTER TABLE runs ADD COLUMN in_copy INTEGER NOT NULL DEFAULT 0 CHECK (in_copy IN (0, 1));
`, `
CREATE TABLE requests (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('file', 'site')),
  target TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'allowed', 'denied', 'expired')),
  created_at INTEGER NOT NULL,
  answered_at INTEGER
) STRICT;
CREATE INDEX requests_by_run ON requests(run_id);
`];

function inTransaction<T>(sql: DatabaseSync, work: () => T): T {
  sql.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    sql.exec('COMMIT');
    return result;
  } catch (error) {
    sql.exec('ROLLBACK');
    throw error;
  }
}

export function migrate(sql: DatabaseSync) {
  const { user_version: version } = sql.prepare('PRAGMA user_version').get() as { user_version: number };
  if (version > migrations.length) throw new Error('This data is from a newer version of Protheon. Update Protheon');
  // Dropping a table that is being rebuilt would otherwise delete every row that points to it. SQLite ignores this inside a transaction.
  sql.exec('PRAGMA foreign_keys = OFF');
  try {
    for (let i = version; i < migrations.length; i++) {
      inTransaction(sql, () => {
        sql.exec(migrations[i]!);
        sql.exec(`PRAGMA user_version = ${i + 1}`);
      });
    }
  } finally {
    sql.exec('PRAGMA foreign_keys = ON');
  }
}

export type Db = ReturnType<typeof openDb>;

export function openDb(dataDir: string) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  chmodSync(dataDir, 0o700);
  const file = join(dataDir, 'samut.sqlite');
  const sql = new DatabaseSync(file);
  try {
    // One Protheon per data folder: a second one would stop the first one's agents on startup.
    sql.exec('PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; BEGIN IMMEDIATE; COMMIT');
  } catch (error) {
    sql.close();
    if (/locked|busy/i.test(String(error))) throw new Error('Protheon is already open on this computer');
    throw error;
  }
  chmodSync(file, 0o600);

  const get = <T>(query: string, ...args: (string | number | null)[]) => sql.prepare(query).get(...args) as T | undefined;
  const all = <T>(query: string, ...args: (string | number | null)[]) => sql.prepare(query).all(...args) as T[];
  const run = (query: string, ...args: (string | number | null)[]) => sql.prepare(query).run(...args);
  const transaction = <T>(work: () => T) => inTransaction(sql, work);

  try {
    migrate(sql);
  } catch (error) {
    sql.close();
    throw error;
  }
  return { get, all, run, transaction, close: () => sql.close() };
}
