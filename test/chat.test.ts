import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/server.ts';
import { fakeCodex } from './fake-agent.ts';
import { client, start, tempFolder, testOptions } from './helper.ts';

test('the page opens while the agents are still being checked', async (t) => {
  const root = tempFolder(t);
  let finishCheck = () => {};
  const checked = new Promise<void>((resolve) => { finishCheck = resolve; });
  const slow = { ...fakeCodex, check: async () => { await checked; return fakeCodex.check(); } };
  let starting: ReturnType<typeof startServer>;
  const url = await new Promise<string>((onListen) => { starting = startServer({ ...testOptions(root), agents: { codex: slow }, onListen }); });
  t.after(async () => (await starting).stop());
  const { port, origin } = new URL(url);
  const app = await client(Number(port), url);
  assert.equal((await fetch(origin)).status, 200);
  const early = await app.request('GET', 'status');
  assert.deepEqual([early.status, early.body.error.code], [503, 'starting']);
  assert.equal((await fetch(`${origin}/api/status`)).status, 401);
  finishCheck();
  await starting!;
  assert.equal((await app.request('GET', 'status')).status, 200);
});

test('with checkAgentsInBackground, the server opens immediately while agents finish checking in the background', async (t) => {
  const root = tempFolder(t);
  let finishCheck = () => {};
  const checked = new Promise<void>((resolve) => { finishCheck = resolve; });
  const slow = { ...fakeCodex, check: async () => { await checked; return fakeCodex.check(); } };
  const server = await startServer({ ...testOptions(root), agents: { codex: slow }, checkAgentsInBackground: true });
  t.after(() => server.stop());
  const app = await client(server.port, server.loginUrl());

  // Status and chats are immediately readable while codex is still checking in the background.
  const initial = await app.request('GET', 'status');
  assert.equal(initial.status, 200);
  const codexInitial = initial.body.agents.find((a: any) => a.name === 'codex');
  assert.equal(codexInitial.checking, true);
  assert.equal(codexInitial.available, false);
  assert.equal((await app.request('GET', 'chats')).status, 200);

  // Once the background check finishes, codex flips to available without restarting.
  finishCheck();
  let readyStatus: any = null;
  for (let i = 0; i < 40; i++) {
    readyStatus = (await app.request('GET', 'status')).body.agents.find((a: any) => a.name === 'codex');
    if (!readyStatus.checking) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(readyStatus.checking, false);
  assert.equal(readyStatus.available, true);
});

test('a chat is saved, and a second message continues the same session', async (t) => {
  const app = await start(t);
  const chat = await app.createChat({ title: 'งานแรก' });
  assert.equal((await app.send(chat.id, 'สวัสดี\u2028บรรทัดใหม่')).status, 202);
  const first = await app.finished(chat.id);
  assert.equal(first.runs[0].status, 'succeeded');
  assert.deepEqual(first.messages.map((m: any) => [m.author, m.partial]), [['user', false], ['codex', false]]);
  assert.equal(first.messages[1].text, 'รับข้อความแล้ว: สวัสดี\u2028บรรทัดใหม่\n\nเสร็จแล้ว\n\n```js\nconsole.log("สวัสดี");\n```');
  assert.deepEqual(first.events.map((e: any) => e.type), ['status', 'text', 'command', 'command', 'notice', 'text', 'usage', 'files', 'status']);

  await app.send(chat.id, '[inspect]');
  const second = await app.finished(chat.id);
  const seen = JSON.parse(second.messages.at(-1).text);
  assert.equal(seen.args[1], 'resume');
  assert.equal(seen.prompt, '[inspect]');
  assert.equal(seen.cwd, chat.workspace);

  await app.server.stop();
  const again = await startServer(app.options);
  t.after(() => again.stop());
  const reopened = await client(again.port, again.loginUrl());
  assert.equal((await reopened.request('GET', `chats/${chat.id}`)).body.messages.length, 4);
});

test('the agent gets only the listed environment', async (t) => {
  process.env.OPENAI_API_KEY = 'must-not-leak';
  t.after(() => { delete process.env.OPENAI_API_KEY; });
  const app = await start(t);
  const chat = await app.createChat();
  await app.send(chat.id, '[inspect]');
  const { env } = JSON.parse((await app.finished(chat.id)).messages[1].text);
  const allowed = ['PATH', 'HOME', 'USER', 'LANG', 'TERM', 'TMPDIR', 'TMPPREFIX', 'GIT_CONFIG_GLOBAL', '__CF_USER_TEXT_ENCODING'];
  assert.deepEqual(Object.keys(env).filter((key) => !allowed.includes(key)), []);
  assert.ok(env.TMPDIR.startsWith(join(app.options.dataDir, 'runs')));
  assert.deepEqual(readdirSync(join(app.options.dataDir, 'runs')), []);
});

test('chats can be renamed and deleted, and the workspace stays', async (t) => {
  const app = await start(t);
  const chat = await app.createChat();
  writeFileSync(join(chat.workspace, 'work.txt'), 'keep');
  assert.equal((await app.request('PATCH', `chats/${chat.id}`, { title: 'ชื่อใหม่' })).body.chat.title, 'ชื่อใหม่');
  assert.equal((await app.request('PATCH', `chats/${chat.id}`, { title: ' ' })).status, 400);
  assert.equal((await app.request('DELETE', `chats/${chat.id}`)).status, 200);
  assert.equal((await app.request('GET', `chats/${chat.id}`)).status, 404);
  assert.equal(readFileSync(join(chat.workspace, 'work.txt'), 'utf8'), 'keep');
});

test('failures are shown, and the next run starts a new session', async (t) => {
  const app = await start(t);
  const chat = await app.createChat();
  await app.send(chat.id, 'hello');
  await app.finished(chat.id);
  await app.send(chat.id, '[fail]');
  const failed = (await app.finished(chat.id)).runs.at(-1);
  assert.deepEqual([failed.status, failed.errorCode, failed.errorMessage], ['failed', 'agent_failed', 'fake failure']);
  await app.send(chat.id, '[silent]');
  assert.equal((await app.finished(chat.id)).runs.at(-1).errorCode, 'bad_output');
  await app.send(chat.id, '[inspect]');
  assert.ok(!JSON.parse((await app.finished(chat.id)).messages.at(-1).text).args.includes('resume'));
});

async function assertQuiet(workspace: string) {
  const file = join(workspace, 'heartbeat.txt');
  const size = statSync(file).size;
  await sleep(200);
  assert.equal(statSync(file).size, size, 'an agent process is still writing');
}
const beating = (workspace: string) => () => existsSync(join(workspace, 'heartbeat.txt'));

test('stop ends a stubborn agent and its children, and keeps partial text', async (t) => {
  const app = await start(t);
  const chat = await app.createChat();
  const { body: { runId } } = await app.send(chat.id, '[stubborn]');
  await app.until(chat.id, beating(chat.workspace));
  assert.equal((await app.request('DELETE', `chats/${chat.id}`)).body.error.code, 'run_active');
  assert.equal((await app.send(chat.id, 'another')).body.error.code, 'run_active');
  assert.equal((await app.request('POST', `runs/${runId}/stop`)).status, 202);
  const data = await app.finished(chat.id);
  assert.equal(data.runs[0].status, 'stopped');
  assert.deepEqual([data.messages[1].text, data.messages[1].partial], ['partial answer', true]);
  await assertQuiet(chat.workspace);
  assert.equal((await app.request('POST', `runs/${runId}/stop`)).status, 202);
});

test('a run that takes too long is stopped', async (t) => {
  const app = await start(t, { timeoutMs: 300 });
  const chat = await app.createChat();
  await app.send(chat.id, '[stubborn]');
  assert.equal((await app.finished(chat.id)).runs[0].errorCode, 'timeout');
});

test('stopping Protheon leaves no agent behind', async (t) => {
  const app = await start(t);
  const chat = await app.createChat();
  await app.send(chat.id, '[stubborn]');
  await app.until(chat.id, beating(chat.workspace));
  await app.server.stop();
  await assertQuiet(chat.workspace);
});

async function serve(t: TestContext, root: string) {
  const child = fork(fileURLToPath(new URL('./serve.ts', import.meta.url)), [root], { stdio: 'inherit' });
  t.after(() => { child.kill('SIGKILL'); });
  const [{ port, loginUrl }] = await once(child, 'message') as [{ port: number; loginUrl: string }];
  return { child, app: await client(port, loginUrl) };
}

test('after a crash, Protheon stops the old agent and marks the run interrupted', async (t) => {
  const root = tempFolder(t);
  const before = await serve(t, root);
  const chat = await before.app.createChat();
  await before.app.send(chat.id, '[stubborn]');
  await before.app.until(chat.id, beating(chat.workspace));
  before.child.kill('SIGKILL');
  await once(before.child, 'exit');
  const size = statSync(join(chat.workspace, 'heartbeat.txt')).size;
  await sleep(200);
  assert.ok(statSync(join(chat.workspace, 'heartbeat.txt')).size > size, 'the orphan should still be running before restart');

  const { app } = await serve(t, root);
  await assertQuiet(chat.workspace);
  const { body } = await app.request('GET', `chats/${chat.id}`);
  assert.equal(body.runs.length, 1);
  assert.deepEqual([body.runs[0].status, body.runs[0].errorCode], ['failed', 'interrupted']);
  assert.deepEqual([body.messages[1].text, body.messages[1].partial], ['partial answer', true]);
});

test('a second Protheon on the same data is refused', async (t) => {
  const app = await start(t);
  await assert.rejects(startServer(app.options), /already open/);
});

test('without agents, chats work but nothing is started', async (t) => {
  const app = await start(t, { agents: {} });
  const chat = await app.createChat();
  const result = await app.send(chat.id, 'hello');
  assert.deepEqual([result.status, result.body.error.code], [503, 'agent_missing']);
  assert.deepEqual((await app.request('GET', `chats/${chat.id}`)).body.messages, []);
});

test('events resume without loss or repeats', async (t) => {
  const app = await start(t);
  const chat = await app.createChat();
  const listen = async (after: number, until: (events: any[]) => boolean, last?: number) => {
    const control = new AbortController();
    const headers: Record<string, string> = { cookie: app.cookie };
    if (last !== undefined) headers['last-event-id'] = String(last);
    const response = await fetch(`${app.origin}/api/events?after=${after}`, { headers, signal: control.signal });
    let raw = '';
    for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
      raw += chunk;
      const events = [...raw.matchAll(/^id: (\d+)\ndata: (.*)\n\n/gm)].map((m) => ({ ...JSON.parse(m[2]!), sent: Number(m[1]) }));
      if (until(events)) {
        setImmediate(() => control.abort());
        return events;
      }
    }
    throw new Error('stream ended');
  };
  const first = listen(0, (events) => events.length >= 2);
  await app.send(chat.id, 'hello');
  const early = await first;
  const last = early.at(-1).id;
  const late = await listen(0, (events) => events.some((e) => e.type === 'status'), last);
  const ids = [...early, ...late].map((e) => e.id);
  const saved = (await app.finished(chat.id)).events;
  assert.deepEqual(ids, saved.map((e: any) => e.id));
  assert.ok([...early, ...late].every((e) => e.chatId === chat.id && e.runId && e.sent === e.id));
});

