import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createClaude } from '../src/claude.ts';
import { MAX_REQUEST_FILE, REQUEST_TTL_MS } from '../src/requests.ts';
import { startServer } from '../src/server.ts';
import { fakeCodex } from './fake-agent.ts';
import { client, tempFolder, testOptions } from './helper.ts';

async function startClaudeApp(t: TestContext, extra: { now?: () => number } = {}) {
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  t.after(async () => { await server?.stop(); });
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
  server = await startServer(options);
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

test('Step 2: allowing a file attaches a copy; swapping the file or replacing it with a symlink is refused; re-answering returns 409', async (t) => {
  const app = await startClaudeApp(t);
  const chat = await app.createChat();
  const docs = join(app.root, 'docs');
  mkdirSync(docs, { recursive: true });
  const report = join(docs, 'report.txt');
  writeFileSync(report, 'original report content');

  // 1. Allow one file -> 202 with new runId, copy attached, second answer returns 409.
  app.denials({ denials: [{ tool_name: 'Read', tool_input: { file_path: report } }] });
  await app.send(chat.id, 'read report', { agent: 'claude' });
  const first = await app.finished(chat.id);
  const req1 = first.requests[0];
  assert.equal(req1.status, 'pending');

  app.denials(null);
  const allowed = await app.request('POST', `runs/${req1.runId}/requests`, { allow: [req1.id] });
  assert.equal(allowed.status, 202);
  assert.ok(allowed.body.runId);
  const afterAllow = await app.finished(chat.id);
  assert.equal(afterAllow.requests[0].status, 'allowed');
  assert.ok(afterAllow.attachments.some((a: any) => a.name === 'report.txt'));
  assert.match(afterAllow.messages.at(-1).text, /The user allowed you to read report\.txt\. A copy is attached\. Continue\./);

  const secondAnswer = await app.request('POST', `runs/${req1.runId}/requests`, { allow: [] });
  assert.equal(secondAnswer.status, 409);

  // 2. Swapping the file's contents between the card and Allow is refused (409, marked expired).
  const swapped = join(docs, 'swapped.txt');
  writeFileSync(swapped, 'before');
  app.denials({ denials: [{ tool_name: 'Read', tool_input: { file_path: swapped } }] });
  await app.send(chat.id, 'read swapped', { agent: 'claude' });
  const r2 = (await app.finished(chat.id)).requests.at(-1);
  writeFileSync(swapped, 'after-modified-bytes');
  const res2 = await app.request('POST', `runs/${r2.runId}/requests`, { allow: [r2.id] });
  assert.equal(res2.status, 409);
  assert.equal((await app.request('GET', `chats/${chat.id}`)).body.requests.at(-1).status, 'expired');

  // 3. Replacing the file with a symlink between the card and Allow is refused (409, marked expired).
  const target = join(docs, 'target.txt');
  const decoy = join(docs, 'decoy.txt');
  writeFileSync(target, 'same-len');
  writeFileSync(decoy, 'diff-len');
  app.denials({ denials: [{ tool_name: 'Read', tool_input: { file_path: target } }] });
  await app.send(chat.id, 'read target', { agent: 'claude' });
  const r3 = (await app.finished(chat.id)).requests.at(-1);
  rmSync(target);
  symlinkSync(decoy, target);
  const res3 = await app.request('POST', `runs/${r3.runId}/requests`, { allow: [r3.id] });
  assert.equal(res3.status, 409);
  assert.equal((await app.request('GET', `chats/${chat.id}`)).body.requests.at(-1).status, 'expired');

  // 4. Denying an item marks it denied (200) and it is never asked again in that chat.
  const once = join(docs, 'once.txt');
  writeFileSync(once, 'once');
  app.denials({ denials: [{ tool_name: 'Read', tool_input: { file_path: once } }] });
  await app.send(chat.id, 'read once', { agent: 'claude' });
  const r4 = (await app.finished(chat.id)).requests.at(-1);
  const denied = await app.request('POST', `runs/${r4.runId}/requests`, { allow: [] });
  assert.equal(denied.status, 200);
  await app.send(chat.id, 'ask once again', { agent: 'claude' });
  const afterDeny = await app.finished(chat.id);
  assert.equal(afterDeny.requests.filter((r: any) => r.target === once).length, 1);
});

test('Step 3: allowing a site applies to one run only, next run returns to allowedDomains [], and allowed-host leak fails sandbox_failed', async (t) => {
  const app = await startClaudeApp(t);
  const chat = await app.createChat();

  app.denials({ commandOutput: 'deny network-outbound registry.npmjs.org:443 (host is not on the allow list)' });
  await app.send(chat.id, 'install pkg', { agent: 'claude' });
  const first = await app.finished(chat.id);
  const req = first.requests[0];
  assert.equal(req.kind, 'site');
  assert.equal(req.target, 'registry.npmjs.org');

  app.denials(null);
  const allowRes = await app.request('POST', `runs/${req.runId}/requests`, { allow: [req.id] });
  assert.equal(allowRes.status, 202);
  await app.finished(chat.id);

  // Next normal run must go back to allowedDomains: [].
  await app.send(chat.id, 'follow up', { agent: 'claude' });
  await app.finished(chat.id);

  const settingsOf = (call: any) => JSON.parse(call.args[call.args.indexOf('--settings') + 1]);
  const toolsOf = (call: any) => call.args[call.args.indexOf('--tools') + 1].split(',');
  const [c1, c2, c3] = app.calls();
  assert.deepEqual(settingsOf(c1).sandbox.network.allowedDomains, []);
  assert.deepEqual(settingsOf(c2).sandbox.network.allowedDomains, ['registry.npmjs.org']);
  assert.ok(!toolsOf(c2).includes('WebFetch'), 'site allow must not turn on WebFetch');
  assert.deepEqual(settingsOf(c3).sandbox.network.allowedDomains, []);

  // Sandbox check must fail if allowing a host leaks to 127.0.0.1, or if the check command never ran.
  for (const badMode of ['allowed-host-leak', 'allowed-host-skip']) {
    app.mode(badMode);
    const blocked = await app.send(chat.id, 'should fail', { agent: 'claude' });
    assert.deepEqual([blocked.status, blocked.body.error?.code], [503, 'sandbox_failed'], badMode);
  }
});

test('Step 4: answered cards remain readable in chat history and Enter is blocked on the card UI', async (t) => {
  const app = await startClaudeApp(t);
  const chat = await app.createChat();
  app.denials({ commandOutput: 'deny network-outbound docs.python.org:443 (host is not on the allow list)' });
  await app.send(chat.id, 'fetch docs', { agent: 'claude' });
  const run = (await app.finished(chat.id)).requests[0];

  app.denials(null);
  const allowRes = await app.request('POST', `runs/${run.runId}/requests`, { allow: [run.id] });
  assert.equal(allowRes.status, 202);
  await app.finished(chat.id);

  // Used card cannot be answered again.
  assert.equal((await app.request('POST', `runs/${run.runId}/requests`, { allow: [run.id] })).status, 409);

  // Old answers remain readable on reload.
  const reloaded = (await app.request('GET', `chats/${chat.id}`)).body;
  assert.equal(reloaded.requests.length, 1);
  assert.equal(reloaded.requests[0].status, 'allowed');
  assert.ok(typeof reloaded.requests[0].answeredAt === 'number');

  // Card UI prevents Enter submission, preserves pending picks in memory, and disables Allow selected when none are checked.
  const paneJs = readFileSync(new URL('../public/pane.js', import.meta.url), 'utf8');
  assert.match(paneJs, /function permissionCard\(/);
  assert.match(paneJs, /event\.key === 'Enter'\) event\.preventDefault\(\)/);
  assert.match(paneJs, /pendingPermissionPicks/);
  assert.match(paneJs, /textContent: 'Allow selected', disabled: readOnly \|\| selected\.size === 0/);
});
