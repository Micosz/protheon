import assert from 'node:assert/strict';
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { start } from './helper.ts';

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
