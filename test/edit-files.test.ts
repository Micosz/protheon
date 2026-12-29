import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { start } from './helper.ts';

type App = Awaited<ReturnType<typeof start>>;
const ask = async (app: App, id: string, text: string, more = {}) => {
  const { status, body } = await app.send(id, text, more);
  assert.equal(status, 202, JSON.stringify(body));
  return app.finished(id);
};

test('the folder goes back to before the first try, the new message works from there, and the undo stays', async (t) => {
  const app = await start(t);
  const chat = await app.createChat();
  const files = () => Object.fromEntries(readdirSync(chat.workspace).sort().map((name) => [name, readFileSync(join(chat.workspace, name), 'utf8')]));
  writeFileSync(join(chat.workspace, 'mine.txt'), 'first');
  await ask(app, chat.id, '[run] echo one > one.txt');
  const start1 = files();
  const { body: { runId } } = await app.send(chat.id, '[run] echo two > two.txt; exit 1');
  await app.finished(chat.id);
  await app.request('POST', `runs/${runId}/retry`, { agent: 'claude' });
  await app.finished(chat.id);
  writeFileSync(join(chat.workspace, 'mine.txt'), 'second');
  const present = files();
  assert.notDeepEqual(present, start1);

  assert.deepEqual((await app.request('GET', `runs/${runId}/restore`)).body, { available: true, otherChats: 0 });
  assert.deepEqual(files(), present); // Asking changes nothing.
  assert.equal((await app.request('POST', `runs/${runId}/restore`, {})).status, 200);
  assert.deepEqual(files(), start1);
  const data = await ask(app, chat.id, '[run] ls > seen.txt', { replaces: runId });
  assert.equal(files()['seen.txt'], 'mine.txt\none.txt\nseen.txt\n');
  assert.ok(data.runs.slice(1, 3).every((run: any) => run.replacedAt));

  assert.equal((await app.request('POST', `runs/${runId}/restore`, { undo: true })).status, 200);
  assert.deepEqual(files(), present);
});

test('the warning counts chats that worked in the same or a nested folder since then', async (t) => {
  const app = await start(t);
  const folder = join(app.root, 'work');
  mkdirSync(join(folder, 'inner'), { recursive: true });
  const [chat, same, inner, early, idle, apart] = [
    await app.createChat({ workspace: folder }), await app.createChat({ workspace: folder }), await app.createChat({ workspace: join(folder, 'inner') }),
    await app.createChat({ workspace: folder }), await app.createChat({ workspace: folder }), await app.createChat(),
  ];
  await ask(app, early.id, 'before');
  const first = (await ask(app, chat.id, 'one')).runs[0].id;
  await ask(app, chat.id, 'two');
  await app.request('POST', `chats/${chat.id}/fork`, {}); // Its copies of old runs are not new work.
  await app.request('POST', `chats/${early.id}/review`, { agent: 'claude' }); // A review changes no files.
  await app.finished(early.id);
  for (const { id } of [same, same, inner, apart]) await ask(app, id, 'work');
  assert.equal((await app.request('GET', `chats/${idle.id}`)).body.runs.length, 0);
  assert.deepEqual((await app.request('GET', `runs/${first}/restore`)).body, { available: true, otherChats: 2 });
  assert.equal((await app.request('GET', 'runs/no/restore')).status, 404);

  const { body: { runId } } = await app.send(inner.id, '[stubborn]');
  const before = (await app.request('GET', `chats/${chat.id}`)).body;
  assert.equal((await app.request('POST', `runs/${first}/restore`, {})).body.error.code, 'workspace_busy');
  const after = (await app.request('GET', `chats/${chat.id}`)).body;
  assert.deepEqual([after.runs, after.messages], [before.runs, before.messages]);
  await app.request('POST', `runs/${runId}/stop`);
  await app.finished(inner.id);

  rmSync(join(app.options.dataDir, 'snapshots'), { recursive: true });
  assert.equal((await app.request('GET', `runs/${first}/restore`)).body.available, false);
});
