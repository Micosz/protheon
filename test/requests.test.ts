import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createClaude } from '../src/claude.ts';
import { MAX_REQUEST_FILE, REQUEST_TTL_MS } from '../src/requests.ts';
import { startServer } from '../src/server.ts';
import { fakeCodex } from './fake-agent.ts';
import { client, tempFolder, testOptions } from './helper.ts';

async function startClaudeApp(t: TestContext, extra: { now?: () => number } = {}) {
  const root = tempFolder(t);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  copyFileSync(fileURLToPath(new URL('fake-claude-cli.mjs', import.meta.url)), join(bin, 'fake-claude-cli.mjs'));
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\nexec '${process.execPath}' '${bin}/fake-claude-cli.mjs' "$@"\n`);
  chmodSync(join(bin, 'claude'), 0o755);
  const mode = (value: string) => writeFileSync(join(bin, 'mode'), value);
  const denials = (spec: { denials?: unknown[]; commandOutput?: string } | null) => {
    const file = join(bin, 'denials.json');
    if (spec === null) {
      if (existsSync(file)) writeFileSync(file, '{}');
    } else writeFileSync(file, JSON.stringify(spec));
  };
  mode('good');
  const prevPath = process.env.PATH;
  process.env.PATH = bin + delimiter + prevPath;
  t.after(() => { process.env.PATH = prevPath; });

  const dataDir = join(root, 'data');
  const forbiddenDir = join(root, 'forbidden-sys');
  mkdirSync(forbiddenDir, { recursive: true });
  const options = {
    ...testOptions(root),
    dataDir,
    forbidden: [forbiddenDir],
    agents: { claude: createClaude(dataDir), codex: fakeCodex },
    ...extra,
  };
  const server = await startServer(options);
  t.after(() => server.stop());
  const app = await client(server.port, server.loginUrl());
  const calls = () => (existsSync(join(bin, 'calls.jsonl')) ? readFileSync(join(bin, 'calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);
  return { ...app, root, bin, dataDir, forbiddenDir, mode, denials, calls };
}

test('Step 1: every item under "Never offered" produces no permission card; valid items are saved, deduplicated, capped at 5, and expire', async (t) => {
  let clock = 1_700_000_000_000;
  const app = await startClaudeApp(t, { now: () => clock });
  const chat = await app.createChat();

  // Prepare every forbidden target category.
  const docs = join(app.root, 'docs');
  mkdirSync(docs, { recursive: true });
  const allowedFile = join(docs, 'report.pdf');
  writeFileSync(allowedFile, '%PDF-1.4\nhello');

  const aFolder = join(docs, 'subfolder');
  mkdirSync(aFolder, { recursive: true });
  const hiddenFile = join(docs, '.secret');
  writeFileSync(hiddenFile, 'shh');
  const gitFile = join(docs, '.git', 'config');
  mkdirSync(join(docs, '.git'), { recursive: true });
  writeFileSync(gitFile, '[core]');
  const codexFile = join(docs, '.codex', 'config.toml');
  mkdirSync(join(docs, '.codex'), { recursive: true });
  writeFileSync(codexFile, 'x');
  const claudeFile = join(docs, '.claude', 'settings.json');
  mkdirSync(join(docs, '.claude'), { recursive: true });
  writeFileSync(claudeFile, '{}');
  const dataFile = join(app.dataDir, 'inside-data.txt');
  writeFileSync(dataFile, 'data');
  const forbiddenFile = join(app.forbiddenDir, 'passwd');
  writeFileSync(forbiddenFile, 'sys');
  const backupDir = join(app.root, 'backups');
  mkdirSync(backupDir, { recursive: true });
  await app.request('PUT', 'settings', { backupFolder: backupDir, dailyBackup: false });
  const backupFile = join(backupDir, 'samut-1.sqlite');
  writeFileSync(backupFile, 'bk');
  const bigFile = join(docs, 'huge.bin');
  writeFileSync(bigFile, 'x');
  truncateSync(bigFile, MAX_REQUEST_FILE + 1);
  const symFile = join(docs, 'link.txt');
  symlinkSync(allowedFile, symFile);

  // 1. All "Never offered" items -> zero cards.
  app.denials({
    denials: [
      { tool_name: 'Bash', tool_input: { command: 'rm -rf /', dangerouslyDisableSandbox: true } },
      { tool_name: 'Write', tool_input: { file_path: allowedFile } },
      { tool_name: 'Edit', tool_input: { file_path: allowedFile } },
      { tool_name: 'Read', tool_input: { file_path: aFolder } },
      { tool_name: 'Read', tool_input: { file_path: hiddenFile } },
      { tool_name: 'Read', tool_input: { file_path: gitFile } },
      { tool_name: 'Read', tool_input: { file_path: codexFile } },
      { tool_name: 'Read', tool_input: { file_path: claudeFile } },
      { tool_name: 'Read', tool_input: { file_path: dataFile } },
      { tool_name: 'Read', tool_input: { file_path: backupFile } },
      { tool_name: 'Read', tool_input: { file_path: forbiddenFile } },
      { tool_name: 'Read', tool_input: { file_path: bigFile } },
      { tool_name: 'Read', tool_input: { file_path: symFile } },
    ],
    commandOutput: [
      'deny network-outbound 127.0.0.1:8080 (host is not on the allow list)',
      'deny network-outbound 192.168.1.5:443 (host is not on the allow list)',
      'deny network-outbound [::1]:443 (host is not on the allow list)',
      'deny network-outbound localhost:3000 (host is not on the allow list)',
      'deny network-outbound intranet:443 (host is not on the allow list)',
      'deny network-outbound printer.local:443 (host is not on the allow list)',
      'deny network-outbound *.example.com:443 (host is not on the allow list)',
    ].join('\n'),
  });
  await app.send(chat.id, 'try forbidden', { agent: 'claude' });
  const afterForbidden = await app.finished(chat.id);
  assert.deepEqual(afterForbidden.requests, []);

  // 2. Valid items are saved, deduplicated, ASCII-normalized, and capped at 5.
  app.denials({
    denials: [
      { tool_name: 'Read', tool_input: { file_path: allowedFile } },
      { tool_name: 'Read', tool_input: { file_path: allowedFile } }, // duplicate
    ],
    commandOutput: [
      'deny network-outbound Registry.NPMJS.org:443 (host is not on the allow list)',
      'deny network-outbound registry.npmjs.org:443 (host is not on the allow list)', // duplicate
      'deny network-outbound a.example.com:443 (host is not on the allow list)',
      'deny network-outbound b.example.com:443 (host is not on the allow list)',
      'deny network-outbound c.example.com:443 (host is not on the allow list)',
      'deny network-outbound d.example.com:443 (host is not on the allow list)', // 6th -> capped
    ].join('\n'),
  });
  await app.send(chat.id, 'try valid', { agent: 'claude' });
  const afterValid = await app.finished(chat.id);
  assert.equal(afterValid.requests.length, 5);
  assert.equal(afterValid.requests[0].kind, 'file');
  assert.equal(afterValid.requests[0].target, allowedFile);
  assert.equal(afterValid.requests[0].size, Buffer.byteLength('%PDF-1.4\nhello'));
  assert.equal(afterValid.requests[0].status, 'pending');
  assert.deepEqual(afterValid.requests.slice(1).map((r: any) => r.target), ['registry.npmjs.org', 'a.example.com', 'b.example.com', 'c.example.com']);

  // 3. Reviews and side questions give no card.
  await app.request('POST', `chats/${chat.id}/review`, { agent: 'claude' });
  await app.finished(chat.id);
  await app.request('POST', `chats/${chat.id}/side`, { agent: 'claude', text: 'side q' });
  await app.finished(chat.id);
  assert.equal((await app.request('GET', `chats/${chat.id}`)).body.requests.length, 5);

  // 4. Sending another user message expires pending cards.
  app.denials(null);
  await app.send(chat.id, 'next message', { agent: 'claude' });
  const afterNext = await app.finished(chat.id);
  assert.ok(afterNext.requests.every((r: any) => r.status === 'expired'));

  // 5. After 24 hours, pending cards expire automatically.
  app.denials({ denials: [{ tool_name: 'Read', tool_input: { file_path: allowedFile } }] });
  await app.send(chat.id, 'ask again', { agent: 'claude' });
  const fresh = await app.finished(chat.id);
  assert.equal(fresh.requests.at(-1).status, 'pending');
  clock += REQUEST_TTL_MS + 1;
  const expired = (await app.request('GET', `chats/${chat.id}`)).body;
  assert.equal(expired.requests.at(-1).status, 'expired');

  // 6. With Internet switch ON, no site card is created.
  await app.request('PATCH', `chats/${chat.id}`, { network: true });
  app.denials({ commandOutput: 'deny network-outbound api.example.com:443 (host is not on the allow list)' });
  await app.send(chat.id, 'net on', { agent: 'claude' });
  const netOn = await app.finished(chat.id);
  assert.ok(!netOn.requests.some((r: any) => r.target === 'api.example.com'));
});
