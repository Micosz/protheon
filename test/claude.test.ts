import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createClaude } from '../src/claude.ts';
import { killTree } from '../src/process-group.ts';
import { startServer } from '../src/server.ts';
import { fakeCodex } from './fake-agent.ts';
import { client, tempFolder, testOptions } from './helper.ts';

async function startClaude(t: TestContext) {
  const root = tempFolder(t);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  copyFileSync(fileURLToPath(new URL('fake-claude-cli.mjs', import.meta.url)), join(bin, 'fake-claude-cli.mjs'));
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\nexec '${process.execPath}' '${bin}/fake-claude-cli.mjs' "$@"\n`);
  chmodSync(join(bin, 'claude'), 0o755);
  const mode = (value: string) => writeFileSync(join(bin, 'mode'), value);
  mode('good');
  const path = process.env.PATH;
  process.env.PATH = bin + delimiter + path;
  t.after(() => { process.env.PATH = path; });
  const options = { ...testOptions(root), agents: { claude: createClaude(join(root, 'data')), codex: fakeCodex } };
  const server = await startServer(options);
  t.after(() => server.stop());
  const app = await client(server.port, server.loginUrl());
  const calls = () => (existsSync(join(bin, 'calls.jsonl')) ? readFileSync(join(bin, 'calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);
  const send = (chatId: string, text: string, more = {}) => app.send(chatId, text, { agent: 'claude', ...more });
  return { ...app, root, mode, calls, send };
}

test('Claude runs on the plan, inside the sandbox, and continues its session', async (t) => {
  process.env.ANTHROPIC_API_KEY = 'must-not-leak';
  t.after(() => { delete process.env.ANTHROPIC_API_KEY; });
  const app = await startClaude(t);
  const chat = await app.createChat();
  await app.request('PATCH', `chats/${chat.id}`, { network: true });
  await app.send(chat.id, '/usage', { model: 'haiku', effort: 'max' });
  const { runs, messages, events } = await app.finished(chat.id);
  assert.equal(runs[0].status, 'succeeded');
  assert.equal(messages.at(-1).text, 'ได้รับ: \n/usage'); // Not run as one of Claude's own commands.
  const command = events.filter((e: any) => e.type === 'command').at(-1).payload;
  assert.deepEqual(command, { id: 't1', command: 'cat missing', exitCode: 3, output: 'no such file' });
  assert.deepEqual(events.find((e: any) => e.type === 'tool').payload, { id: 't2', name: 'Read', target: 'notes.txt' });
  assert.deepEqual(events.find((e: any) => e.type === 'usage').payload, { inputTokens: 42, cachedInputTokens: 30, outputTokens: 4 });

  await app.request('PATCH', `chats/${chat.id}`, { network: false });
  await app.send(chat.id, 'again');
  await app.finished(chat.id);
  const [first, second] = app.calls();
  assert.ok(first.args.includes('--model=haiku') && second.args.includes('--resume=session-1') && second.args.includes('--model=default'));
  assert.ok(first.args.includes('--effort=max') && !second.args.join(' ').includes('--effort'));
  for (const { args, env, tmpExists } of [first, second]) {
    assert.ok(!env.ANTHROPIC_API_KEY && tmpExists && env.TMPDIR === env.CLAUDE_CODE_TMPDIR && env.TMPDIR.length < 30);
    assert.ok(!existsSync(env.TMPDIR), 'the temporary folder must be removed');
    assert.ok(args.includes('--safe-mode') && args.includes('--strict-mcp-config') && args[args.indexOf('--setting-sources') + 1] === '');
    assert.ok(!args.join(' ').includes('bypassPermissions') && !args.includes('--bare'));
  }
  const settings = ({ args }: any) => JSON.parse(args[args.indexOf('--settings') + 1]);
  assert.deepEqual([first, second].map((call) => settings(call).sandbox.network.allowedDomains), [['*'], []]);
  assert.equal(settings(first).sandbox.allowUnsandboxedCommands, false);

  // #42: WebFetch enabled only when network is on in chats, removed when switched off, never in reviews, URL logged.
  const toolsOf = ({ args }: any) => args[args.indexOf('--tools') + 1].split(',');
  assert.ok(toolsOf(first).includes('WebFetch'));
  assert.ok(settings(first).permissions.allow.includes('WebFetch'));
  assert.ok(settings(first).permissions.deny.includes('WebFetch(domain:localhost)'));
  assert.ok(settings(first).permissions.deny.includes('WebFetch(domain:127.*.*.*)'));
  assert.ok(settings(first).permissions.deny.includes('WebFetch(domain:172.31.*.*)'));
  assert.deepEqual(events.filter((e: any) => e.type === 'tool').map((e: any) => e.payload), [
    { id: 't2', name: 'Read', target: 'notes.txt' },
    { id: 't3', name: 'WebFetch', target: 'https://example.com/docs' },
  ]);
  // Second message had network turned back off -> WebFetch completely gone from tools, allow and deny.
  assert.ok(!toolsOf(second).includes('WebFetch'));
  assert.ok(!settings(second).permissions.allow.includes('WebFetch'));
  assert.ok(!settings(second).permissions.deny.some((rule: string) => rule.startsWith('WebFetch(')));

  // Review never gets WebFetch even when chat network is on.
  await app.request('PATCH', `chats/${chat.id}`, { network: true });
  await app.request('POST', `chats/${chat.id}/review`, { agent: 'claude' });
  await app.finished(chat.id);
  const reviewCall = app.calls().at(-1);
  assert.ok(!toolsOf(reviewCall).includes('WebFetch'));
  assert.ok(!settings(reviewCall).permissions.allow.includes('WebFetch'));
});

test('any leak in the sandbox check disables Claude', async (t) => {
  const app = await startClaude(t);
  const chat = await app.createChat();
  for (const mode of ['reads', 'read-tool', 'write-tool', 'escapes', 'tmp', 'no-attachment', 'edits-attachment', 'review-writes', 'git', 'network', 'webfetch', 'broken-sandbox']) {
    app.mode(mode); // The CLI changed after Protheon started.
    const sent = await app.send(chat.id, 'hello');
    assert.deepEqual([sent.status, sent.body.error?.code], [503, 'sandbox_failed'], mode);
  }
  assert.deepEqual(app.calls(), []);
});

test('Claude needs a plan account and a folder it can protect', async (t) => {
  const app = await startClaude(t);
  const chat = await app.createChat();
  for (const mode of ['signed-out', 'api-account']) {
    app.mode(mode);
    const [claude] = (await app.request('POST', 'status')).body.agents;
    assert.deepEqual([claude.problem.code, claude.problem.command], ['agent_signed_out', 'claude auth login']);
    assert.equal((await app.send(chat.id, 'hello')).body.error.code, 'agent_signed_out');
  }
  app.mode('good');
  mkdirSync(join(app.root, '[CS101]'));
  const odd = await app.createChat({ workspace: join(app.root, '[CS101]') });
  await app.send(odd.id, 'hello');
  assert.equal((await app.finished(odd.id)).runs[0].errorCode, 'invalid_workspace');
  assert.deepEqual(app.calls(), []);
});

test('the models come from the CLI, with their versions and the older ones', async (t) => {
  const app = await startClaude(t);
  const { claude, codex } = (await app.request('GET', 'models')).body;
  assert.deepEqual(claude.slice(0, 2), [
    { id: 'claude-opus-5-5', family: 'Opus', version: '5.5', about: 'For complex work', efforts: ['low', 'max'], standard: true, locked: false },
    { id: 'claude-opus-5', family: 'Opus', version: '5', about: 'For complex work', efforts: ['low', 'max'], standard: false, locked: false },
  ]);
  assert.deepEqual(claude.slice(2).map((model: any) => `${model.id} ${model.version}`),
    ['claude-opus-4-8 4.8', 'claude-opus-4-7 4.7', 'claude-new-7 7']);
  assert.equal(claude.at(-1).about, 'Requires usage credits');
  assert.deepEqual(codex, []);
  app.mode('new-names'); // Claude Code 2.1.358 puts the version in the name and lists the older ones itself.
  assert.deepEqual((await createClaude(join(app.root, 'data')).models())?.map(({ family, version, about, standard }) => [family, version, about, standard]),
    [['Opus', '5.6', 'For complex work', true], ['Opus', '5.5', 'For complex work', false], ['Fable', '5.2', 'Locked. Needs Claude Max or Ultra', false], ['Fable', '5.1', 'Locked. Needs Claude Max or Ultra', false], ['Opus', '4.6', 'For complex work', false]]);
});

test('Fable needs a Max or Ultra plan', async (t) => {
  const app = await startClaude(t);
  const chat = await app.createChat();
  for (const model of ['fable', 'claude-fable-5-2']) {
    await app.send(chat.id, 'hello', { model });
    assert.equal((await app.finished(chat.id)).runs.at(-1).errorCode, 'model_locked');
  }
  assert.deepEqual(app.calls(), []);
  app.mode('max'); // The plan was upgraded while Protheon was open.
  await app.send(chat.id, 'hello', { model: 'fable' });
  assert.equal((await app.finished(chat.id)).runs.at(-1).status, 'succeeded');
  app.mode('good');
  await app.send(chat.id, 'hello');
  await app.finished(chat.id);
  assert.ok(app.calls()[1].args.includes('--model=default')); // Or the session would go on with Fable.
});

test('a lost session is rebuilt, and quota is read live or from the last answer', async (t) => {
  const app = await startClaude(t);
  const chat = await app.createChat();
  assert.equal((await app.request('GET', 'quota')).body.claude, null);
  await app.send(chat.id, 'one');
  await app.finished(chat.id);
  assert.deepEqual((await app.request('GET', 'quota')).body.claude, { exhausted: false, windows: [{ minutes: 300, usedPercent: 35, resetsAt: 1900000000000 }] });
  assert.equal((await createClaude(join(app.root, 'data')).quota())?.windows[0]?.usedPercent, 35); // Still known after a restart.
  app.mode('live-usage');
  const live = { exhausted: false, windows: [{ minutes: 300, usedPercent: 0, resetsAt: null }, { minutes: 10080, usedPercent: 55, resetsAt: Date.parse('2030-01-01') }] };
  assert.deepEqual((await app.request('GET', 'quota')).body.claude, live); // Without another message.
  app.mode('good');
  assert.deepEqual((await app.request('GET', 'quota')).body.claude, live); // Kept when Claude Code does not say.
  app.mode('no-session');
  await app.send(chat.id, 'two');
  const rebuilt = await app.finished(chat.id);
  assert.equal(rebuilt.runs.at(-1).status, 'succeeded');
  assert.match(rebuilt.messages.at(-1).text, /"seq":1,[^]*Current user message:\ntwo/);

  app.mode('extra-usage');
  await app.send(chat.id, 'three');
  assert.ok((await app.finished(chat.id)).events.some((e: any) => e.payload.code === 'extra_usage'));
  app.mode('no-quota');
  await app.send(chat.id, 'four');
  const out = await app.finished(chat.id);
  assert.equal(out.runs.at(-1).status, 'quota_exhausted');
  assert.equal((await createClaude(join(app.root, 'data')).quota())?.exhausted, false); // An old refusal must not fail a new run.
  assert.equal(out.messages.at(-1).text, 'four'); // The CLI's error text is not an answer.
});

test('an answer is shown while it is written, and kept when it is cut off', async (t) => {
  const app = await startClaude(t);
  const chat = await app.createChat();
  const stream = await fetch(`${app.origin}/api/events`, { headers: { cookie: app.cookie } });
  app.mode('hangs');
  const { body: { runId } } = await app.send(chat.id, 'hello');
  await app.until(chat.id, (data) => data.live === 'ได้รับ');
  await app.request('POST', `runs/${runId}/stop`);
  const { live, messages, events } = await app.finished(chat.id);
  assert.deepEqual([live, messages.at(-1).text, messages.at(-1).partial], ['', 'ได้รับ', true]);
  assert.ok(!events.some((e: any) => e.type === 'delta')); // Only the whole text is saved.
  let sent = '';
  for await (const chunk of stream.body!.pipeThrough(new TextDecoderStream())) if ((sent += chunk).includes('"stopped"')) break;
  assert.match(sent, /\n\ndata: [^\n]*"type":"delta","payload":\{"at":3,"text":"รับ"\}/); // No ID, or a reconnecting page would skip events.
});

test('stopping by force also ends commands in a group of their own', async (t) => {
  const inner = `require('node:child_process').spawn('/bin/sleep', ['60'], { detached: true, stdio: 'inherit' }).on('spawn', function () { console.log(this.pid) })`;
  const child = spawn(process.execPath, ['-e', inner], { detached: true, stdio: ['ignore', 'pipe', 'inherit'] });
  const grandchild = Number(await new Promise((resolve) => child.stdout.once('data', resolve)));
  t.after(() => { try { process.kill(grandchild, 'SIGKILL'); } catch {} });
  assert.ok(killTree(child.pid!));
  for (let i = 0; i < 40; i++) {
    try { process.kill(grandchild, 0); } catch { return; }
    await sleep(25);
  }
  assert.fail('the command is still running');
});
