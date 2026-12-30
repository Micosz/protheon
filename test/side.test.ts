import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Agent } from '../src/agent.ts';
import { startServer } from '../src/server.ts';
import { fakeCodex } from './fake-agent.ts';
import { client, start, tempFolder, testOptions } from './helper.ts';

const over = (run: any) => !['queued', 'running'].includes(run?.status);
const named = (data: any, runId: string) => data.runs.find((run: any) => run.id === runId);
const answer = (data: any, runId: string) => data.messages.find((message: any) => message.runId === runId && message.author !== 'user')?.text;
const records = (prompt: string) => prompt.split('\n').filter((line) => line.startsWith('{"seq"')).map((line) => JSON.parse(line).text);

test('a side question is answered while the main task works, and the main task never sees it', async (t) => {
  const ended: string[] = [];
  const app = await start(t, { onRunEnd: ({ status }) => ended.push(status) });
  const chat = await app.createChat();
  const side = (text: string, more = {}) => app.request('POST', `chats/${chat.id}/side`, { agent: 'claude', text, ...more });
  const ask = async (text: string) => { await app.send(chat.id, text); return app.finished(chat.id); };
  await ask('first');
  const { body: { runId: main } } = await app.send(chat.id, '[slow] main work');
  await app.until(chat.id, (data) => named(data, main).status === 'running');
  assert.equal((await side(' ')).status, 400);
  const asked = await side('[inspect] what is this?');
  assert.equal(asked.status, 202);

  const during = await app.until(chat.id, (data) => over(named(data, asked.body.runId)));
  assert.equal(named(during, main).status, 'running');
  assert.deepEqual([named(during, asked.body.runId).kind, named(during, asked.body.runId).status], ['side', 'succeeded']);
  assert.ok(!during.events.some((event: any) => event.runId === asked.body.runId && event.type === 'files'));
  const seen = JSON.parse(answer(during, asked.body.runId));
  assert.ok(!seen.args.includes('resume'));
  assert.deepEqual([records(seen.prompt)[0], records(seen.prompt).at(-1)], ['first', '[slow] main work']);
  assert.match(seen.prompt, /what is this\?\n\nThis is a side question/);
  const { body: { chats } } = await app.request('GET', 'chats');
  assert.deepEqual([chats[0].lastRun.kind, chats[0].lastRun.status, chats[0].active], ['chat', 'running', true]);
  assert.deepEqual(ended, ['succeeded']); // Only the first task: this one still works.

  assert.equal(named(await app.until(chat.id, (data) => over(named(data, main))), main).status, 'succeeded');
  const codex = JSON.parse((await ask('[inspect]')).messages.at(-1).text);
  assert.ok(codex.args.includes('resume'));
  assert.equal(codex.prompt, '[inspect]'); // It has seen everything else.
  const again = await side('[inspect] and now?'); // Also without a main task, and it does not see the earlier one.
  const { prompt } = JSON.parse(answer(await app.until(chat.id, (data) => over(named(data, again.body.runId))), again.body.runId));
  assert.ok(prompt.includes('main work') && !prompt.includes('what is this?'));
});

test('every agent answers a side question with read-only access', async (t) => {
  const seen: Record<string, boolean[]> = { claude: [], codex: [], gemini: [] };
  const watched = (name: string): Agent => ({ ...fakeCodex, command: (run) => { seen[name]!.push(run.readOnly); return fakeCodex.command(run); } });
  const app = await start(t, { agents: { claude: watched('claude'), codex: watched('codex'), gemini: watched('gemini') } });
  const chat = await app.createChat();
  for (const agent of ['claude', 'codex', 'gemini']) {
    await app.request('POST', `chats/${chat.id}/side`, { agent, text: 'why?' });
    await app.finished(chat.id);
    await app.send(chat.id, 'work', { agent });
    await app.finished(chat.id);
  }
  assert.deepEqual(seen, { claude: [true, false], codex: [true, false], gemini: [true, false] });
});

