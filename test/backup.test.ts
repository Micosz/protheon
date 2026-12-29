import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createBackups } from '../src/backup.ts';
import { openDb } from '../src/db.ts';
import { start, tempFolder } from './helper.ts';

async function startWithFolder(t: TestContext, folder?: string) {
  const app = await start(t, { deviceName: 'เครื่องทดสอบ' });
  const backups = folder ?? join(app.root, 'backups');
  mkdirSync(backups, { recursive: true });
  const set = (backupFolder: string) => app.request('PUT', 'settings', { backupFolder, dailyBackup: true });
  const { status, body } = await set(backups);
  assert.equal(status, 200, JSON.stringify(body));
  return { ...app, backups, set };
}

test('a backup brings every chat to another data folder', async (t) => {
  const first = await startWithFolder(t);
  const chat = await first.createChat({ title: 'งานกลุ่ม' });
  await first.send(chat.id, 'ความลับในคำสั่ง');
  await first.finished(chat.id);
  const busy = await first.createChat();
  const { body: { runId } } = await first.send(busy.id, '[stubborn]');
  await first.until(busy.id, (data) => data.events.some((e: any) => e.type === 'text'));
  const { body: { backupId } } = await first.request('POST', 'backups');
  assert.equal((await first.request('POST', 'backups/restore', { backupId })).body.error.code, 'run_active');
  await first.request('POST', `runs/${runId}/stop`);
  await first.finished(busy.id);

  const [name] = readdirSync(first.backups);
  assert.ok(name!.includes(backupId));
  assert.equal(statSync(join(first.backups, name!)).mode & 0o777, 0o600);
  const raw = readFileSync(join(first.backups, name!));
  assert.ok(raw.includes('ความลับในคำสั่ง'));
  assert.ok(!raw.includes('notes.txt'), 'command output, even deleted, must not be in the file');

  await first.server.stop();
  const second = await start(t);
  const own = await second.createChat({ title: 'ของเครื่องนี้' });
  await second.request('PUT', 'settings', { backupFolder: first.backups, dailyBackup: true });
  rmSync(chat.workspace, { recursive: true });
  assert.equal((await second.request('POST', 'backups/restore', { backupId })).status, 200);
  const { body } = await second.request('GET', 'chats');
  assert.deepEqual(body.chats.map((c: any) => c.id).sort(), [chat.id, busy.id].sort());
  const interrupted = (await second.request('GET', `chats/${busy.id}`)).body.runs[0];
  assert.deepEqual([interrupted.status, interrupted.errorCode], ['failed', 'interrupted']);
  const kept = readdirSync(second.options.dataDir).find((file) => file.startsWith('before-restore-'))!;
  assert.ok(readFileSync(join(second.options.dataDir, kept)).includes(own.id));

  assert.equal((await second.request('GET', `chats/${chat.id}`)).body.chat.workspaceMissing, true);
  assert.equal((await second.send(chat.id, 'hi')).body.error.code, 'workspace_missing');
  assert.equal((await second.request('PATCH', `chats/${chat.id}`, { workspace: '' })).status, 200);
  await second.send(chat.id, '[inspect]');
  const { args, prompt } = JSON.parse((await second.finished(chat.id)).messages.at(-1).text);
  assert.ok(!args.includes('resume') && prompt.includes('"seq":1,') && prompt.includes('ความลับในคำสั่ง'));
});

test('damaged, newer and unfinished backups are refused, with local data unchanged', async (t) => {
  const app = await startWithFolder(t);
  const chat = await app.createChat();
  await app.send(chat.id, 'hello');
  await app.finished(chat.id);
  const { body: { backupId } } = await app.request('POST', 'backups');
  const file = join(app.backups, readdirSync(app.backups)[0]!);
  const good = readFileSync(file);
  const before = (await app.request('GET', `chats/${chat.id}`)).body;
  const refused = async (id = backupId) => {
    const { status, body } = await app.request('POST', 'backups/restore', { backupId: id });
    assert.deepEqual((await app.request('GET', `chats/${chat.id}`)).body, before);
    return [status, body.error?.code];
  };

  writeFileSync(file, good.subarray(0, good.length / 2));
  assert.deepEqual(await refused(), [400, 'invalid_backup']);
  writeFileSync(file, 'not a database');
  assert.deepEqual(await refused(), [400, 'invalid_backup']);
  writeFileSync(file, good);
  const change = (sql: string) => { const db = new DatabaseSync(file); db.exec(sql); db.close(); };
  change('PRAGMA user_version = 999');
  assert.deepEqual(await refused(), [400, 'invalid_backup']);
  assert.deepEqual(await refused('../../data/samut'), [404, 'not_found']);
  writeFileSync(join(app.backups, '.samut-half.partial'), good.subarray(0, 100));
  assert.equal((await app.request('GET', 'settings')).body.backups.length, 1);
  assert.ok(!readdirSync(app.options.dataDir).some((name) => /\.tmp$|^before-restore/.test(name)));
});

