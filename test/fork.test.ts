import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { start } from './helper.ts';

type App = Awaited<ReturnType<typeof start>>;
const read = async (app: App, id: string) => (await app.request('GET', `chats/${id}`)).body;
const ask = async (app: App, id: string, text: string, more = {}) => {
  assert.equal((await app.send(id, text, more)).status, 202);
  return app.finished(id);
};
const fork = async (app: App, id: string, body = {}) => {
  const { status, body: result } = await app.request('POST', `chats/${id}/fork`, body);
  assert.equal(status, 201, JSON.stringify(result));
  return result.chat;
};
const inspect = async (app: App, id: string, agent = 'codex') => JSON.parse((await ask(app, id, '[inspect]', { agent })).messages.at(-1).text);
const seqs = (prompt: string) => [...prompt.matchAll(/^\{"seq":(\d+)/gm)].map((match) => Number(match[1]));

test('a branch has the history up to its answer, and each agent starts from that', async (t) => {
  const app = await start(t);
  const { project } = (await app.request('POST', 'projects', { name: 'Thesis' })).body;
  const chat = await app.createChat({ title: 'ก'.repeat(200), projectId: project.id });
  await app.request('PATCH', `chats/${chat.id}`, { network: true, starred: true });
  await ask(app, chat.id, 'one');
  await ask(app, chat.id, 'two', { model: 'm', effort: 'high' });
  await ask(app, chat.id, 'three');
  const before = await read(app, chat.id);

  const whole = await fork(app, chat.id);
  assert.deepEqual([whole.title, whole.workspace, whole.projectId, whole.network, whole.starred],
    [`${'ก'.repeat(191)} (branch)`, chat.workspace, project.id, false, false]);
  const copied = await read(app, whole.id);
  assert.equal(copied.messages.length, 6);
  assert.deepEqual([copied.events, copied.runs.some((run: any) => run.files || before.runs.some((old: any) => old.id === run.id))], [[], false]);

  const middle = await fork(app, chat.id, { upToRunId: before.runs[1].id });
  const part = await read(app, middle.id);
  const plain = (data: any) => data.messages.map(({ runId, ...message }: any) => message);
  assert.deepEqual(plain(part), plain(before).slice(0, 4));
  const facts = (run: any) => [run.agent, run.model, run.effort, run.status, run.createdAt, run.startedAt, run.endedAt];
  assert.deepEqual(part.runs.map(facts), before.runs.slice(0, 2).map(facts));

  for (const agent of ['codex', 'claude']) {
    const seen = await inspect(app, (await fork(app, middle.id)).id, agent);
    assert.ok(!seen.args.includes('resume'));
    assert.deepEqual(seqs(seen.prompt), [1, 2, 3, 4]);
    assert.ok(!seen.prompt.includes('three'));
  }
  assert.deepEqual(await read(app, chat.id), { ...before, latestEventId: (await read(app, chat.id)).latestEventId });
  const old = await inspect(app, chat.id);
  assert.ok(old.args.includes('resume'));
  assert.equal(old.prompt, '[inspect]');
});

test('a branch keeps a retried message whole, and refuses what is not a finished answer of the chat', async (t) => {
  const app = await start(t);
  const chat = await app.createChat();
  const { body: { runId } } = await app.send(chat.id, '[stubborn]');
  await app.until(chat.id, (data) => data.events.some((event: any) => event.type === 'text'));
  assert.equal((await app.request('POST', `chats/${chat.id}/fork`, { upToRunId: runId })).status, 400);
  assert.deepEqual((await read(app, (await fork(app, chat.id)).id)).messages, []); // Its only work is not over.
  await app.request('POST', `runs/${runId}/stop`);
  await app.finished(chat.id);

  const retry = await app.request('POST', `runs/${runId}/retry`, { agent: 'claude' });
  await app.until(chat.id, (data) => data.runs[1]?.status === 'running' && data.events.some((event: any) => event.runId === retry.body.runId && event.type === 'text'));
  const early = await fork(app, chat.id); // Without the retry, the half answer is all there is.
  await app.request('POST', `runs/${retry.body.runId}/stop`);
  await app.finished(chat.id);
  assert.deepEqual(seqs((await inspect(app, early.id)).prompt), [1, 2]);

  const late = await fork(app, chat.id, { upToRunId: retry.body.runId });
  assert.equal((await read(app, late.id)).messages.length, 3);
  assert.deepEqual(seqs((await inspect(app, late.id)).prompt), [1, 3]); // The first half answer was replaced by the second.

  const other = await app.createChat();
  for (const upToRunId of [runId, 'no', 5, null]) assert.equal((await app.request('POST', `chats/${other.id}/fork`, { upToRunId })).status, 400);
  assert.equal((await app.request('POST', 'chats/no/fork', {})).status, 404);
});

test('a branch has its own attachments, and either chat can be deleted', async (t) => {
  const app = await start(t);
  const chat = await app.createChat();
  const upload = async (name: string) => (await app.request('POST', `chats/${chat.id}/attachments`, Buffer.from(name), { 'x-file-name': name })).body.attachment.id;
  await ask(app, chat.id, 'read these', { attachmentIds: [await upload('kept.txt'), await upload('lost.txt')] });
  await upload('unsent.txt');
  writeFileSync(join(chat.workspace, 'work.txt'), 'work');
  const files = (id: string) => join(app.options.dataDir, 'attachments', id);
  const lost = (await read(app, chat.id)).attachments[1];
  rmSync(join(files(chat.id), lost.id), { recursive: true }); // As after a restore from a backup.

  const [first, second] = [await fork(app, chat.id), await fork(app, chat.id)];
  assert.equal((await app.request('DELETE', `chats/${chat.id}`)).status, 200);
  const { attachments, runs } = await read(app, first.id);
  assert.deepEqual(attachments.map((file: any) => [file.name, file.runId]), [['kept.txt', runs[0].id], ['lost.txt', runs[0].id]]);
  assert.deepEqual(readdirSync(files(first.id)), [attachments[0].id]);
  assert.equal(readFileSync(join(files(first.id), attachments[0].id, 'kept.txt'), 'utf8'), 'kept.txt');

  assert.equal((await app.request('DELETE', `chats/${second.id}`)).status, 200);
  assert.equal((await read(app, first.id)).messages.length, 2);
  assert.equal(readFileSync(join(chat.workspace, 'work.txt'), 'utf8'), 'work');
});

test('a branch that cannot copy a file leaves nothing', async (t) => {
  const app = await start(t);
  const chat = await app.createChat();
  const { body: { attachment } } = await app.request('POST', `chats/${chat.id}/attachments`, Buffer.from('data'), { 'x-file-name': 'a.txt' });
  await ask(app, chat.id, 'read this', { attachmentIds: [attachment.id] });
  const file = join(app.options.dataDir, 'attachments', chat.id, attachment.id, 'a.txt');
  rmSync(file);
  mkdirSync(file); // A folder can't be copied as a file.
  assert.equal((await app.request('POST', `chats/${chat.id}/fork`, {})).status, 500);
  assert.equal((await app.request('GET', 'chats')).body.chats.length, 1);
  assert.deepEqual(readdirSync(join(app.options.dataDir, 'attachments')), [chat.id]);
});

test('a chat and its branch take turns in their folder', async (t) => {
  const app = await start(t);
  const chat = await app.createChat();
  await ask(app, chat.id, 'hello');
  const { body: { runId } } = await app.send(chat.id, '[stubborn]');
  const copy = await fork(app, chat.id); // While the first one works.
  assert.equal((await read(app, copy.id)).messages.length, 2);
  await app.send(copy.id, 'next');
  assert.equal((await read(app, copy.id)).runs.at(-1).status, 'queued');
  await app.request('POST', `runs/${runId}/stop`);
  assert.equal((await app.finished(copy.id)).runs.at(-1).status, 'succeeded');
  assert.equal((await read(app, chat.id)).runs.at(-1).status, 'stopped');
});
