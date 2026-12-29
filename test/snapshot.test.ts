import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { startServer } from '../src/server.ts';
import { createSnapshots } from '../src/snapshot.ts';
import { client, start, tempFolder, testOptions } from './helper.ts';

test('a run lists its changes, and restoring them can be undone', async (t) => {
  const app = await start(t, { maxSnapshotFile: 1000 });
  const folder = join(app.root, 'work');
  const outside = join(app.root, 'outside');
  for (const path of [join(folder, 'sub'), join(folder, 'node_modules'), outside]) mkdirSync(path, { recursive: true });
  const write = (path: string, text: string) => writeFileSync(join(folder, path), text);
  const read = (path: string) => readFileSync(join(folder, path), 'utf8');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: folder, encoding: 'utf8' });
  git('init', '-q');
  write('.gitignore', '.env\n');
  write('.gitattributes', '* text eol=lf\n');
  write('.env', 'A=1');
  write('ชีต เรียน.txt', 'หนึ่ง\r\nสอง');
  write('odd "name"\\\n.txt', 'odd');
  write('sub/a.txt', 'safe');
  write('run.sh', '#!/bin/sh');
  chmodSync(join(folder, 'run.sh'), 0o755);
  symlinkSync('sub/a.txt', join(folder, 'link'));
  write('big.bin', 'x'.repeat(2000));
  write('node_modules/m.js', 'module');
  writeFileSync(join(outside, 'a.txt'), 'PRIVATE');
  git('add', '-f', '.env');
  const gitState = () => [readFileSync(join(folder, '.git/index')).toString('hex'), readFileSync(join(folder, '.git/config'), 'utf8')];
  const before = gitState();

  const chat = await app.createChat({ workspace: folder });
  const { body: { runId } } = await app.send(chat.id, `[run] printf broken > .env; printf z > 'ชีต เรียน.txt'; rm odd*; rm run.sh link; mkdir new; echo n > new/n.txt; rm -r sub; ln -s '${outside}' sub; echo more >> big.bin; echo more >> node_modules/m.js`);
  const data = await app.finished(chat.id);
  assert.equal(data.runs[0].status, 'succeeded');
  assert.match(data.events.find((e: any) => e.payload.code === 'snapshot_skipped').payload.message, /big\.bin/);
  const expected = {
    added: ['new/n.txt', 'sub'], changed: ['.env', 'ชีต เรียน.txt'],
    deleted: ['link', 'odd "name"\\\n.txt', 'run.sh', 'sub/a.txt'], skipped: ['big.bin'], restorable: true,
  };
  const changes = async () => (await app.request('GET', `runs/${runId}/changes`)).body;
  assert.deepEqual(await changes(), expected);

  await app.send(chat.id, '[run] echo later > later.txt');
  await app.finished(chat.id);
  assert.deepEqual(await changes(), expected);

  const restore = (body = {}) => app.request('POST', `runs/${runId}/restore`, body);
  assert.deepEqual(await restore(), { status: 200, body: {} });
  assert.deepEqual([read('.env'), read('ชีต เรียน.txt'), read('odd "name"\\\n.txt'), read('sub/a.txt')], ['A=1', 'หนึ่ง\r\nสอง', 'odd', 'safe']);
  assert.ok(lstatSync(join(folder, 'sub')).isDirectory());
  assert.equal(readlinkSync(join(folder, 'link')), 'sub/a.txt');
  assert.ok(statSync(join(folder, 'run.sh')).mode & 0o100);
  assert.ok(!existsSync(join(folder, 'new')) && !existsSync(join(folder, 'later.txt')));
  assert.match(read('big.bin') + read('node_modules/m.js'), /more[^]*more/);
  assert.deepEqual([readdirSync(outside), readFileSync(join(outside, 'a.txt'), 'utf8')], [['a.txt'], 'PRIVATE']);
  assert.deepEqual(gitState(), before);

  assert.equal((await restore({ undo: true })).status, 200);
  assert.equal(read('.env'), 'broken');
  assert.equal(read('later.txt'), 'later\n');
  assert.equal(readlinkSync(join(folder, 'sub')), outside);
  assert.equal(readFileSync(join(outside, 'a.txt'), 'utf8'), 'PRIVATE');
});

