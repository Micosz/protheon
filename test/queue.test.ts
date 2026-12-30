import assert from 'node:assert/strict';
import { existsSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { startServer } from '../src/server.ts';
import { client, start, tempFolder, testOptions } from './helper.ts';

const last = (data: any) => data.runs.at(-1);
const position = (data: any) => data.events.findLast((e: any) => e.type === 'status').payload.queuePosition;

test('chats in separate folders run together, and a shared folder is used in turn', async (t) => {
  const app = await start(t);
  const folder = join(app.root, 'work');
  mkdirSync(join(folder, 'inner'), { recursive: true });
  symlinkSync(folder, join(app.root, 'link'));
  const outer = await app.createChat({ workspace: folder });
  const inner = await app.createChat({ workspace: join(folder, 'inner') });
  const linked = await app.createChat({ workspace: join(app.root, 'link') });
  const apart = await app.createChat();

  const { body: { runId } } = await app.send(outer.id, '[stubborn]');
  await app.send(inner.id, 'second');
  const waiting = await app.send(linked.id, 'third');
  await app.send(apart.id, 'hello');
  assert.equal(last(await app.finished(apart.id)).status, 'succeeded');

  const read = async (id: string) => (await app.request('GET', `chats/${id}`)).body;
  assert.equal(last(await read(outer.id)).status, 'running');
  assert.deepEqual([last(await read(inner.id)).status, position(await read(inner.id))], ['queued', 1]);
  assert.deepEqual([last(await read(linked.id)).status, position(await read(linked.id))], ['queued', 2]);

  await app.request('POST', `runs/${runId}/stop`); // A stopped run lets the next one in.
  const second = last(await app.finished(inner.id));
  const third = last(await app.finished(linked.id));
  assert.deepEqual([second.status, third.status], ['succeeded', 'succeeded']);
  assert.ok(second.startedAt >= last(await read(outer.id)).endedAt && third.startedAt >= second.endedAt);
  assert.equal((await read(linked.id)).runs[0].id, waiting.body.runId);
});

test('a waiting run can be stopped, and keeps the saved session', async (t) => {
  const app = await start(t);
  const folder = join(app.root, 'work');
  mkdirSync(folder);
  const [first, second] = [await app.createChat({ workspace: folder }), await app.createChat({ workspace: folder })];
  await app.send(second.id, 'hello');
  await app.finished(second.id);

  const busy = await app.send(first.id, '[stubborn]');
  const queued = await app.send(second.id, 'never mind');
  assert.equal((await app.send(second.id, 'more')).body.error.code, 'run_active');
  await app.request('POST', `runs/${queued.body.runId}/stop`);
  const stopped = last((await app.request('GET', `chats/${second.id}`)).body);
  assert.deepEqual([stopped.status, stopped.startedAt], ['stopped', null]);
  await app.request('POST', `runs/${busy.body.runId}/stop`);
  await app.finished(first.id);

  await app.send(second.id, '[inspect]');
  assert.equal(JSON.parse((await app.finished(second.id)).messages.at(-1).text).args[1], 'resume');
});

test('a folder replaced while a run waits stops that run', async (t) => {
  const app = await start(t);
  const folder = join(app.root, 'work');
  mkdirSync(folder);
  const [first, second] = [await app.createChat({ workspace: folder }), await app.createChat({ workspace: folder })];
  const busy = await app.send(first.id, '[stubborn]');
  await app.send(second.id, 'hello');
  renameSync(folder, `${folder}-moved`);
  symlinkSync(app.options.dataDir, folder);
  await app.request('POST', `runs/${busy.body.runId}/stop`);
  assert.equal(last(await app.finished(second.id)).errorCode, 'invalid_workspace');
});

test('the list of chats says how the newest run of each one is going', async (t) => {
  const app = await start(t);
  const folder = join(app.root, 'work');
  mkdirSync(folder);
  const [first, second, unused] = [await app.createChat({ workspace: folder }), await app.createChat({ workspace: folder }), await app.createChat()];
  const runOf = async (id: string) => (await app.request('GET', 'chats')).body.chats.find((chat: any) => chat.id === id).lastRun;
  assert.equal(await runOf(unused.id), null);

  const { body: { runId } } = await app.send(first.id, '[stubborn]');
  await app.until(first.id, (data) => last(data).status === 'running');
  await app.send(second.id, '[run] test -f ready');
  const { startedAt, ...working } = await runOf(first.id);
  assert.ok(startedAt > 0);
  assert.deepEqual(working, { agent: 'codex', kind: 'chat', status: 'running', errorMessage: null, endedAt: null });
  assert.equal((await runOf(second.id)).status, 'queued');

  await app.request('POST', `runs/${runId}/stop`);
  const failedId = last(await app.finished(second.id)).id;
  const failed = await runOf(second.id);
  assert.deepEqual([(await runOf(first.id)).status, failed.status, typeof failed.errorMessage, failed.endedAt >= failed.startedAt], ['stopped', 'failed', 'string', true]);
  writeFileSync(join(folder, 'ready'), '');
  await app.request('POST', `runs/${failedId}/retry`, { agent: 'claude' });
  await app.finished(second.id);
  assert.deepEqual([(await runOf(second.id)).agent, (await runOf(second.id)).status], ['claude', 'succeeded']);
  await app.request('POST', `chats/${second.id}/review`, { agent: 'claude' });
  await app.finished(second.id);
  const reviewed = (await app.request('GET', 'chats?q=ready')).body.chats[0].lastRun;
  assert.deepEqual([reviewed.agent, reviewed.kind, reviewed.status], ['claude', 'review', 'succeeded']);
});

test('queued messages run in order with prior context, carry attachments, and pause on failure', async (t) => {
  const app = await start(t);
  const folder = join(app.root, 'work');
  mkdirSync(folder);
  const chat = await app.createChat({ title: 'Queue test', workspace: folder });

  // Send a slow message, then queue two messages (the first with an attachment).
  await app.send(chat.id, '[slow] first step', { agent: 'codex' });
  const upload = await fetch(`${app.origin}/api/chats/${chat.id}/attachments`, {
    method: 'POST',
    headers: { Cookie: app.cookie, Origin: app.origin, 'X-File-Name': encodeURIComponent('note.txt') },
    body: Buffer.from('queued file content'),
  });
  assert.equal(upload.status, 201);
  const { attachment } = await upload.json() as { attachment: { id: string } };

  const q1 = await app.send(chat.id, 'second step', { queue: true, agent: 'claude', attachmentIds: [attachment.id] });
  assert.equal(q1.status, 202);
  assert.ok(q1.body.queued?.id);
  const q2 = await app.send(chat.id, '[inspect] third step', { queue: true, agent: 'codex' });
  assert.equal(q2.status, 202);
  assert.ok(q2.body.queued?.id);

  // Edit q1 text before it runs.
  const edited = await app.request('PATCH', `queued/${q1.body.queued.id}`, { text: 'second step edited' });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.queued.text, 'second step edited');

  // Wait until all 3 runs complete in order.
  const done = await app.until(chat.id, (d) => d.queued.length === 0 && d.runs.length === 3 && d.runs.every((r: any) => r.status === 'succeeded'));
  const userMsgs = done.messages.filter((m: any) => m.author === 'user').map((m: any) => m.text);
  assert.deepEqual(userMsgs, ['[slow] first step', 'second step edited', '[inspect] third step']);
  // Attachment reached the second run, and third run saw second run's reply.
  const secondAnswer = done.messages.find((m: any) => m.runId === done.runs[1].id && m.author !== 'user').text;
  assert.ok(secondAnswer.includes('note.txt'));
  const thirdInspect = JSON.parse(done.messages.at(-1).text);
  assert.ok(thirdInspect.prompt.includes('second step edited'));

  // Failure pauses the queue; POST /continue resumes it.
  const { body: { runId: failRun } } = await app.send(chat.id, '[stubborn] stop me', { agent: 'codex' });
  await app.until(chat.id, (d) => d.events.some((e: any) => e.runId === failRun && e.type === 'text'));
  const qAfterFail = await app.send(chat.id, 'after stop', { queue: true, agent: 'codex' });
  assert.ok(qAfterFail.body.queued?.id);
  await app.request('POST', `runs/${failRun}/stop`);
  const paused = await app.until(chat.id, (d) => d.runs.at(-1).status === 'stopped' && d.queued[0]?.paused === true);
  assert.equal(paused.queued.length, 1);

  const resumed = await app.request('POST', `chats/${chat.id}/continue`);
  assert.equal(resumed.status, 202);
  const afterContinue = await app.until(chat.id, (d) => d.queued.length === 0 && d.runs.at(-1).status === 'succeeded');
  assert.equal(afterContinue.messages.filter((m: any) => m.author === 'user').at(-1).text, 'after stop');

  // Removing a queued message deletes its attachment from disk.
  const { body: { runId: slowRun } } = await app.send(chat.id, '[stubborn] hold', { agent: 'codex' });
  const up2 = await fetch(`${app.origin}/api/chats/${chat.id}/attachments`, {
    method: 'POST',
    headers: { Cookie: app.cookie, Origin: app.origin, 'X-File-Name': encodeURIComponent('drop.txt') },
    body: Buffer.from('drop me'),
  });
  const { attachment: att2 } = await up2.json() as { attachment: { id: string } };
  const qDrop = await app.send(chat.id, 'drop this', { queue: true, attachmentIds: [att2.id] });
  const attPath = join(app.options.dataDir, 'attachments', chat.id, att2.id, 'drop.txt');
  assert.ok(existsSync(attPath));
  assert.equal((await app.request('DELETE', `queued/${qDrop.body.queued.id}`)).status, 200);
  assert.ok(!existsSync(attPath));
  await app.request('POST', `runs/${slowRun}/stop`);
  await app.finished(chat.id);
});

