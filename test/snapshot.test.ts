import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createSnapshots } from '../src/snapshot.ts';
import { start, tempFolder } from './helper.ts';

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
    deleted: ['link', 'odd "name"\\\n.txt', 'run.sh', 'sub/a.txt'], skipped: ['big.bin'],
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