test('restore waits its turn, and a failed snapshot stops the run', async (t) => {
  const app = await start(t);
  const folder = join(app.root, 'work');
  mkdirSync(join(folder, 'inner'), { recursive: true });
  const [chat, other] = [await app.createChat({ workspace: folder }), await app.createChat({ workspace: join(folder, 'inner') })];
  const { body: { runId } } = await app.send(chat.id, '[run] echo x > x.txt');
  await app.finished(chat.id);
  const busy = await app.send(other.id, '[stubborn]');
  assert.equal((await app.request('POST', `runs/${runId}/restore`)).body.error.code, 'workspace_busy');
  await app.request('POST', `runs/${busy.body.runId}/stop`);
  await app.finished(other.id);

  writeFileSync(join(folder, 'locked'), '');
  chmodSync(join(folder, 'locked'), 0);
  await app.send(chat.id, '[run] echo ran > ran.txt');
  assert.equal((await app.finished(chat.id)).runs.at(-1).errorCode, 'snapshot_failed');
  assert.ok(!existsSync(join(folder, 'ran.txt')));
});

test('snapshots last while a chat uses the folder', async (t) => {
  const app = await start(t);
  const folder = join(app.root, 'work');
  mkdirSync(folder);
  const [first, second] = [await app.createChat({ workspace: folder }), await app.createChat({ workspace: folder })];
  const { body: { runId } } = await app.send(first.id, '[run] echo x > x.txt');
  await app.finished(first.id);
  await app.request('DELETE', `chats/${second.id}`);
  assert.equal((await app.request('GET', `runs/${runId}/changes`)).status, 200);
  await app.request('DELETE', `chats/${first.id}`);
  assert.deepEqual(readdirSync(join(app.options.dataDir, 'snapshots')), []);
});

test('old snapshots are removed, except the newest', async (t) => {
  const root = tempFolder(t);
  const folder = join(root, 'work');
  mkdirSync(folder);
  const snapshots = createSnapshots(join(root, 'snapshots'));
  const old = await snapshots.take(folder);
  await new Promise((resolve) => setTimeout(resolve, 1100)); // Git stores whole seconds.
  const newest = await snapshots.take(folder);
  await snapshots.cleanUp();
  assert.ok(await snapshots.exists(folder, old.id));
  await snapshots.cleanUp(Date.now() + 31 * 24 * 60 * 60 * 1000);
  assert.deepEqual([await snapshots.exists(folder, old.id), await snapshots.exists(folder, newest.id)], [false, true]);
});

test('a restore blocked by skipped files stops, and leaves them', async (t) => {
  const root = tempFolder(t);
  const folder = join(root, 'work');
  mkdirSync(folder);
  writeFileSync(join(folder, 'a'), 'file');
  const snapshots = createSnapshots(join(root, 'snapshots'));
  const before = await snapshots.take(folder);
  rmSync(join(folder, 'a'));
  mkdirSync(join(folder, 'a/node_modules'), { recursive: true });
  writeFileSync(join(folder, 'a/node_modules/m.js'), 'module');
  await assert.rejects(snapshots.restore(folder, await snapshots.take(folder), before.id));
  assert.equal(readFileSync(join(folder, 'a/node_modules/m.js'), 'utf8'), 'module');
  assert.deepEqual(readdirSync(folder), ['a']);

  renameSync(folder, join(root, 'moved')); // A parent that became a symlink must not be written through.
  symlinkSync(join(root, 'moved'), folder);
  await assert.rejects(snapshots.take(folder));
});

