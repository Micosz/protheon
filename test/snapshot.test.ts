import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { startServer } from '../src/server.ts';
import { createSnapshots, parseUnifiedDiff } from '../src/snapshot.ts';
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

test('parseUnifiedDiff keeps content lines starting with ---, +++ or @@ as data', () => {
  const sample = [
    'diff --git a/doc.txt b/doc.txt',
    'index 1111111..2222222 100644',
    '--- a/doc.txt',
    '+++ b/doc.txt',
    '@@ -1,4 +1,4 @@',
    ' keep',
    '--- old header-like',
    '-@@ -9,9 +9,9 @@',
    '+++ new header-like',
    '+@@ -1,1 +1,1 @@',
    ' tail',
    '\\ No newline at end of file',
  ].join('\n');
  assert.deepEqual(parseUnifiedDiff(sample, 4), {
    lines: [
      { type: 'same', old: 1, new: 1, text: 'keep' },
      { type: 'delete', old: 2, new: null, text: '-- old header-like' },
      { type: 'delete', old: 3, new: null, text: '@@ -9,9 +9,9 @@' },
      { type: 'add', old: null, new: 2, text: '++ new header-like' },
      { type: 'add', old: null, new: 3, text: '@@ -1,1 +1,1 @@' },
      { type: 'same', old: 4, new: 4, text: 'tail' },
    ],
    more: 0,
  });
});