test('the backup folder stays away from agents and from Protheon\'s own data', async (t) => {
  const app = await startWithFolder(t);
  const work = join(app.root, 'work');
  mkdirSync(join(work, 'inner'), { recursive: true });
  symlinkSync(work, join(app.root, 'link'));
  await app.createChat({ workspace: work });
  for (const folder of [work, join(work, 'inner'), join(app.root, 'link'), app.root, app.options.dataDir, join(app.root, 'missing'), 'relative']) {
    assert.equal((await app.set(folder)).status, 400, folder);
  }
  assert.equal((await app.request('POST', 'chats', { workspace: app.backups })).body.error.code, 'invalid_workspace');
});

test('daily backups run only after a change, and the newest 14 are kept', async (t) => {
  const root = tempFolder(t);
  const folder = join(root, 'backups');
  mkdirSync(folder);
  const db = openDb(join(root, 'data'));
  t.after(() => db.close());
  const backups = createBackups({ db, dataDir: join(root, 'data') });
  await backups.daily(); // No folder yet.
  backups.setFolder(folder, []);
  const count = () => readdirSync(folder).length;
  const later = (hours: number) => Date.now() + hours * 60 * 60 * 1000;
  const add = (id: string) => db.run("INSERT INTO chats (id, title, workspace, created_at, updated_at) VALUES (?, 't', '/', 0, 0)", id);
  await backups.daily(); // Nothing to save yet.
  assert.equal(count(), 0);
  add('first');
  await backups.daily();
  assert.equal(count(), 1);
  await backups.daily(later(25));
  assert.equal(count(), 1);
  add('a');
  await backups.daily(later(23));
  assert.equal(count(), 1);
  await backups.daily(later(25));
  assert.equal(count(), 2);
  backups.setDaily(false);
  add('b');
  await backups.daily(later(25));
  assert.equal(count(), 2);

  writeFileSync(join(folder, 'my notes.txt'), '');
  let newest = '';
  for (let i = 0; i < 14; i++) newest = await backups.backUp();
  assert.equal(count(), 15);
  assert.equal((await backups.list())[0]!.id, newest);
});

test('backup and restore keep changed file lists and mark them unrestorable', async (t) => {
  const first = await startWithFolder(t);
  const folder = join(first.root, 'work');
  mkdirSync(folder);
  const chat = await first.createChat({ workspace: folder });
  const { body: { runId } } = await first.send(chat.id, "[run] printf hi > 'บันทึก.txt'");
  await first.finished(chat.id);
  assert.deepEqual((await first.request('GET', `runs/${runId}/changes`)).body, {
    added: ['บันทึก.txt'], changed: [], deleted: [], skipped: [], restorable: true,
  });
  const { body: { backupId } } = await first.request('POST', 'backups');
  await first.server.stop();

  const second = await start(t);
  await second.request('PUT', 'settings', { backupFolder: first.backups, dailyBackup: true });
  assert.equal((await second.request('POST', 'backups/restore', { backupId })).status, 200);
  const { body: restored } = await second.request('GET', `chats/${chat.id}`);
  assert.deepEqual(restored.events, []);
  assert.deepEqual(restored.runs[0].files, { added: 1, changed: 0, deleted: 0 });
  assert.equal(restored.runs[0].restorable, false);
  assert.deepEqual((await second.request('GET', `runs/${runId}/changes`)).body, {
    added: ['บันทึก.txt'], changed: [], deleted: [], skipped: [], restorable: false,
  });
});
