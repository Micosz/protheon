import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { buildPrompt, summarizeRecords } from '../src/history.ts';
import { start, tempFolder } from './helper.ts';

test('short chat switching models is not summarized; long chat summarizes omitted middle and preserves DB', (t) => {
  const root = tempFolder(t);
  const db = openDb(root);
  t.after(() => db.close());

  const now = Date.now();
  db.run("INSERT INTO chats (id, title, workspace, created_at, updated_at) VALUES ('c1', 'Test', ?, ?, ?)", root, now, now);
  const addTurn = (idx: number, userText: string, aiText: string) => {
    const runId = `r${idx}`;
    db.run("INSERT INTO runs (id, chat_id, agent, kind, status, prompt_seq, created_at) VALUES (?, 'c1', 'claude', 'chat', 'succeeded', ?, ?)", runId, idx * 2 - 1, now + idx);
    db.run("INSERT INTO messages (chat_id, seq, run_id, author, kind, text, partial, created_at) VALUES ('c1', ?, ?, 'user', 'chat', ?, 0, ?)", idx * 2 - 1, runId, userText, now + idx);
    db.run("INSERT INTO messages (chat_id, seq, run_id, author, kind, text, partial, created_at) VALUES ('c1', ?, ?, 'claude', 'chat', ?, 0, ?)", idx * 2, runId, aiText, now + idx);
  };

  addTurn(1, 'First question', 'First answer');
  addTurn(2, 'Second question', 'Second answer');
  const short = buildPrompt(db, { chatId: 'c1', agentName: 'codex', promptSeq: null, whole: false, request: 'Hi codex', runDir: root });
  assert.equal(short.summarized, 0);
  assert.ok(!short.prompt.includes('Earlier messages summarized:'));

  // Add longer middle turns and test with a compact threshold
  addTurn(3, 'Middle one ' + 'x'.repeat(300), 'Middle reply one ' + 'y'.repeat(300));
  addTurn(4, 'Middle two ' + 'm'.repeat(300), 'Middle reply two ' + 'n'.repeat(300));
  addTurn(5, 'Latest question', 'Latest answer');

  const compacted = buildPrompt(db, { chatId: 'c1', agentName: 'codex', promptSeq: null, whole: false, request: 'Continue', runDir: root, limit: 450 });
  assert.ok(compacted.summarized > 0);
  assert.ok(compacted.prompt.includes('Earlier messages summarized:'));
  assert.ok(compacted.prompt.includes('First question'));
  assert.ok(compacted.prompt.includes('Latest answer'));
  // Original DB rows untouched
  assert.equal(db.get<{ n: number }>("SELECT count(*) AS n FROM messages WHERE chat_id = 'c1'")?.n, 10);
});

test('POST /api/chats/:id/compact returns a digest without deleting messages', async (t) => {
  const app = await start(t);
  const chat = await app.createChat();
  assert.equal((await app.send(chat.id, 'First message')).status, 202);
  await app.finished(chat.id);
  assert.equal((await app.send(chat.id, 'Second message')).status, 202);
  await app.finished(chat.id);

  const res = await app.request('POST', `chats/${chat.id}/compact`);
  assert.equal(res.status, 200);
  assert.equal(res.body.summarized, 2);
  assert.equal(res.body.keptOriginal, 4);
  assert.ok(res.body.summary.includes('First message'));
  assert.equal(summarizeRecords([]), '');
});
