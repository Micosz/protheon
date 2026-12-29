import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { startServer } from '../src/server.ts';
import { client, tempFolder, testOptions } from './helper.ts';

/** Two devices that share one backup folder. */
function devices(t: TestContext) {
  const root = tempFolder(t);
  const backups = join(root, 'backups');
  mkdirSync(backups);
  const open = async (deviceName: string, connect = false) => {
    const folder = join(root, deviceName);
    mkdirSync(join(folder, 'home'), { recursive: true });
    const server = await startServer({ ...testOptions(folder), deviceName, leaseMs: 40 });
    t.after(() => server.stop());
    const app = await client(server.port, server.loginUrl());
    if (connect) assert.equal((await app.request('PUT', 'settings', { backupFolder: backups, dailyBackup: true })).status, 200);
    const lease = async () => (await app.request('GET', 'status')).body.lease;
    const titles = async () => (await app.request('GET', 'chats')).body.chats.map((c: any) => c.title).sort();
    const leaseBecomes = async (state: string) => {
      for (let i = 0; i < 100 && (await lease()).state !== state; i++) await sleep(20);
      assert.equal((await lease()).state, state);
    };
    return { ...app, server, lease, titles, leaseBecomes, dataDir: join(folder, 'data') };
  };
  const files = () => readdirSync(backups).filter((name) => name.endsWith('.sqlite'));
  return { backups, open, files };
}

test('a second device is read-only until the first one closes', async (t) => {
  const { open, files, backups } = devices(t);
  const a = await open('MacBook', true);
  assert.deepEqual(await a.lease(), { state: 'held' });
  const chat = await a.createChat({ title: 'จาก A' });

  const b = await open('iMac', true);
  const { lastSeen, ...lease } = await b.lease();
  assert.deepEqual(lease, { state: 'locked', deviceName: 'MacBook', released: false });
  assert.ok(Date.now() - lastSeen < 5000);
  for (const [method, path] of [['POST', 'chats'], ['POST', 'backups'], ['POST', 'backups/restore'], ['DELETE', `chats/${chat.id}`]] as const) {
    assert.equal((await b.request(method, path, method === 'POST' ? {} : undefined)).body.error.code, 'device_locked', path);
  }

  await a.server.stop(); // Makes a last backup, then lets go.
  assert.equal(files().length, 1);
  assert.equal(JSON.parse(readFileSync(join(backups, 'samut-lease.json'), 'utf8')).released, true);
  await b.server.stop();
  assert.equal(files().length, 1);

  const c = await open('iMac'); // Nothing local, newer work elsewhere: offer it.
  const { choice, state } = await c.lease();
  assert.deepEqual([state, choice.type, choice.deviceName], ['choose', 'restore', 'MacBook']);
  assert.equal((await c.request('POST', 'chats', {})).body.error.code, 'backup_conflict');
  assert.equal((await c.request('POST', 'backups/restore', { backupId: choice.backupId })).status, 200);
  assert.deepEqual([await c.lease(), await c.titles()], [{ state: 'held' }, ['จาก A']]);

  await c.server.stop(); // No changes: nothing new to save, and nothing to ask next time.
  assert.equal(files().length, 1);
  const again = await open('MacBook');
  assert.deepEqual(await again.lease(), { state: 'held' });
  await again.createChat({ title: 'เพิ่ม' });
  await again.server.stop();
  assert.equal(files().length, 2);
});

test('taking over lets the first device finish, and a conflict keeps both sides', async (t) => {
  const { open, files, backups } = devices(t);
  const a = await open('MacBook', true);
  const chat = await a.createChat({ title: 'จาก A' });
  const b = await open('iMac', true);
  const { body: { runId } } = await a.send(chat.id, '[stubborn]');
  await a.until(chat.id, (data) => data.events.some((e: any) => e.type === 'text'));

  assert.equal((await b.request('POST', 'lease/takeover')).status, 200);
  assert.equal((await b.lease()).state, 'held');
  await a.leaseBecomes('locked');
  assert.equal((await a.request('GET', `chats/${chat.id}`)).body.runs[0].status, 'running');
  assert.equal((await a.send(chat.id, 'more')).body.error.code, 'device_locked');
  assert.equal((await a.request('POST', `runs/${runId}/stop`)).status, 202);
  await a.finished(chat.id);

  await b.createChat({ title: 'จาก B' });
  await b.server.stop();
  await a.server.stop();
  assert.equal(files().length, 1);

  const back = await open('MacBook');
  const { choice, state } = await back.lease();
  assert.deepEqual([state, choice.type, choice.deviceName], ['choose', 'conflict', 'iMac']);
  assert.deepEqual(await back.titles(), ['จาก A']);
  const theirs = files()[0]!;
  const before = readFileSync(join(backups, theirs));
  assert.equal((await back.request('POST', 'lease/keep')).status, 200); // Keep ours; theirs stays as a file.
  assert.deepEqual([await back.titles(), (await back.lease()).state, files().length], [['จาก A'], 'held', 2]);
  assert.deepEqual(readFileSync(join(backups, theirs)), before);

  assert.equal((await back.request('POST', 'backups/restore', { backupId: choice.backupId })).status, 200); // Changed our mind.
  assert.deepEqual(await back.titles(), ['จาก B']);
  assert.ok(readdirSync(back.dataDir).some((name) => name.startsWith('before-restore-')));
  await back.server.stop();
  assert.equal((await (await open('MacBook')).lease()).state, 'held');
});

