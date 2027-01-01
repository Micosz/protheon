import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createGemini, parseGeminiQuota } from '../src/gemini.ts';
import { createGeminiParser } from '../src/gemini-output.ts';
import { startServer } from '../src/server.ts';
import { fakeCodex } from './fake-agent.ts';
import { client, tempFolder, testOptions } from './helper.ts';

async function startGemini(t: TestContext) {
  const root = tempFolder(t);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  copyFileSync(fileURLToPath(new URL('fake-agy-cli.mjs', import.meta.url)), join(bin, 'fake-agy-cli.mjs'));
  writeFileSync(join(bin, 'agy'), `#!/bin/sh\nexec '${process.execPath}' '${bin}/fake-agy-cli.mjs' "$@"\n`);
  chmodSync(join(bin, 'agy'), 0o755);
  const mode = (value: string) => writeFileSync(join(bin, 'mode'), value);
  mode('good');
  const path = process.env.PATH;
  process.env.PATH = bin + delimiter + path;
  t.after(() => { process.env.PATH = path; });
  const options = { ...testOptions(root), agents: { claude: fakeCodex, gemini: createGemini(join(root, 'data')) } };
  const server = await startServer(options);
  t.after(() => server.stop());
  const app = await client(server.port, server.loginUrl());
  const calls = () => (existsSync(join(bin, 'calls.jsonl')) ? readFileSync(join(bin, 'calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);
  const send = (chatId: string, text: string, more = {}) => app.send(chatId, text, { agent: 'gemini', ...more });
  return { ...app, root, options, mode, calls, send };
}

test('Gemini runs in its own home, inside the sandbox, and continues its session', async (t) => {
  process.env.GEMINI_API_KEY = 'must-not-leak';
  t.after(() => { delete process.env.GEMINI_API_KEY; });
  const app = await startGemini(t);
  const chat = await app.createChat();
  await app.request('PATCH', `chats/${chat.id}`, { network: true });
  await app.send(chat.id, '/usage\n"สอง"', { model: 'gemini-4-neon', effort: 'low' });
  const { runs, messages, events } = await app.finished(chat.id);
  assert.equal(runs[0].status, 'succeeded');
  assert.deepEqual([messages.at(-1).author, messages.at(-1).text], ['gemini', 'ได้รับ: \n/usage\n"สอง"']);
  const command = events.filter((e: any) => e.type === 'command');
  assert.deepEqual(command.map((e: any) => e.payload.exitCode), [undefined, 3]);
  assert.equal(command[1].payload.output, 'no such file\nend\n');
  assert.deepEqual(events.filter((e: any) => e.type === 'tool').map((e: any) => [e.payload.name, e.payload.target]), [['Read', 'notes.txt']]);

  await app.request('PATCH', `chats/${chat.id}`, { network: false });
  await app.send(chat.id, 'again');
  await app.finished(chat.id);
  const [first, second] = app.calls();
  assert.ok(first.args.includes('--model=gemini-4-neon') && first.args.includes('--effort=low'));
  assert.ok(second.args.includes('--conversation=conversation-1') && !/--model|--effort/.test(second.args.join(' ')));
  assert.equal(second.prompt, 'again');
  for (const { args, env, event, tmpExists } of [first, second]) {
    assert.ok(event === 'user' && tmpExists && !env.GEMINI_API_KEY && env.HOME === join(app.options.dataDir, 'gemini-home'));
    assert.ok(args.includes('--no-server') && !args.includes('--dangerously-skip-permissions'));
  }
  const [on, off] = [first, second].map(({ args }) => JSON.parse(args[args.indexOf('--settings') + 1]));
  assert.ok(on.enableTerminalSandbox && on.toolPermission === 'proceed-in-sandbox' && !on.allowNonWorkspaceAccess);
  assert.deepEqual([on, off].map(({ permissions: { allow, deny } }) => [allow, deny].map((rules) => rules.includes('read_url(*)'))), [[true, false], [false, true]]);
  for (const name of ['.git', '.GIT', '.aGeNtS']) assert.ok(off.permissions.deny.includes(`write_file(${join(chat.workspace, name)})`), name);
});

test('any leak in the sandbox check disables Gemini', async (t) => {
  const app = await startGemini(t);
  const chat = await app.createChat();
  for (const mode of ['reads', 'read-tool', 'write-tool', 'folders', 'no-attachment', 'review-writes', 'git', 'network', 'broken-sandbox', 'one-turn']) {
    app.mode(mode); // The CLI changed after Protheon started.
    const sent = await app.send(chat.id, 'hello');
    assert.deepEqual([sent.status, sent.body.error?.code], [503, 'sandbox_failed'], mode);
  }
  assert.deepEqual(app.calls(), []);
  app.mode('signed-out');
  const { problem } = (await app.request('POST', 'status')).body.agents.at(-1);
  assert.equal(problem.code, 'agent_signed_out');
  assert.ok(problem.command.startsWith(`HOME='${join(app.options.dataDir, 'gemini-home')}' `), problem.command);
});

test('Gemini refuses a folder whose files could run programs outside the sandbox', async (t) => {
  const app = await startGemini(t);
  const refused = async (workspace: string) => {
    const chat = await app.createChat({ workspace });
    await app.send(chat.id, 'hello');
    return (await app.finished(chat.id)).runs[0].errorCode;
  };
  const folder = (...names: string[]) => { const path = join(app.root, ...names); mkdirSync(path, { recursive: true }); return path; };
  folder('.agents'); // Above the folder, but not in the same repository.
  assert.equal(await refused(folder('plain')), null);
  folder('own', '_agents');
  assert.equal(await refused(join(app.root, 'own')), 'invalid_workspace');
  folder('repository', '.git');
  folder('repository', '.agents');
  assert.equal(await refused(folder('repository', 'part', 'inner')), 'invalid_workspace');
  assert.equal(await refused(folder('odd*')), 'invalid_workspace');
  assert.equal(app.calls().length, 1);
});

test('a lost session is rebuilt, and a refused action or an error is not a finished answer', async (t) => {
  const app = await startGemini(t);
  const chat = await app.createChat();
  await app.send(chat.id, 'one');
  await app.finished(chat.id);
  app.mode('no-session');
  await app.send(chat.id, 'two');
  const rebuilt = await app.finished(chat.id);
  assert.equal(rebuilt.runs.at(-1).status, 'succeeded');
  assert.match(rebuilt.messages.at(-1).text, /"seq":1,[^]*Current user message:\ntwo/);
  app.mode('refused');
  await app.send(chat.id, 'three');
  const stopped = await app.finished(chat.id);
  assert.deepEqual([stopped.runs.at(-1).status, stopped.runs.at(-1).errorMessage], ['failed', "Gemini stopped because it is not allowed to read a file outside this chat's folder"]);
  assert.equal(stopped.messages.at(-1).partial, true);
  app.mode('api-error');
  await app.send(chat.id, 'four');
  assert.equal((await app.finished(chat.id)).runs.at(-1).errorMessage, 'the model is busy');
  app.mode('hangs');
  const { body: { runId } } = await app.send(chat.id, 'five');
  await app.until(chat.id, (data) => data.live === 'ได้รับ: ');
  await app.request('POST', `runs/${runId}/stop`);
  assert.deepEqual((await app.finished(chat.id)).messages.at(-1).text, 'ได้รับ: ');
});

test('Gemini quota parses agy usage --json for Gemini Models only and serves GET /api/quota', async (t) => {
  assert.equal(parseGeminiQuota('not json'), null);
  assert.equal(parseGeminiQuota(JSON.stringify({ command: { data: { groups: [{ name: 'Claude and GPT models', buckets: [{ id: '3p-5h', window: '5h', remaining_fraction: 0 }] }] } } })), null);

  const app = await startGemini(t);
  const { status, body } = await app.request('GET', 'quota');
  assert.equal(status, 200);
  assert.deepEqual(body.gemini, {
    exhausted: false,
    windows: [
      { minutes: 300, usedPercent: 4.5, resetsAt: Date.parse('2026-12-31T18:03:50Z') },
      { minutes: 10080, usedPercent: 57.1, resetsAt: Date.parse('2027-01-03T22:58:18Z') },
    ],
  });

  app.mode('quota-exhausted');
  const exhausted = (await app.request('GET', 'quota')).body.gemini;
  assert.equal(exhausted.exhausted, true);
  assert.equal(exhausted.windows[0].usedPercent, 100);

  app.mode('quota-bad');
  assert.equal((await app.request('GET', 'quota')).body.gemini, null);
});

test('the models come from the CLI, one for all its effort levels', async (t) => {
  const app = await startGemini(t);
  assert.deepEqual((await app.request('GET', 'models')).body.gemini.map((model: any) => [model.id, model.family, model.version, model.efforts]), [
    ['gemini-4-neon', 'Neon', '4', ['low', 'high', 'xhigh']], ['gemini-3.8-flash', 'Flash', '3.8', ['low']], ['other-one', 'Other One', '', []],
  ]);
});

test('Gemini read_url emits a WebFetch tool event with its URL', () => {
  const parse = createGeminiParser();
  const events = parse({
    event: 'step_update',
    step_update: {
      conversation_id: 'c1', step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_url',
      tool_info: { parameters: { url: 'https://example.com/page' } },
    },
  });
  assert.deepEqual(events, [{ type: 'tool', payload: { id: 'c1/1', name: 'WebFetch', target: 'https://example.com/page' } }]);
});
