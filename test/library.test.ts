import assert from 'node:assert/strict';
import { mkdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { startServer } from '../src/server.ts';
import { client, start, tempFolder, testOptions } from './helper.ts';

test('GET /api/library groups by workspace and path, filters, detects missing/symlinks, and keeps replaced runs', async (t) => {
  const app = await start(t);
  const workA = join(app.root, 'work-a');
  const workB = join(app.root, 'work-b');
  const vanished = join(app.root, 'vanished');
  const outside = join(app.root, 'outside');
  for (const dir of [workA, workB, vanished, outside]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(workA, 'user-owned.txt'), 'made by user\n');
  writeFileSync(join(outside, 'secret.txt'), 'OUTSIDE_SECRET');

  const { body: { project } } = await app.request('POST', 'projects', { name: 'Alpha', workspace: workA });
  const chat1 = await app.createChat({ title: 'First chat', workspace: workA, projectId: project.id });
  const chat2 = await app.createChat({ title: 'Second chat', workspace: workA });
  const chatB = await app.createChat({ title: 'Other folder', workspace: workB });
  const chatDeleted = await app.createChat({ title: 'Will delete', workspace: workB });
  const chatVanished = await app.createChat({ title: 'Vanished folder', workspace: vanished });

  // Chat 1 creates files across all type buckets, edits user-owned.txt, and creates files to move/symlink/delete.
  const makeA = [
    "const fs = require('fs');",
    "fs.mkdirSync('reports/q1', { recursive: true });",
    "fs.writeFileSync('shared.md', 'v1\\n');",
    "fs.writeFileSync('user-owned.txt', 'edited by ai\\n');",
    "fs.writeFileSync('deleted-by-ai.txt', 'bye\\n');",
    "fs.writeFileSync('moved.txt', 'will move\\n');",
    "fs.writeFileSync('escape.txt', 'real\\n');",
    "fs.writeFileSync('page.HTML', '<h1>hi</h1>');",
    "fs.writeFileSync('icon.SVG', '<svg></svg>');",
    "fs.writeFileSync('reports/q1/summary.CSV', 'a,b\\n1,2\\n');",
    "fs.writeFileSync('discount 50%.txt', 'half off\\n');",
    "fs.writeFileSync('discount 500.txt', 'five hundred\\n');",
    "fs.writeFileSync('a_b.txt', 'underscore\\n');",
    "fs.writeFileSync('axb.txt', 'letter x\\n');",
    "fs.writeFileSync('รายงานสรุป.md', 'สรุปผล\\n');",
    "fs.writeFileSync('script.js', 'console.log(1);\\n');",
    `fs.writeFileSync(${JSON.stringify('odd\nname.txt')}, 'newline name\\n');`,
  ].join('\n');
  const { body: { runId: run1 } } = await app.send(chat1.id, `[run] node -e "eval(Buffer.from('${Buffer.from(makeA).toString('base64')}','base64').toString())"`);
  await app.finished(chat1.id);

  // Edit chat1's message without restoring files: run1 gets replaced_at, but its files still exist on disk.
  await app.send(chat1.id, '[run] echo still-here > after-edit.txt', { replaces: run1 });
  await app.finished(chat1.id);

  // Chat 2 in the SAME workspace updates shared.md (as codex) and deletes deleted-by-ai.txt.
  const { body: { runId: run2 } } = await app.send(chat2.id, '[run] echo v2 > shared.md; rm deleted-by-ai.txt', { agent: 'codex' });
  await app.finished(chat2.id);

  // Chat B creates shared.md in a DIFFERENT workspace.
  await app.send(chatB.id, '[run] echo other > shared.md');
  await app.finished(chatB.id);

  // Deleted chat creates a file, then the chat is deleted.
  await app.send(chatDeleted.id, '[run] echo temp > gone-chat.txt');
  await app.finished(chatDeleted.id);
  assert.equal((await app.request('DELETE', `chats/${chatDeleted.id}`)).status, 200);

  // Vanished workspace creates a file, then the whole workspace folder disappears from disk.
  await app.send(chatVanished.id, '[run] echo lost > vanished.txt');
  await app.finished(chatVanished.id);
  rmSync(vanished, { recursive: true, force: true });

  // User moves moved.txt away and replaces escape.txt with a symlink pointing outside the workspace.
  renameSync(join(workA, 'moved.txt'), join(outside, 'moved.txt'));
  unlinkSync(join(workA, 'escape.txt'));
  symlinkSync(join(outside, 'secret.txt'), join(workA, 'escape.txt'));

  const all = await app.request('GET', 'library');
  assert.equal(all.status, 200);
  assert.equal(all.body.more, false);
  const byKey = new Map<string, any>(all.body.files.map((f: any) => [`${f.workspace}:${f.path}`, f]));

  // Two chats in the same folder produce one row pointing to the latest chat/run/agent.
  const sharedA = byKey.get(`${workA}:shared.md`);
  assert.ok(sharedA);
  assert.equal(sharedA.chatId, chat2.id);
  assert.equal(sharedA.chatTitle, 'Second chat');
  assert.equal(sharedA.runId, run2);
  assert.equal(sharedA.agent, 'codex');
  assert.equal(sharedA.missing, false);

  // Same filename in a second folder produces a second row.
  const sharedB = byKey.get(`${workB}:shared.md`);
  assert.ok(sharedB);
  assert.equal(sharedB.chatId, chatB.id);
  assert.equal(sharedB.missing, false);

  // Project ID and replaced run files are preserved.
  assert.equal(byKey.get(`${workA}:page.HTML`).projectId, project.id);
  assert.equal(byKey.get(`${workA}:page.HTML`).missing, false);
  assert.equal(byKey.get(`${workA}:after-edit.txt`).missing, false);

  // Deleted by AI, user-owned edited-only, and deleted chat files are excluded.
  assert.equal(byKey.has(`${workA}:deleted-by-ai.txt`), false);
  assert.equal(byKey.has(`${workA}:user-owned.txt`), false);
  assert.equal(byKey.has(`${workB}:gone-chat.txt`), false);

  // Moved file, outside symlink, vanished workspace folder, and newline filename are all missing: true without throwing.
  assert.equal(byKey.get(`${workA}:moved.txt`).missing, true);
  assert.equal(byKey.get(`${workA}:escape.txt`).missing, true);
  assert.equal(byKey.get(`${vanished}:vanished.txt`).missing, true);
  assert.equal(byKey.get(`${workA}:odd\nname.txt`).missing, true);

  // Search escapes % and _, finds Thai names, and searches subfolder paths.
  const q50 = await app.request('GET', `library?q=${encodeURIComponent('50%')}`);
  assert.deepEqual(q50.body.files.map((f: any) => f.path), ['discount 50%.txt']);
  const qUnder = await app.request('GET', `library?q=${encodeURIComponent('a_b')}`);
  assert.deepEqual(qUnder.body.files.map((f: any) => f.path), ['a_b.txt']);
  const qThai = await app.request('GET', `library?q=${encodeURIComponent('รายงาน')}`);
  assert.deepEqual(qThai.body.files.map((f: any) => f.path), ['รายงานสรุป.md']);
  const qSub = await app.request('GET', `library?q=${encodeURIComponent('reports/q1')}`);
  assert.deepEqual(qSub.body.files.map((f: any) => f.path), ['reports/q1/summary.CSV']);

  // Type filters are case-insensitive; .svg is grouped under images, while /file still serves SVG as text (not image/svg+xml).
  const pathsOf = async (type: string) => (await app.request('GET', `library?type=${type}`)).body.files.map((f: any) => f.path);
  assert.deepEqual(await pathsOf('pages'), ['page.HTML']);
  assert.deepEqual(await pathsOf('images'), ['icon.SVG']);
  assert.deepEqual(await pathsOf('data'), ['reports/q1/summary.CSV']);
  assert.deepEqual(await pathsOf('other'), ['script.js']);
  assert.ok((await pathsOf('documents')).includes('รายงานสรุป.md'));
  const svgFile = await app.request('GET', `chats/${chat1.id}/file?path=icon.SVG`);
  assert.equal(svgFile.status, 200);
  assert.deepEqual(svgFile.body, { text: '<svg></svg>' });

  // Invalid type or page returns 400 invalid_input; overly long q is capped cleanly.
  for (const badQuery of ['type=video', 'type=constructor', 'type=__proto__', 'page=0', 'page=-1', 'page=1.5', 'page=abc', 'page=01']) {
    const res = await app.request('GET', `library?${badQuery}`);
    assert.equal(res.status, 400, badQuery);
    assert.equal(res.body.error.code, 'invalid_input', badQuery);
  }
  assert.equal((await app.request('GET', `library?q=${'x'.repeat(250)}`)).status, 200);
});

test('GET /api/library handles 5,000 files within 1 second and paginates by 100', async (t) => {
  const root = tempFolder(t);
  const options = testOptions(root);
  const folder = join(root, 'work');
  mkdirSync(folder);

  const first = await startServer(options);
  const api1 = await client(first.port, first.loginUrl());
  const chat = await api1.createChat({ title: 'Big chat', workspace: folder });
  const { body: { runId } } = await api1.send(chat.id, '[run] echo 0 > f0000.txt');
  await api1.finished(chat.id);
  await first.stop();

  const sql = new DatabaseSync(join(options.dataDir, 'samut.sqlite'));
  sql.exec('BEGIN');
  const insert = sql.prepare("INSERT OR IGNORE INTO run_files (run_id, path, change) VALUES (?, ?, 'added')");
  for (let i = 1; i < 5000; i++) insert.run(runId, `dir/f${String(i).padStart(4, '0')}.txt`);
  sql.exec('COMMIT');
  sql.close();

  const second = await startServer(options);
  t.after(() => second.stop());
  const api2 = await client(second.port, second.loginUrl());

  const started = performance.now();
  const page1 = await api2.request('GET', 'library');
  const elapsedMs = performance.now() - started;
  assert.equal(page1.status, 200);
  assert.equal(page1.body.files.length, 100);
  assert.equal(page1.body.more, true);
  assert.ok(elapsedMs < 1000, `expected < 1000ms, got ${elapsedMs.toFixed(1)}ms`);

  const page2 = await api2.request('GET', 'library?page=2');
  assert.equal(page2.body.files.length, 100);
  assert.equal(page2.body.more, true);
  assert.notEqual(page1.body.files[0].path, page2.body.files[0].path);

  const page50 = await api2.request('GET', 'library?page=50');
  assert.equal(page50.body.files.length, 100);
  assert.equal(page50.body.more, false);

  const page51 = await api2.request('GET', 'library?page=51');
  assert.deepEqual(page51.body, { files: [], more: false });
});