test('GET runs/:id/diff returns line diffs, edge cases, and rejects bad paths', async (t) => {
  const app = await start(t);
  const folder = join(app.root, 'work');
  const outside = join(app.root, 'outside');
  mkdirSync(folder, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'secret.txt'), 'TOP_SECRET_OUTSIDE');

  // Plant hostile Git config and attributes in the workspace to prove they have no effect.
  execFileSync('git', ['init', '-q'], { cwd: folder });
  writeFileSync(join(folder, '.git/config'), `${readFileSync(join(folder, '.git/config'), 'utf8')}\n[diff "evil"]\n\ttextconv = touch pwned && cat\n`);
  writeFileSync(join(folder, '.gitattributes'), '* binary diff=evil text eol=crlf\n');

  const lines60 = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`);
  writeFileSync(join(folder, 'multi.txt'), `${lines60.join('\n')}\n`);
  writeFileSync(join(folder, 'unchanged.txt'), 'stay\n');
  writeFileSync(join(folder, 'gone.txt'), 'old one\nold two\n');
  writeFileSync(join(folder, 'crlf.txt'), 'alpha\r\nbeta\r\ngamma');
  writeFileSync(join(folder, 'script.sh'), '#!/bin/sh\necho ok\n');
  writeFileSync(join(folder, 'odd "name"\\\n.txt'), 'before');
  writeFileSync(join(folder, 'ชีต เรียน.txt'), 'บรรทัดหนึ่ง\n');
  symlinkSync(join(outside, 'secret.txt'), join(folder, 'link'));
  writeFileSync(join(folder, 'bin.dat'), Buffer.from([0x61, 0x00, 0x62]));
  writeFileSync(join(folder, 'big.txt'), 'a'.repeat(1024 * 1024 + 10));
  writeFileSync(join(folder, 'html.txt'), '<p>before</p>\n');

  const chat = await app.createChat({ workspace: folder });
  const mutate = [
    "const fs = require('fs');",
    "const m = fs.readFileSync('multi.txt', 'utf8').split('\\n'); m[0] = 'LINE 1'; m[49] = 'LINE 50'; fs.writeFileSync('multi.txt', m.join('\\n'));",
    "fs.writeFileSync('added.txt', 'first\\nsecond\\n');",
    "fs.unlinkSync('gone.txt');",
    "fs.writeFileSync('crlf.txt', 'alpha\\r\\nBETA\\r\\ngamma');",
    "fs.chmodSync('script.sh', 0o755);",
    `fs.writeFileSync(${JSON.stringify('odd "name"\\\n.txt')}, 'after');`,
    "fs.writeFileSync('ชีต เรียน.txt', 'บรรทัดหนึ่ง\\nบรรทัดสอง\\n');",
    "fs.unlinkSync('link'); fs.symlinkSync('sub/target.txt', 'link');",
    "fs.writeFileSync('bin.dat', Buffer.from([0x61, 0x00, 0x63]));",
    "fs.writeFileSync('big.txt', 'small\\n');",
    "fs.writeFileSync('html.txt', '<script>alert(1)</script>\\n');",
    "fs.writeFileSync('long.txt', Array.from({length: 5200}, (_, i) => 'row ' + (i + 1)).join('\\n') + '\\n');",
  ].join('\n');
  const script64 = Buffer.from(mutate, 'utf8').toString('base64');
  const { body: { runId: run1 } } = await app.send(chat.id, `[run] node -e "eval(Buffer.from('${script64}','base64').toString())"`);
  await app.finished(chat.id);

  // A second run modifies multi.txt again and adds another.txt; run1 must still show its original diff.
  const { body: { runId: run2 } } = await app.send(chat.id, '[run] echo second-run > multi.txt; echo extra > another.txt');
  await app.finished(chat.id);

  const diffOf = (runId: string, path: string) => app.request('GET', `runs/${runId}/diff?path=${encodeURIComponent(path)}`);

  // 1. Multi-hunk diff with 3 context lines and exact gap count (42 lines not shown between line 4 and line 47).
  const multi = await diffOf(run1, 'multi.txt');
  assert.equal(multi.status, 200);
  assert.equal(multi.body.kind, 'text');
  assert.equal(multi.body.more, 0);
  assert.ok(!existsSync(join(folder, 'pwned')));
  const gaps = multi.body.lines.filter((l: any) => l.type === 'gap').map((l: any) => l.text);
  assert.deepEqual(gaps, ['42 lines not shown', '7 lines not shown']);
  assert.deepEqual(multi.body.lines.slice(0, 5), [
    { type: 'delete', old: 1, new: null, text: 'line 1' },
    { type: 'add', old: null, new: 1, text: 'LINE 1' },
    { type: 'same', old: 2, new: 2, text: 'line 2' },
    { type: 'same', old: 3, new: 3, text: 'line 3' },
    { type: 'same', old: 4, new: 4, text: 'line 4' },
  ]);

  // 2. Added and deleted files show all lines as + or -.
  assert.deepEqual((await diffOf(run1, 'added.txt')).body, {
    kind: 'text',
    lines: [
      { type: 'add', old: null, new: 1, text: 'first' },
      { type: 'add', old: null, new: 2, text: 'second' },
    ],
    more: 0,
  });
  assert.deepEqual((await diffOf(run1, 'gone.txt')).body, {
    kind: 'text',
    lines: [
      { type: 'delete', old: 1, new: null, text: 'old one' },
      { type: 'delete', old: 2, new: null, text: 'old two' },
    ],
    more: 0,
  });

  // 3. CRLF and no trailing newline, Thai name, odd name with quotes/backslash/newline, and literal HTML.
  assert.deepEqual((await diffOf(run1, 'crlf.txt')).body, {
    kind: 'text',
    lines: [
      { type: 'same', old: 1, new: 1, text: 'alpha' },
      { type: 'delete', old: 2, new: null, text: 'beta' },
      { type: 'add', old: null, new: 2, text: 'BETA' },
      { type: 'same', old: 3, new: 3, text: 'gamma' },
    ],
    more: 0,
  });
  assert.deepEqual((await diffOf(run1, 'odd "name"\\\n.txt')).body.lines, [
    { type: 'delete', old: 1, new: null, text: 'before' },
    { type: 'add', old: null, new: 1, text: 'after' },
  ]);
  assert.deepEqual((await diffOf(run1, 'ชีต เรียน.txt')).body.lines, [
    { type: 'same', old: 1, new: 1, text: 'บรรทัดหนึ่ง' },
    { type: 'add', old: null, new: 2, text: 'บรรทัดสอง' },
  ]);
  assert.deepEqual((await diffOf(run1, 'html.txt')).body.lines, [
    { type: 'delete', old: 1, new: null, text: '<p>before</p>' },
    { type: 'add', old: null, new: 1, text: '<script>alert(1)</script>' },
  ]);

  // 4. Permissions-only, symlink target (never following outside target), binary, >1 MB, and >5,000 lines.
  assert.deepEqual((await diffOf(run1, 'script.sh')).body, { kind: 'mode', lines: [], more: 0 });
  const linkDiff = await diffOf(run1, 'link');
  assert.equal(linkDiff.status, 200);
  assert.deepEqual(linkDiff.body.lines, [
    { type: 'delete', old: 1, new: null, text: join(outside, 'secret.txt') },
    { type: 'add', old: null, new: 1, text: 'sub/target.txt' },
  ]);
  assert.ok(!JSON.stringify(linkDiff.body).includes('TOP_SECRET_OUTSIDE'));
  assert.deepEqual((await diffOf(run1, 'bin.dat')).body, { kind: 'binary', lines: [], more: 0 });
  assert.deepEqual((await diffOf(run1, 'big.txt')).body, { kind: 'large', lines: [], more: 0 });
  const longDiff = await diffOf(run1, 'long.txt');
  assert.equal(longDiff.body.kind, 'text');
  assert.equal(longDiff.body.lines.length, 5000);
  assert.equal(longDiff.body.more, 200);

  // 5. Path validation: traversal, unchanged file, missing query, and another run's file all return 404.
  for (const badPath of ['../outside/secret.txt', 'unchanged.txt', 'another.txt', '']) {
    assert.equal((await diffOf(run1, badPath)).status, 404);
  }
  assert.equal((await diffOf(run2, 'another.txt')).status, 200);

  // 6. Expired snapshots return 404 with the standard message.
  rmSync(join(app.options.dataDir, 'snapshots'), { recursive: true, force: true });
  const expired = await diffOf(run1, 'multi.txt');
  assert.equal(expired.status, 404);
  assert.equal(expired.body.error.message, 'The file list of this task is gone');
});

test('GET runs/:id/diff separates a file from a folder that reuses its name', async (t) => {
  const app = await start(t);
  const folder = join(app.root, 'work');
  mkdirSync(join(folder, 'dir'), { recursive: true });
  writeFileSync(join(folder, 'plain'), 'old plain\nsecond line\n');
  writeFileSync(join(folder, 'dir/a.txt'), 'in dir\n');
  writeFileSync(join(folder, 'dir/b.bin'), Buffer.from([0x00, 0x01, 0xff, 0x02]));

  const chat = await app.createChat({ workspace: folder });
  const mutate = [
    "const fs = require('fs');",
    "fs.unlinkSync('plain');",
    "fs.mkdirSync('plain');",
    "fs.writeFileSync('plain/one.txt', 'inside new folder\\n');",
    "fs.writeFileSync('plain/two.bin', Buffer.from([0x00, 0xfe, 0x03]));",
    "fs.rmSync('dir', { recursive: true, force: true });",
    "fs.writeFileSync('dir', 'now a plain file\\n');",
  ].join('\n');
  const script64 = Buffer.from(mutate, 'utf8').toString('base64');
  const { body: { runId } } = await app.send(chat.id, `[run] node -e "eval(Buffer.from('${script64}','base64').toString())"`);
  await app.finished(chat.id);

  const diffOf = (path: string) => app.request('GET', `runs/${runId}/diff?path=${encodeURIComponent(path)}`);

  // File replaced by a folder containing text and binary files.
  assert.deepEqual((await diffOf('plain')).body, {
    kind: 'text',
    lines: [
      { type: 'delete', old: 1, new: null, text: 'old plain' },
      { type: 'delete', old: 2, new: null, text: 'second line' },
    ],
    more: 0,
  });
  assert.deepEqual((await diffOf('plain/one.txt')).body, {
    kind: 'text',
    lines: [{ type: 'add', old: null, new: 1, text: 'inside new folder' }],
    more: 0,
  });
  assert.deepEqual((await diffOf('plain/two.bin')).body, { kind: 'binary', lines: [], more: 0 });

  // Folder containing text and binary files replaced by a single file.
  assert.deepEqual((await diffOf('dir')).body, {
    kind: 'text',
    lines: [{ type: 'add', old: null, new: 1, text: 'now a plain file' }],
    more: 0,
  });
  assert.deepEqual((await diffOf('dir/a.txt')).body, {
    kind: 'text',
    lines: [{ type: 'delete', old: 1, new: null, text: 'in dir' }],
    more: 0,
  });
  assert.deepEqual((await diffOf('dir/b.bin')).body, { kind: 'binary', lines: [], more: 0 });
});