test('chats can be searched, starred and sent with a thinking level', async (t) => {
  const app = await start(t);
  const [first, second] = [await app.createChat({ title: 'งบ 100%' }), await app.createChat({ title: 'อื่น' })];
  await app.send(second.id, 'เที่ยวเชียงใหม่', { effort: 'high' });
  assert.equal((await app.finished(second.id)).runs[0].effort, 'high');
  const found = async (q: string) => (await app.request('GET', `chats?q=${encodeURIComponent(q)}`)).body.chats.map((chat: any) => chat.id);
  assert.deepEqual([await found('เชียงใหม่'), await found('100%'), await found('0_%'), await found('')], [[second.id], [first.id], [], [second.id, first.id]]);

  assert.equal((await app.request('PATCH', `chats/${first.id}`, { starred: true })).body.chat.starred, true);
  assert.equal((await app.request('PATCH', `chats/${first.id}`, { title: 'ใหม่' })).body.chat.starred, true);
  assert.equal((await app.send(first.id, 'x', { effort: 'huge' })).status, 400);

  assert.equal((await app.request('GET', 'status')).body.theme, 'light');
  assert.equal((await app.request('PATCH', 'settings', { theme: 'dark' })).body.theme, 'dark');
  assert.equal((await app.request('PATCH', 'settings', { theme: 'pink' })).status, 400);
  assert.equal((await app.request('PATCH', 'settings', { sidebar: 'closed' })).body.sidebar, 'closed');
  assert.equal((await app.request('GET', 'status')).body.figure, 'cloud');
  assert.equal((await app.request('PATCH', 'settings', { figure: 'grass' })).body.figure, 'grass');
  assert.equal((await app.request('PATCH', 'settings', { figure: 'rose' })).status, 400);
  assert.deepEqual((({ theme, sidebar }) => [theme, sidebar])((await app.request('GET', 'status')).body), ['dark', 'closed']);
  assert.equal((await app.request('PATCH', 'settings', { backupDir: '/' })).status, 400);
});
