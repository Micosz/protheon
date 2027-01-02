import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createClaudeParser } from '../src/claude-output.ts';
import { createClaude } from '../src/claude.ts';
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
  writeFileSync(join(bin, 'mode'), 'good');
  const path = process.env.PATH;
  process.env.PATH = bin + delimiter + path;
  t.after(() => { process.env.PATH = path; });
  const options = { ...testOptions(root), agents: { claude: createClaude(join(root, 'data')), codex: fakeCodex } };
  const server = await startServer(options);
  t.after(() => server.stop());
  const app = await client(server.port, server.loginUrl());
  const calls = () => (existsSync(join(bin, 'calls.jsonl')) ? readFileSync(join(bin, 'calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);
  return { ...app, root, calls };
}

test('createClaudeParser normalizes prompt_suggestion events and ignores invalid values', (t) => {
  const root = tempFolder(t);
  const { parse } = createClaudeParser(join(root, 'quota.json'));
  assert.deepEqual(parse({ type: 'prompt_suggestion', suggestion: '  Ask about tests?  ' }), [
    { type: 'suggestion', payload: { text: 'Ask about tests?' } },
  ]);
  assert.deepEqual(parse({ type: 'prompt_suggestion', suggestion: '   ' }), []);
  assert.deepEqual(parse({ type: 'prompt_suggestion', suggestion: 42 }), []);
  assert.deepEqual(parse({ type: 'prompt_suggestion', suggestion: { text: 'bad' } }), []);
  const long = 'a'.repeat(600);
  const parsed = parse({ type: 'prompt_suggestion', suggestion: `  ${long}  ` });
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]!.type, 'suggestion');
  assert.equal((parsed[0] as any).payload.text.length, 500);
});

test('Claude chat runs pass --prompt-suggestions, keep suggestions out of messages/prompts, and tolerate bad/missing values', async (t) => {
  const app = await startClaude(t);
  const chat = await app.createChat();

  // 1. Valid suggestion
  assert.equal((await app.send(chat.id, 'Hello [suggest]', { agent: 'claude' })).status, 202);
  let state = await app.finished(chat.id);
  const firstRun = state.runs.at(-1);
  assert.equal(firstRun.status, 'succeeded');
  const suggestionEvent = state.events.find((e: any) => e.runId === firstRun.id && e.type === 'suggestion');
  assert.deepEqual(suggestionEvent?.payload, { text: 'What should we test next?' });
  assert.ok(!state.messages.some((m: any) => m.text.includes('What should we test next?')));
  assert.ok(app.calls()[0]!.args.includes('--prompt-suggestions'));

  // 2. Next prompt (to Claude and Codex) does not include the suggestion text
  assert.equal((await app.send(chat.id, 'Next [no-suggest]', { agent: 'claude' })).status, 202);
  state = await app.finished(chat.id);
  const secondRun = state.runs.at(-1);
  assert.equal(secondRun.status, 'succeeded');
  assert.equal(state.events.find((e: any) => e.runId === secondRun.id && e.type === 'suggestion'), undefined);
  assert.ok(!app.calls()[1]!.prompt.includes('What should we test next?'));

  // 3. Invalid suggestion payload does not fail the run
  assert.equal((await app.send(chat.id, 'Bad [bad-suggest]', { agent: 'claude' })).status, 202);
  state = await app.finished(chat.id);
  const thirdRun = state.runs.at(-1);
  assert.equal(thirdRun.status, 'succeeded');
  assert.equal(state.events.find((e: any) => e.runId === thirdRun.id && e.type === 'suggestion'), undefined);

  // 4. HTML in suggestion is stored verbatim (rendered as textContent in pane.js)
  assert.equal((await app.send(chat.id, 'Html [html-suggest]', { agent: 'claude' })).status, 202);
  state = await app.finished(chat.id);
  const fourthRun = state.runs.at(-1);
  assert.equal(fourthRun.status, 'succeeded');
  const htmlEvent = state.events.find((e: any) => e.runId === fourthRun.id && e.type === 'suggestion');
  assert.deepEqual(htmlEvent?.payload, { text: '<b>Check</b> <script>alert(1)</script>' });

  // 5. Codex run never gets a suggestion
  assert.equal((await app.send(chat.id, 'Codex turn', { agent: 'codex' })).status, 202);
  state = await app.finished(chat.id);
  const codexRun = state.runs.at(-1);
  assert.equal(codexRun.status, 'succeeded');
  assert.equal(state.events.find((e: any) => e.runId === codexRun.id && e.type === 'suggestion'), undefined);
  assert.ok(!state.messages.at(-1).text.includes('What should we test next?'));

  // 6. Review run (readOnly) never passes --prompt-suggestions
  const callsBeforeReview = app.calls().length;
  const reviewRes = await app.request('POST', `chats/${chat.id}/review`, { agent: 'claude' });
  assert.equal(reviewRes.status, 202);
  await app.finished(chat.id);
  const reviewCall = app.calls()[callsBeforeReview]!;
  assert.ok(!reviewCall.args.includes('--prompt-suggestions'));
});
