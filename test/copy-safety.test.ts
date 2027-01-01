import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { ServerOptions } from '../src/server.ts';
import { fakeCodex } from './fake-agent.ts';
import { start } from './helper.ts';

async function project(t: TestContext, change: Partial<ServerOptions> = {}) {
  const app = await start(t, { reportBatchMs: 60_000, ...change });
  const folder = join(app.root, 'work');
  mkdirSync(folder);
  const made = (await app.request('POST', 'projects', { name: 'Safe', workspace: folder, agent: 'codex', autoStart: false })).body.project;
  const { body: { chat: coord } } = await app.request('POST', `projects/${made.id}/coordinator`);
  /** Starts a sub-task and returns its chat ID at once. */
  const begin = async (prompt: string, independent = true) => {
    await app.send(coord.id, '[propose]');
    const { proposals } = await app.finished(coord.id);
    const { body } = await app.request('POST', `proposals/${proposals.at(-1).id}/start`, { prompt, independent });
    return body.chat.id as string;
  };
  const task = async (prompt: string, independent = true) => {
    const id = await begin(prompt, independent);
    await app.finished(id);
    return id;
  };
  const read = (name: string) => readFileSync(join(folder, name), 'utf8').trim();
  return { ...app, folder, project: made, coord, begin, task, read };
}

test('a task that worked in a copy can never restore the project folder', async (t) => {
  const { folder, request, task, read } = await project(t);
  writeFileSync(join(folder, 'mine.txt'), 'old');
  const id = await task('[run] echo made > made.txt');
  writeFileSync(join(folder, 'mine.txt'), 'typed later');
  const [run] = (await request('GET', `chats/${id}`)).body.runs;
  assert.equal((await request('GET', `runs/${run.id}/restore`)).body.available, false);
  assert.equal((await request('POST', `runs/${run.id}/restore`, {})).status, 409);
  assert.equal(read('mine.txt'), 'typed later');
});

test('undoing an accept keeps everything that was done after it', async (t) => {
  const { folder, request, task, read } = await project(t);
  writeFileSync(join(folder, 'mine.txt'), 'old');
  const first = await task('[run] echo one > one.txt');
  const second = await task('[run] echo two > two.txt');
  for (const id of [first, second]) assert.equal((await request('POST', `chats/${id}/accept`, {})).status, 200);
  writeFileSync(join(folder, 'mine.txt'), 'typed later');
  assert.equal((await request('POST', `chats/${first}/undo-accept`, {})).status, 200);
  assert.equal(existsSync(join(folder, 'one.txt')), false);
  assert.equal(read('two.txt'), 'two');
  assert.equal(read('mine.txt'), 'typed later');
  assert.equal((await request('GET', `chats/${first}`)).body.chat.copyStatus, 'discarded');

  writeFileSync(join(folder, 'two.txt'), 'two, then edited');
  assert.equal((await request('POST', `chats/${second}/undo-accept`, {})).status, 409);
  assert.equal(read('two.txt'), 'two, then edited');
});

test('a side question about a task works in its open copy', async (t) => {
  const { folder, request, task, until } = await project(t);
  const id = await task('[run] echo made > made.txt');
  assert.equal((await request('POST', `chats/${id}/side`, { agent: 'codex', text: '[run] cat made.txt > seen.txt; exit 0' })).status, 202);
  await until(id, (d) => d.runs.length === 2 && d.runs[1].status === 'succeeded');
  assert.equal(existsSync(join(folder, 'seen.txt')), false);
  assert.ok((await request('GET', `chats/${id}/copy`)).body.added.includes('seen.txt'));
});

test('a failed redo keeps the copy', async (t) => {
  const { request, task } = await project(t, { agents: { codex: fakeCodex } });
  const id = await task('[run] echo made > made.txt');
  assert.equal((await request('POST', `chats/${id}/redo`, { agent: 'gemini' })).status, 503);
  assert.deepEqual((await request('GET', `chats/${id}/copy`)).body.added, ['made.txt']);
});

test('stopping a task while its copy fails ends it', async (t) => {
  const { request, begin, until } = await project(t, { copyCommand: () => ({ file: '/bin/sh', args: ['-c', 'sleep 1; exit 1'] }) });
  const id = await begin('[run] true');
  await until(id, (d) => d.chat.copyStatus === 'copying');
  await request('POST', `runs/${(await request('GET', `chats/${id}`)).body.runs[0].id}/stop`);
  await until(id, (d) => d.runs[0].status === 'stopped');
});

test('files and folders can trade places', async (t) => {
  const { folder, request, task, read } = await project(t);
  writeFileSync(join(folder, 'a'), 'file');
  mkdirSync(join(folder, 'd'));
  writeFileSync(join(folder, 'd', 'x'), 'x');
  const id = await task('[run] rm a && mkdir a && echo in > a/b && rm -r d && echo flat > d');
  assert.equal((await request('POST', `chats/${id}/accept`, {})).status, 200);
  assert.deepEqual([read('a/b'), read('d')], ['in', 'flat']);
  assert.equal((await request('POST', `chats/${id}/undo-accept`, {})).status, 200);
  assert.deepEqual([read('a'), read('d/x')], ['file', 'x']);
});

test('links inside the folder can be changed, and a link that leaves it changes nothing', async (t) => {
  const { folder, request, task, read } = await project(t);
  writeFileSync(join(folder, 'a.txt'), 'a');
  writeFileSync(join(folder, 'b.txt'), 'b');
  symlinkSync('a.txt', join(folder, 'link'));
  const good = await task('[run] rm link && ln -s b.txt link');
  assert.equal((await request('POST', `chats/${good}/accept`, {})).status, 200);
  assert.equal(read('link'), 'b');
  const bad = await task('[run] echo new > a.txt && ln -s /etc/hosts out');
  assert.equal((await request('POST', `chats/${bad}/accept`, {})).status, 400);
  assert.equal(read('a.txt'), 'a');
});

test('an accept that stops halfway can be tried again, and its undo still goes back to before the first try', async (t) => {
  const { folder, request, task, read } = await project(t);
  mkdirSync(join(folder, 'd', 'node_modules'), { recursive: true });
  writeFileSync(join(folder, 'd', 'node_modules', 'kept'), 'kept');
  writeFileSync(join(folder, 'd', 'x'), 'x');
  const id = await task('[run] rm -r d && echo flat > d');
  for (let i = 0; i < 2; i++) assert.equal((await request('POST', `chats/${id}/accept`, {})).status, 409); // The skipped folder is in the way.
  const { chat } = (await request('GET', `chats/${id}`)).body;
  assert.deepEqual([chat.copyStatus, chat.undoAvailable], ['open', true]);
  assert.match(chat.copyReason, /stopped halfway/);
  assert.equal(existsSync(join(folder, 'd', 'x')), false);
  assert.equal((await request('POST', `chats/${id}/undo-accept`, {})).status, 200);
  assert.deepEqual([read('d/x'), read('d/node_modules/kept')], ['x', 'kept']);
  assert.equal((await request('GET', `chats/${id}`)).body.chat.copyReason, null);
});