test('a heartbeat that is written late does not undo a takeover', async (t) => {
  const { open, backups } = devices(t);
  const file = join(backups, 'samut-lease.json');
  const read = () => JSON.parse(readFileSync(file, 'utf8'));
  const a = await open('MacBook', true);
  const b = await open('iMac', true);
  const late = JSON.stringify(read());
  await b.request('POST', 'lease/takeover');
  await a.leaseBecomes('locked');
  for (let round = 0; round < 5; round++) {
    writeFileSync(`${file}.late`, late);
    renameSync(`${file}.late`, file); // Never half written, like Protheon's own.
    for (let i = 0; i < 100 && read().deviceName !== 'iMac'; i++) await sleep(20);
    assert.deepEqual([read().deviceName, (await b.lease()).state, (await a.lease()).state], ['iMac', 'held', 'locked']);
  }
});

test('an unreadable newest backup is not ignored, and a missing folder does not block work', async (t) => {
  const { open, files, backups } = devices(t);
  writeFileSync(join(backups, 'samut-2999-01-01T00-00-00.000Z-00000000-0000-4000-8000-000000000000.sqlite'), 'half synced');
  const a = await open('MacBook', true);
  assert.equal((await a.lease()).choice.type, 'unreadable');
  assert.equal((await a.request('POST', 'lease/keep')).status, 200);
  await a.createChat();
  await a.server.stop();

  renameSync(backups, `${backups}-away`);
  const b = await open('MacBook');
  assert.equal((await b.lease()).state, 'offline');
  await b.createChat();
  renameSync(`${backups}-away`, backups);
  await b.leaseBecomes('held');
  assert.equal((await b.request('PUT', 'settings', { backupFolder: '', dailyBackup: true })).status, 200);
  assert.equal((await b.lease()).state, 'none');
  assert.equal(files().length, 4); // The work done while it was away was saved as soon as it came back.
  assert.equal(JSON.parse(readFileSync(join(backups, 'samut-lease.json'), 'utf8')).released, true);
});

test('backfilling run_files on startup does not look like a local conflict', async (t) => {
  const { open } = devices(t);
  const a1 = await open('MacBook', true);
  const chat = await a1.createChat({ title: 'จาก A' });
  await a1.send(chat.id, '[run] echo hi > a.txt');
  await a1.finished(chat.id);
  await a1.server.stop();

  // Back up A while run_files is empty (as an older Protheon would), while keeping its snapshots on disk.
  const dbPathA = join(a1.dataDir, 'samut.sqlite');
  const execA = (sqlText: string) => { const sql = new DatabaseSync(dbPathA); sql.exec(sqlText); sql.close(); };
  execA('DELETE FROM run_files');
  const a2 = await open('MacBook');
  assert.equal((await a2.request('POST', 'backups')).status, 201);
  await a2.server.stop();

  const b = await open('iMac', true);
  const { choice: choiceB } = await b.lease();
  assert.equal(choiceB.type, 'restore');
  assert.equal((await b.request('POST', 'backups/restore', { backupId: choiceB.backupId })).status, 200);
  await b.createChat({ title: 'จาก B' });
  await b.server.stop();

  // Re-trigger backfill on A: the added run_files rows must not make A look locally changed.
  execA("DELETE FROM settings WHERE key = 'runFilesBackfilled'");
  const a3 = await open('MacBook');
  const { state, choice } = await a3.lease();
  assert.deepEqual([state, choice.type, choice.deviceName], ['choose', 'restore', 'iMac']);
});
