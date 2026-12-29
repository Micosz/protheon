import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCodex, permissionArgs } from '../src/codex.ts';
import { fakeCodex } from './fake-agent.ts';
import { client, tempFolder, testOptions } from './helper.ts';
import { startServer } from '../src/server.ts';

async function startCodex(t: TestContext) {
  const root = tempFolder(t);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  for (const name of ['fake-codex-cli.mjs', 'fake-codex.mjs']) copyFileSync(fileURLToPath(new URL(name, import.meta.url)), join(bin, name));
  writeFileSync(join(bin, 'codex'), `#!/bin/sh\nexec '${process.execPath}' '${bin}/fake-codex-cli.mjs' "$@"\n`);
  chmodSync(join(bin, 'codex'), 0o755);
  const mode = (value: string) => writeFileSync(join(bin, 'mode'), value);
  mode('good');
  const path = process.env.PATH;
  process.env.PATH = bin + delimiter + path;
  t.after(() => { process.env.PATH = path; });

  const options = { ...testOptions(root), agents: { codex: createCodex(join(root, 'data')), claude: fakeCodex } };
  const server = await startServer(options);
  t.after(() => server.stop());
  const calls = () => readFileSync(join(bin, 'calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  return { mode, calls, options, ...await client(server.port, server.loginUrl()) };
}

test('Codex runs with its own home, the sandbox profile and no API key', async (t) => {
  process.env.OPENAI_API_KEY = 'must-not-leak';
  t.after(() => { delete process.env.OPENAI_API_KEY; });
  const app = await startCodex(t);
  const chat = await app.createChat();
  await app.request('PATCH', `chats/${chat.id}`, { network: true });
  await app.send(chat.id, 'hello');
  assert.equal((await app.finished(chat.id)).runs[0].status, 'succeeded');
  await app.request('PATCH', `chats/${chat.id}`, { network: false });
  await app.send(chat.id, 'again');
  await app.finished(chat.id);

  const calls = app.calls();
  assert.ok(calls.every(({ env }) => env.CODEX_HOME === join(app.options.dataDir, 'codex-home') && !env.OPENAI_API_KEY));
  const [first, second] = calls.filter(({ args }) => args[0] === 'exec').map(({ args }) => args);
  assert.ok(first.includes('permissions.samut.network.enabled=true') && second.includes('permissions.samut.network.enabled=false'));
  assert.equal(second[1], 'resume');
  for (const args of [first, second]) {
    assert.ok(args.includes('--ignore-user-config') && args.includes('approval_policy="never"') && args.at(-1) === '-');
    assert.ok(!args.join(' ').includes('--sandbox') && !args.join(' ').includes('sandbox_mode'));
  }
});

test('any leak in the sandbox check disables Codex', async (t) => {
  const app = await startCodex(t);
  const chat = await app.createChat();
  for (const mode of ['reads', 'writes', 'tmp', 'no-attachment', 'edits-attachment', 'review-writes', 'git', 'network', 'broken-sandbox']) {
    app.mode(mode);
    const { body } = await app.request('POST', 'status');
    assert.equal(body.agents[1].problem?.code, 'sandbox_failed', mode);
    app.mode('good');
    assert.equal((await app.request('POST', 'status')).body.agents[1].available, true);
    app.mode(mode); // The CLI changed after Protheon started.
    const sent = await app.send(chat.id, 'hello');
    assert.deepEqual([sent.status, sent.body.error.code], [503, 'sandbox_failed'], mode);
  }
  assert.ok(!app.calls().some(({ args }) => args[0] === 'exec'));
});

test('signing in is explained and noticed without a restart', async (t) => {
  const app = await startCodex(t);
  const chat = await app.createChat();
  app.mode('signed-out');
  const [, codex] = (await app.request('POST', 'status')).body.agents;
  assert.equal(codex.problem.code, 'agent_signed_out');
  assert.equal(codex.problem.command, `CODEX_HOME='${join(app.options.dataDir, 'codex-home')}' codex login`);
  assert.equal((await app.send(chat.id, 'hello')).body.error.code, 'agent_signed_out');
  app.mode('good');
  assert.equal((await app.request('POST', 'status')).body.agents[1].available, true);
});

test('CLI failures are readable', async (t) => {
  const app = await startCodex(t);
  const chat = await app.createChat();
  await app.send(chat.id, 'hello');
  await app.finished(chat.id);
  app.mode('no-session');
  await app.send(chat.id, 'hello');
  const rebuilt = await app.finished(chat.id);
  assert.equal(rebuilt.runs.at(-1).status, 'succeeded'); // It started again, once, with the whole history.
  assert.match(rebuilt.messages.at(-1).text, /"seq":1,[^]*"seq":2,[^]*Current user message:\nhello/);
  assert.equal(app.calls().filter(({ args }) => args[0] === 'exec').length, 3);
  app.mode('bad-config');
  await app.send(chat.id, 'hello');
  const failed = (await app.finished(chat.id)).runs.at(-1);
  assert.deepEqual([failed.errorCode, failed.errorMessage], ['agent_failed', 'Error: invalid permission profile']);
});

test('the models come from the CLI, with their versions', async (t) => {
  const app = await startCodex(t);
  const { codex } = (await app.request('GET', 'models')).body;
  assert.deepEqual(codex[0], { id: 'gpt-6.3-astra', family: 'Astra', version: '6.3', about: 'Most capable', efforts: ['low', 'max'], standard: true });
  assert.deepEqual(codex.slice(1).map((model: any) => [model.id, model.family, model.version]), [['gpt-5.5', 'GPT', '5.5'], ['odd', 'Odd', '']]);
});

test('running out of quota has its own status, and the message can go to the other agent', async (t) => {
  const app = await startCodex(t);
  const chat = await app.createChat();
  assert.deepEqual((await app.request('GET', 'quota')).body, {
    codex: { exhausted: false, windows: [{ minutes: 300, usedPercent: 7, resetsAt: 1900000000000 }] }, claude: null,
  });
  app.mode('no-quota');
  const { body: { runId } } = await app.send(chat.id, 'hello');
  const out = await app.finished(chat.id);
  assert.deepEqual([out.runs[0].status, out.runs.length], ['quota_exhausted', 1]);
  assert.match(out.runs[0].errorMessage, /reached its limit\. It is back on .*2030/);

  assert.equal((await app.request('POST', `runs/${runId}/retry`, { agent: 'claude' })).status, 202);
  const data = await app.finished(chat.id);
  assert.deepEqual(data.messages.map((m: any) => m.author), ['user', 'claude']);
  assert.match(data.messages[1].text, /^รับข้อความแล้ว: hello\n/);
  for (const id of [runId, data.runs[1].id]) assert.equal((await app.request('POST', `runs/${id}/retry`, { agent: 'claude' })).status, 400);
});

test('a model name reaches the CLI, and nothing else can', async (t) => {
  const app = await startCodex(t);
  const chat = await app.createChat();
  assert.equal((await app.send(chat.id, 'hi', { model: 'x --sandbox' })).status, 400);
  await app.send(chat.id, 'hi', { model: 'gpt-5.1[x]' });
  assert.equal((await app.finished(chat.id)).runs[0].model, 'gpt-5.1[x]');
  assert.ok(app.calls().at(-1).args.includes('--model=gpt-5.1[x]'));
});

test('a path cannot change the permission profile', () => {
  const args = permissionArgs({ runDir: '/งาน "}, \\ \'x\'/run', network: false, attachments: ['/แนบ \\a.pdf'], readOnly: false });
  assert.equal(args[3], String.raw`permissions.samut.filesystem={":minimal"="read","/private/tmp"="none","/private/var/tmp"="none","/opt/homebrew"="read","/งาน \"}, \\ 'x'/run"="write","/แนบ \\a.pdf"="read",":workspace_roots"={"."="write",".git"="read",".codex"="read",".claude"="read"}}`);
});