test('a side question holds up no other chat, and each task is stopped by itself', async (t) => {
  const app = await start(t);
  const folder = join(app.root, 'work');
  mkdirSync(folder);
  const [chat, other] = [await app.createChat({ workspace: folder }), await app.createChat({ workspace: folder })];
  const side = async (text: string) => (await app.request('POST', `chats/${chat.id}/side`, { agent: 'claude', text })).body;
  const stop = (id: string) => app.request('POST', `runs/${id}/stop`);
  const { runId: first } = await side('[stubborn]');
  await app.until(chat.id, (data) => named(data, first).status === 'running');
  await app.send(other.id, 'work'); // Same folder, and the side question still works.
  assert.equal((await app.finished(other.id)).runs[0].status, 'succeeded');
  assert.equal((await side('second')).error.code, 'run_active');

  const { body: { runId: main } } = await app.send(chat.id, '[stubborn]');
  await app.until(chat.id, (data) => named(data, main).status === 'running');
  assert.equal((await app.request('DELETE', `chats/${chat.id}`)).status, 409);
  await stop(first);
  const data = await app.until(chat.id, (now) => over(named(now, first)));
  assert.deepEqual([named(data, first).status, named(data, main).status], ['stopped', 'running']);

  const { runId: last } = await side('[stubborn]');
  await app.until(chat.id, (now) => named(now, last).status === 'running');
  await stop(main);
  const after = await app.until(chat.id, (now) => over(named(now, main)));
  assert.deepEqual([named(after, main).status, named(after, last).status], ['stopped', 'running']);
  assert.equal((await app.request('POST', `runs/${main}/retry`, { agent: 'codex' })).status, 202); // The side question is newer, but the main task can still be tried again.
  assert.equal((await app.request('POST', `runs/${last}/retry`, { agent: 'codex' })).status, 409);
});

test('the live text of a chat is only that of the main task', async (t) => {
  const talks: Agent = { ...fakeCodex, parse: (line) => fakeCodex.parse(line).flatMap((output) => (output.type === 'text' ? [{ type: 'delta' as const, text: output.payload.text }] : [output])) };
  const app = await start(t, { agents: { claude: talks, codex: talks } });
  const chat = await app.createChat();
  const { body: { runId: main } } = await app.send(chat.id, '[slow] main');
  await app.until(chat.id, (data) => data.live.includes('main'));
  const stream = await fetch(`${app.origin}/api/events?after=0`, { headers: { cookie: app.cookie } });
  const { body: { runId } } = await app.request('POST', `chats/${chat.id}/side`, { agent: 'claude', text: '[inspect] aside' });
  const data = await app.until(chat.id, (now) => over(named(now, runId)));
  assert.ok(answer(data, runId).includes('aside') && !data.live.includes('aside') && data.live.includes('main'));
  await app.until(chat.id, (now) => over(named(now, main)));
  let sent = '';
  for await (const chunk of stream.body!) {
    sent += Buffer.from(chunk).toString('utf8');
    if (sent.includes('"status":"succeeded"') && sent.split('"status":"succeeded"').length > 2) break;
  }
  const deltas = sent.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6))).filter(({ type }) => type === 'delta');
  assert.ok(deltas.length > 0 && deltas.every((event) => event.runId === main));
});

test('after a crash, both the main task and the side question are stopped', async (t) => {
  const root = tempFolder(t);
  const child = fork(new URL('./serve.ts', import.meta.url), [root]);
  t.after(() => child.kill('SIGKILL'));
  const [{ port, loginUrl }] = await once(child, 'message') as [{ port: number; loginUrl: string }];
  const first = await client(port, loginUrl);
  const [chat, idle] = [await first.createChat(), await first.createChat()];
  await first.send(chat.id, '[stubborn]');
  await first.request('POST', `chats/${chat.id}/side`, { agent: 'claude', text: '[stubborn]' });
  const beat = join(chat.workspace, 'heartbeat.txt');
  await first.until(chat.id, (data) => data.runs.length === 2 && data.events.filter((event: any) => event.type === 'text').length === 2 && existsSync(beat));
  child.kill('SIGKILL');
  await once(child, 'exit');

  const server = await startServer(testOptions(root));
  t.after(() => server.stop());
  const size = statSync(beat).size;
  await sleep(200);
  assert.equal(statSync(beat).size, size); // Both wrote here.
  const again = await client(server.port, server.loginUrl());
  const { body } = await again.request('GET', `chats/${chat.id}`);
  assert.deepEqual(body.runs.map((run: any) => [run.kind, run.errorCode]).sort(), [['chat', 'interrupted'], ['side', 'interrupted']]);
  assert.equal((await again.request('GET', `chats/${idle.id}`)).body.runs.length, 0);
});
