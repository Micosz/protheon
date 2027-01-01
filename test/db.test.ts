import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { migrate, migrations } from '../src/db.ts';

test('an older database keeps every row through every upgrade', () => {
  const sql = new DatabaseSync(':memory:');
  for (const step of migrations.slice(0, 2)) sql.exec(step);
  sql.exec(`PRAGMA user_version = 2;
    INSERT INTO chats VALUES ('c', 'title', '/w', 0, 1, 2, 1);
    INSERT INTO runs (id, chat_id, agent, model, kind, status, prompt_seq, created_at, effort) VALUES ('z', 'c', 'codex', 'm', 'chat', 'succeeded', 1, 3, 'high'), ('a', 'c', 'claude', NULL, 'chat', 'failed', 1, 4, NULL);
    INSERT INTO messages VALUES ('c', 1, 'z', 'user', 'chat', 'hello', 0, 5), ('c', 2, 'z', 'codex', 'chat', 'hi', 1, 6);
    INSERT INTO agent_state VALUES ('c', 'codex', 's', 2);
    INSERT INTO run_events (run_id, type, payload, created_at) VALUES ('z', 'text', '{}', 7);
    INSERT INTO attachments VALUES ('f', 'c', 'z', 'n', 1, 8);`);
  const read = () => ['chats', 'runs', 'messages', 'agent_state', 'run_events', 'attachments'].map((table) => sql.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const before = read();
  migrate(sql);
  const withoutNew = (rows: Record<string, unknown>[]) => rows.map(({ project_id: project, replaced_at: replaced, parent_chat_id: parent, queued_id: queued, closed_at: closed, files, role, origin, unattended, copy_workspace: cw, copy_base_snapshot: cbs, copy_status: cs, copy_reason: cr, copy_independent: ci, accept_snapshot: asnap, accepted_snapshot: after, in_copy: inCopy, ...rest }) => {
    assert.equal(project ?? replaced ?? parent ?? queued ?? closed ?? files ?? cw ?? cbs ?? cs ?? cr ?? asnap ?? after ?? null, null);
    if (role !== undefined) assert.equal(role, 'chat');
    if (origin !== undefined) assert.equal(origin, 'user');
    if (unattended !== undefined) assert.equal(unattended, 0);
    if (inCopy !== undefined) assert.equal(inCopy, 0);
    if (ci !== undefined) assert.equal(ci, 0);
    return rest;
  });
  assert.deepEqual(read().map(withoutNew), before.map(withoutNew));
  assert.equal(sql.prepare('SELECT count(*) AS count FROM runs WHERE replaced_at IS NULL').get()!.count, 2);
  assert.equal(sql.prepare('PRAGMA foreign_key_check').get(), undefined);

  sql.exec("INSERT INTO runs (id, chat_id, agent, kind, status, created_at) VALUES ('g', 'c', 'gemini', 'chat', 'queued', 9)");
  sql.exec("INSERT INTO run_files (run_id, path, change) VALUES ('z', 'a.txt', 'added')");
  assert.throws(() => sql.exec("INSERT INTO runs (id, chat_id, agent, kind, status, created_at) VALUES ('h', 'c', 'gemini', 'chat', 'queued', 9)"), /UNIQUE/);
  assert.throws(() => sql.exec("UPDATE messages SET author = 'other'"), /CHECK/);
  sql.exec("DELETE FROM chats WHERE id = 'c'"); // Still takes everything with it.
  assert.deepEqual(read(), [[], [], [], [], [], []]);
  assert.deepEqual(sql.prepare('SELECT * FROM run_files').all(), []);
});