test('file names survive deleted snapshots, undo still works when its snapshot stays, and deleting a chat removes them', async (t) => {
  const app = await start(t);
  const folder = join(app.root, 'work');
  mkdirSync(folder);
  writeFileSync(join(folder, 'ชีต เรียน.txt'), 'หนึ่ง');
  writeFileSync(join(folder, 'odd "name"\\\n.txt'), 'odd');
  const chat = await app.createChat({ workspace: folder });
  const { body: { runId } } = await app.send(chat.id, "[run] printf สอง > 'ชีต เรียน.txt'; rm odd*; printf added > new.txt");
  await app.finished(chat.id);

  const expected = { added: ['new.txt'], changed: ['ชีต เรียน.txt'], deleted: ['odd "name"\\\n.txt'], skipped: [] };
  assert.deepEqual((await app.request('GET', `runs/${runId}/changes`)).body, { ...expected, restorable: true });

  // Restore once so an undo snapshot exists, then remove only the run's before and after refs.
  assert.equal((await app.request('POST', `runs/${runId}/restore`, {})).status, 200);
  assert.equal(readFileSync(join(folder, 'ชีต เรียน.txt'), 'utf8'), 'หนึ่ง');
  const { body: chatData } = await app.request('GET', `chats/${chat.id}`);
  const undoSnap = chatData.events.findLast((e: any) => e.type === 'restore').payload.snapshot;
  const repo = join(app.options.dataDir, 'snapshots', `${createHash('sha256').update(folder).digest('hex')}.git`);
  const refs = execFileSync('git', ['--git-dir', repo, 'for-each-ref', '--format=%(refname)', 'refs/snapshots'], { encoding: 'utf8' }).trim().split('\n');
  for (const name of refs) {
    if (name !== `refs/snapshots/${undoSnap}`) execFileSync('git', ['--git-dir', repo, 'update-ref', '-d', name]);
  }

  assert.deepEqual((await app.request('GET', `runs/${runId}/changes`)).body, { ...expected, restorable: false });
  assert.equal((await app.request('POST', `runs/${runId}/restore`, {})).status, 404);
  assert.equal((await app.request('POST', `runs/${runId}/restore`, { undo: true })).status, 200);
  assert.equal(readFileSync(join(folder, 'ชีต เรียน.txt'), 'utf8'), 'สอง');
  assert.equal(readFileSync(join(folder, 'new.txt'), 'utf8'), 'added');

  rmSync(join(app.options.dataDir, 'snapshots'), { recursive: true, force: true });
  assert.deepEqual((await app.request('GET', `runs/${runId}/changes`)).body, { ...expected, restorable: false });

  assert.equal((await app.request('DELETE', `chats/${chat.id}`)).status, 200);
  assert.equal((await app.request('GET', `runs/${runId}/changes`)).status, 404);
  await app.server.stop();
  const afterDelete = new DatabaseSync(join(app.options.dataDir, 'samut.sqlite'), { readOnly: true });
  assert.deepEqual(afterDelete.prepare('SELECT * FROM run_files WHERE run_id = ?').all(runId), []);
  afterDelete.close();
});

test('old snapshots are backfilled once before cleanUp removes expired ones', async (t) => {
  const root = tempFolder(t);
  const options = testOptions(root);
  const folder = join(root, 'work');
  mkdirSync(folder);

  const first = await startServer(options);
  const api1 = await client(first.port, first.loginUrl());
  const chat = await api1.createChat({ workspace: folder });
  const { body: { runId: run1 } } = await api1.send(chat.id, "[run] echo 1 > first.txt; echo ไทย > 'ชีต.txt'");
  await api1.finished(chat.id);
  const { body: { runId: runEmpty } } = await api1.send(chat.id, '[run] true');
  await api1.finished(chat.id);
  await new Promise((resolve) => setTimeout(resolve, 1100)); // Git stores whole seconds.
  const { body: { runId: run2 } } = await api1.send(chat.id, '[run] echo 2 > second.txt');
  await api1.finished(chat.id);
  await first.stop();

  // Simulate an older database with snapshots still on disk, before run_files existed.
  const dbPath = join(options.dataDir, 'samut.sqlite');
  const clear = (sqlText: string) => { const sql = new DatabaseSync(dbPath); sql.exec(sqlText); sql.close(); };
  clear("DELETE FROM run_files; DELETE FROM settings WHERE key = 'runFilesBackfilled'");

  const second = await startServer({ ...options, now: () => Date.now() + 31 * 24 * 60 * 60 * 1000 });
  const api2 = await client(second.port, second.loginUrl());
  // run1 and runEmpty are older than 30 days and not the newest, so cleanUp deletes them after backfill.
  assert.equal((await api2.request('POST', `runs/${run1}/restore`, {})).status, 404);
  assert.deepEqual((await api2.request('GET', `runs/${run1}/changes`)).body, {
    added: ['first.txt', 'ชีต.txt'], changed: [], deleted: [], skipped: [], restorable: false,
  });
  assert.deepEqual((await api2.request('GET', `runs/${runEmpty}/changes`)).body, {
    added: [], changed: [], deleted: [], skipped: [], restorable: false,
  });
  assert.deepEqual((await api2.request('GET', `runs/${run2}/changes`)).body.added, ['second.txt']);
  await second.stop();

  // Removing a row while the flag is set proves the next startup does not scan again.
  clear(`DELETE FROM run_files WHERE run_id = '${run2}'`);
  const third = await startServer(options);
  await third.stop();
  const check = new DatabaseSync(dbPath, { readOnly: true });
  assert.equal((check.prepare("SELECT value FROM settings WHERE key = 'runFilesBackfilled'").get() as { value: string }).value, '1');
  assert.deepEqual(check.prepare('SELECT * FROM run_files WHERE run_id = ?').all(run2), []);
  check.close();
});

