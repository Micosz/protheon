import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createClaude } from '../src/claude.ts';
import { startServer } from '../src/server.ts';
import { fakeCodex } from './fake-agent.ts';
import { client, tempFolder, testOptions } from './helper.ts';

test('GET /api/chats reports waitingApproval when a chat has a pending permission request', async (t) => {
  const root = tempFolder(t);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  copyFileSync(fileURLToPath(new URL('fake-claude-cli.mjs', import.meta.url)), join(bin, 'fake-claude-cli.mjs'));
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\nexec '${process.execPath}' '${bin}/fake-claude-cli.mjs' "$@"\n`);
  chmodSync(join(bin, 'claude'), 0o755);
  writeFileSync(join(bin, 'mode'), 'good');
  const docs = join(root, 'docs');
  mkdirSync(docs, { recursive: true });
  const allowedFile = join(docs, 'report.pdf');
  writeFileSync(allowedFile, '%PDF-1.4\nhello');
  writeFileSync(join(bin, 'denials.json'), JSON.stringify({
    denials: [{ tool_name: 'Read', tool_input: { file_path: allowedFile } }],
  }));
  const prevPath = process.env.PATH;
  process.env.PATH = bin + delimiter + prevPath;
  t.after(() => { process.env.PATH = prevPath; });

  const dataDir = join(root, 'data');
  const server = await startServer({ ...testOptions(root), dataDir, agents: { claude: createClaude(dataDir), codex: fakeCodex } });
  t.after(() => server.stop());
  const app = await client(server.port, server.loginUrl());

  const chat = await app.createChat();
  assert.equal((await app.request('GET', 'chats')).body.chats.find((c: any) => c.id === chat.id).waitingApproval, false);

  assert.equal((await app.send(chat.id, 'read report', { agent: 'claude' })).status, 202);
  const state = await app.finished(chat.id);
  const runId = state.runs.at(-1).id;
  assert.equal(state.requests.length, 1);

  assert.equal((await app.request('GET', 'chats')).body.chats.find((c: any) => c.id === chat.id).waitingApproval, true);

  assert.equal((await app.request('POST', `runs/${runId}/requests`, { allow: [], deny: [state.requests[0].id] })).status, 200);
  assert.equal((await app.request('GET', 'chats')).body.chats.find((c: any) => c.id === chat.id).waitingApproval, false);
});