test('restart keeps queued messages paused, backups omit queues, and losing lease stops queue progression', async (t) => {
  const root = tempFolder(t);
  const options = testOptions(root);
  const folder = join(root, 'work');
  const backups = join(root, 'backups');
  mkdirSync(folder);
  mkdirSync(backups);

  const first = await startServer(options);
  const api1 = await client(first.port, first.loginUrl());
  await api1.request('PUT', 'settings', { backupFolder: backups, dailyBackup: false });
  const chat = await api1.createChat({ title: 'Persist queue', workspace: folder });
  const { body: { runId } } = await api1.send(chat.id, '[stubborn] running', { agent: 'codex' });
  await api1.until(chat.id, (d) => d.events.some((e: any) => e.runId === runId && e.type === 'text'));
  const q = await api1.send(chat.id, 'survives restart', { queue: true, agent: 'codex' });
  assert.ok(q.body.queued?.id);
  await api1.request('POST', `runs/${runId}/stop`);
  await api1.finished(chat.id);

  // Backup must not contain queued messages.
  const { body: { backupId } } = await api1.request('POST', 'backups');
  await first.stop();

  // Reopen server: queue is still present and paused (never auto-started).
  const second = await startServer({ ...options, leaseMs: 40 });
  let secondStopped = false;
  t.after(() => secondStopped ? undefined : second.stop());
  const api2 = await client(second.port, second.loginUrl());
  const reopened = (await api2.request('GET', `chats/${chat.id}`)).body;
  assert.equal(reopened.queued.length, 1);
  assert.equal(reopened.queued[0].text, 'survives restart');
  assert.equal(reopened.queued[0].paused, true);

  // Restore backup: queued_messages in restored DB must be empty.
  assert.equal((await api2.request('POST', 'backups/restore', { backupId })).status, 200);
  assert.equal((await api2.request('GET', `chats/${chat.id}`)).body.queued.length, 0);

  // Two chats sharing a folder alternate fairly instead of one chat monopolizing the folder.
  const other = await api2.createChat({ title: 'Other chat', workspace: folder });
  await api2.send(chat.id, '[slow] c1-1', { agent: 'codex' });
  await api2.send(chat.id, 'c1-2', { queue: true, agent: 'codex' });
  await api2.send(other.id, 'c2-1', { agent: 'codex' });
  const c1Done = await api2.until(chat.id, (d) => d.queued.length === 0 && d.runs.filter((r: any) => r.status === 'succeeded').length >= 2);
  const c2Done = await api2.finished(other.id);
  const c2Run = c2Done.runs.at(-1);
  const c1SecondRun = c1Done.runs.at(-1);
  assert.ok(c2Run.startedAt <= c1SecondRun.startedAt, 'other waiting chat should start before chat1 queued follow-up');

  // Losing lease prevents queued message from auto-starting.
  const { body: { runId: lockRun } } = await api2.send(chat.id, '[slow] before lock', { agent: 'codex' });
  await api2.send(chat.id, 'must not auto-start after lock', { queue: true, agent: 'codex' });
  for (let i = 0; i < 50 && (await api2.request('GET', 'status')).body.lease.state !== 'locked'; i++) {
    // Written again each time, because a heartbeat that was already on its way can replace it.
    writeFileSync(join(backups, 'samut-lease.json'), JSON.stringify({
      deviceId: 'other-device', deviceName: 'Other Mac', heartbeatAt: Date.now(), released: false, term: 99,
    }));
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal((await api2.request('GET', 'status')).body.lease.state, 'locked');
  await api2.until(chat.id, (d) => d.runs.find((r: any) => r.id === lockRun)?.status === 'succeeded');
  await new Promise((resolve) => setTimeout(resolve, 150));
  const afterLock = (await api2.request('GET', `chats/${chat.id}`)).body;
  assert.equal(afterLock.queued.length, 1);
  assert.equal(afterLock.queued[0].paused, true);
  // Persisted in SQLite after clean stop.
  await second.stop();
  secondStopped = true;
  const sqlCheck = new DatabaseSync(join(options.dataDir, 'samut.sqlite'), { readOnly: true });
  assert.equal(sqlCheck.prepare('SELECT count(*) AS c FROM queued_messages').get()!.c, 1);
  sqlCheck.close();
});