test('a run that creates 3,000 files finishes cleanly and keeps the 2,000 shallowest names', async (t) => {
  const app = await start(t);
  const folder = join(app.root, 'work');
  mkdirSync(folder);
  const chat = await app.createChat({ workspace: folder });
  const script = [
    "const fs=require('fs');",
    "fs.mkdirSync('a/b/c',{recursive:true});",
    "for(let i=0;i<500;i++)fs.writeFileSync('r'+String(i).padStart(4,'0')+'.txt','');",
    "for(let i=0;i<1000;i++)fs.writeFileSync('a/f'+String(i).padStart(4,'0')+'.txt','');",
    "for(let i=0;i<1000;i++)fs.writeFileSync('a/b/g'+String(i).padStart(4,'0')+'.txt','');",
    "for(let i=0;i<500;i++)fs.writeFileSync('a/b/c/h'+String(i).padStart(4,'0')+'.txt','');",
  ].join('');
  const { body: { runId } } = await app.send(chat.id, `[run] node -e "${script}"`);
  const data = await app.finished(chat.id);
  assert.equal(data.runs[0].status, 'succeeded');
  assert.equal(data.events.find((e: any) => e.type === 'files').payload.added, 3000);

  rmSync(join(app.options.dataDir, 'snapshots'), { recursive: true, force: true });
  const { status, body } = await app.request('GET', `runs/${runId}/changes`);
  assert.equal(status, 200);
  assert.equal(body.restorable, false);
  assert.equal(body.added.length, 2000);
  assert.equal(body.added.filter((p: string) => !p.includes('/')).length, 500);
  assert.equal(body.added.filter((p: string) => p.startsWith('a/f')).length, 1000);
  assert.equal(body.added.filter((p: string) => p.startsWith('a/b/g')).length, 500);
  assert.equal(body.added.filter((p: string) => p.startsWith('a/b/c/')).length, 0);
});

test('changes returns 404 when snapshots and run_files are gone for a non-empty run, and 200 for an empty one', async (t) => {
  const root = tempFolder(t);
  const options = testOptions(root);
  const folder = join(root, 'work');
  mkdirSync(folder);

  const first = await startServer(options);
  const api1 = await client(first.port, first.loginUrl());
  const chat = await api1.createChat({ workspace: folder });
  const { body: { runId: changedRun } } = await api1.send(chat.id, '[run] echo x > x.txt');
  await api1.finished(chat.id);
  const { body: { runId: emptyRun } } = await api1.send(chat.id, '[run] true');
  await api1.finished(chat.id);
  await first.stop();

  // Simulate runs whose snapshots expired before run_files existed.
  rmSync(join(options.dataDir, 'snapshots'), { recursive: true, force: true });
  const sql = new DatabaseSync(join(options.dataDir, 'samut.sqlite'));
  sql.exec('DELETE FROM run_files');
  sql.close();

  const second = await startServer(options);
  t.after(() => second.stop());
  const api2 = await client(second.port, second.loginUrl());
  const missing = await api2.request('GET', `runs/${changedRun}/changes`);
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'not_found');
  assert.deepEqual(await api2.request('GET', `runs/${emptyRun}/changes`), {
    status: 200,
    body: { added: [], changed: [], deleted: [], skipped: [], restorable: false },
  });
});
