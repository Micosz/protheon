import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { claudeSettings, createClaude } from '../src/claude.ts';
import { createCodex, permissionArgs } from '../src/codex.ts';
import { createGemini, geminiSettings } from '../src/gemini.ts';
import { installOfficeTools } from '../src/install-office.ts';
import { findOfficeTools, officeFolderName, officePrompt } from '../src/office.ts';
import { startServer } from '../src/server.ts';
import { fakeCodex } from './fake-agent.ts';
import { client, start, tempFolder, testOptions } from './helper.ts';

test('root package.json stays free of runtime dependencies and office/ pins exact libraries', () => {
  const rootPkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(rootPkg.dependencies, undefined, 'root package.json must have no runtime dependencies');
  assert.equal(rootPkg.scripts['install-office'], 'node src/install-office.ts');

  const officePkg = JSON.parse(readFileSync(new URL('../office/package.json', import.meta.url), 'utf8'));
  assert.deepEqual(officePkg.dependencies, { docx: '9.22.0', exceljs: '4.4.0', pptxgenjs: '4.0.1' });
  assert.match(officeFolderName(), /^samut-office-[0-9a-f]{12}$/);
});

test('Office tools are read-only for chats across all three adapters, excluded from reviews, and unchanged when uninstalled', async (t) => {
  const seenAccess: { readOnly: boolean; office: unknown }[] = [];
  const spy = {
    ...fakeCodex,
    command: (opts: Parameters<typeof fakeCodex.command>[0]) => {
      seenAccess.push({ readOnly: opts.readOnly, office: opts.office });
      return fakeCodex.command(opts);
    },
  };
  const app = await start(t, { agents: { claude: spy, codex: spy, gemini: spy } });
  const chat = await app.createChat();

  // 1. Not installed: settings reports false, prompt has no office hint, RunAccess.office is null.
  const beforeSettings = (await app.request('GET', 'settings')).body;
  assert.deepEqual(beforeSettings.officeTools, { installed: false, command: 'npm run install-office', unavailableAgents: [] });
  await app.send(chat.id, '[inspect] before', { agent: 'codex' });
  const beforePrompt = JSON.parse((await app.finished(chat.id)).messages.at(-1).text).prompt as string;
  assert.equal(seenAccess.at(-1)?.office, null);
  assert.equal(officePrompt(null), '');
  assert.ok(!beforePrompt.includes('docx'));

  // 2. Simulate installed `<dataDir>/samut-office-<hash>/node_modules`.
  const installedDir = join(app.options.dataDir, officeFolderName());
  mkdirSync(join(installedDir, 'node_modules'), { recursive: true });
  const tools = findOfficeTools(app.options.dataDir);
  assert.ok(tools);
  assert.equal(basename(tools.dir), officeFolderName());

  const afterSettings = (await app.request('GET', 'settings')).body;
  assert.deepEqual(afterSettings.officeTools, { installed: true, command: 'npm run install-office', unavailableAgents: [] });

  // Chat run receives tools and prompt instructions; review run receives neither.
  await app.send(chat.id, '[inspect] after', { agent: 'claude' });
  const afterPrompt = JSON.parse((await app.finished(chat.id)).messages.at(-1).text).prompt as string;
  assert.deepEqual(seenAccess.at(-1), { readOnly: false, office: tools });
  assert.ok(afterPrompt.includes(tools.dir));
  assert.ok(afterPrompt.includes('exceljs'));

  await app.request('POST', `chats/${chat.id}/review`, { agent: 'codex' });
  await app.finished(chat.id);
  assert.deepEqual(seenAccess.at(-1), { readOnly: true, office: null });

  // 3. Adapter sandbox rules: Claude, Codex, Gemini.
  const baseAccess = { workspace: chat.workspace, runDir: join(app.root, 'run'), network: false, attachments: [], readOnly: false };

  // Uninstalled === byte-for-byte identical.
  assert.deepEqual(claudeSettings({ ...baseAccess, office: null }, '/private/tmp/samut-1'), claudeSettings(baseAccess, '/private/tmp/samut-1'));
  assert.deepEqual(permissionArgs({ ...baseAccess, office: null }), permissionArgs(baseAccess));
  assert.deepEqual(geminiSettings({ ...baseAccess, office: null }), geminiSettings(baseAccess));

  // Claude: office.dir in readable (additionalDirectories, allowRead, denyWrite, Edit deny with unique hash name);
  // office.nodePath ONLY in sandbox.filesystem.allowRead (never in readable/Edit deny, so user `bin/` is never locked).
  const claude = claudeSettings({ ...baseAccess, office: tools }, '/private/tmp/samut-1');
  assert.ok(claude.permissions.additionalDirectories.includes(tools.dir));
  assert.ok(!claude.permissions.additionalDirectories.includes(tools.nodePath));
  assert.ok(claude.permissions.deny.includes(`Edit(//**/${basename(tools.dir)}/**)`));
  assert.ok(!claude.permissions.deny.some((rule) => rule.includes('/bin/') || rule.includes('/office/')));
  assert.ok(claude.sandbox.filesystem.allowRead.includes(tools.dir));
  assert.ok(claude.sandbox.filesystem.allowRead.includes(tools.nodePath));
  assert.ok(claude.sandbox.filesystem.denyWrite.includes(tools.dir));
  assert.deepEqual(claudeSettings({ ...baseAccess, readOnly: true, office: tools }, '/private/tmp/samut-1'), claudeSettings({ ...baseAccess, readOnly: true }, '/private/tmp/samut-1'));

  // Codex: both dir and nodePath read-only in filesystem profile.
  const codex = permissionArgs({ ...baseAccess, office: tools }).join(' ');
  assert.ok(codex.includes(`${JSON.stringify(tools.dir)}="read"`));
  assert.ok(codex.includes(`${JSON.stringify(tools.nodePath)}="read"`));

  // Gemini: read_file for dir and nodePath, write_file denied for dir.
  const gemini = geminiSettings({ ...baseAccess, office: tools });
  assert.ok(gemini.permissions.allow.includes(`read_file(${tools.dir})`));
  assert.ok(gemini.permissions.allow.includes(`read_file(${tools.nodePath})`));
  assert.ok(gemini.permissions.deny.includes(`write_file(${tools.dir})`));

  // 4. User's own folders named `office` and `bin` inside workspace remain writable.
  const userOffice = join(chat.workspace, 'office');
  const userBin = join(chat.workspace, 'bin');
  mkdirSync(userOffice, { recursive: true });
  mkdirSync(userBin, { recursive: true });
  writeFileSync(join(userOffice, 'notes.txt'), 'before');
  writeFileSync(join(userBin, 'tool.sh'), 'before');
  assert.ok(!claude.sandbox.filesystem.denyWrite.some((p: string) => p === userOffice || p === userBin));
  assert.ok(!gemini.permissions.deny.some((rule: string) => rule.includes(userOffice) || rule.includes(userBin)));
  writeFileSync(join(userOffice, 'notes.txt'), 'after');
  writeFileSync(join(userBin, 'tool.sh'), 'after');
  assert.equal(readFileSync(join(userOffice, 'notes.txt'), 'utf8'), 'after');
  assert.equal(readFileSync(join(userBin, 'tool.sh'), 'utf8'), 'after');
});

test('installOfficeTools uses a temporary folder and keeps an existing install on failure', (t) => {
  const root = tempFolder(t);
  const dataDir = join(root, 'data');

  // Interrupted initial install must not look installed and must clean up its temporary folder.
  assert.throws(() => installOfficeTools(dataDir, (cwd) => {
    mkdirSync(join(cwd, 'node_modules'), { recursive: true });
    throw new Error('interrupted');
  }), /interrupted/);
  assert.equal(findOfficeTools(dataDir), null);
  assert.deepEqual(readdirSync(dataDir), []);

  // Successful install populates target atomically.
  const target = installOfficeTools(dataDir, (cwd) => {
    mkdirSync(join(cwd, 'node_modules'), { recursive: true });
    writeFileSync(join(cwd, 'node_modules', 'marker.txt'), 'v1');
  });
  assert.ok(findOfficeTools(dataDir));
  assert.equal(readFileSync(join(target, 'node_modules', 'marker.txt'), 'utf8'), 'v1');

  // Failed second install must not remove or corrupt the working install.
  assert.throws(() => installOfficeTools(dataDir, (cwd) => {
    mkdirSync(join(cwd, 'node_modules'), { recursive: true });
    writeFileSync(join(cwd, 'node_modules', 'marker.txt'), 'v2-broken');
    throw new Error('reinstall failed');
  }), /reinstall failed/);
  assert.ok(findOfficeTools(dataDir));
  assert.equal(readFileSync(join(target, 'node_modules', 'marker.txt'), 'utf8'), 'v1');
  assert.deepEqual(readdirSync(dataDir), [officeFolderName()]);
});

test('Office tools remain available after interruption during the directory swap', t => {
  const root = tempFolder(t);
  const dataDir = join(root, 'data');
  const install = (marker: string) => installOfficeTools(dataDir, cwd => {
    mkdirSync(join(cwd, 'node_modules'));
    writeFileSync(join(cwd, 'node_modules', 'marker.txt'), marker);
  });
  const target = install('old');
  renameSync(target, target + '.previous');
  assert.equal(readFileSync(join(findOfficeTools(dataDir)!.dir, 'node_modules', 'marker.txt'), 'utf8'), 'old');
  install('new');
  assert.equal(readFileSync(join(findOfficeTools(dataDir)!.dir, 'node_modules', 'marker.txt'), 'utf8'), 'new');
  assert.deepEqual(readdirSync(dataDir), [officeFolderName()]);
});

async function startWithFakeClis(t: TestContext) {
  const root = tempFolder(t);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  for (const [cmd, script] of [['claude', 'fake-claude-cli.mjs'], ['codex', 'fake-codex-cli.mjs'], ['agy', 'fake-agy-cli.mjs']] as const) {
    copyFileSync(fileURLToPath(new URL(script, import.meta.url)), join(bin, script));
    writeFileSync(join(bin, cmd), `#!/bin/sh\nexec '${process.execPath}' '${bin}/${script}' "$@"\n`);
    chmodSync(join(bin, cmd), 0o755);
  }
  const mode = (value: string) => writeFileSync(join(bin, 'mode'), value);
  mode('good');
  const prevPath = process.env.PATH;
  process.env.PATH = bin + delimiter + prevPath;
  t.after(() => { process.env.PATH = prevPath; });

  const dataDir = join(root, 'data');
  mkdirSync(join(dataDir, officeFolderName(), 'node_modules'), { recursive: true });
  const options = {
    ...testOptions(root),
    dataDir,
    agents: { claude: createClaude(dataDir), codex: createCodex(dataDir), gemini: createGemini(dataDir) },
  };
  const server = await startServer(options);
  t.after(() => server.stop());
  const app = await client(server.port, server.loginUrl());
  return { ...app, root, bin, dataDir, mode };
}

test('office sandbox leaks fail sandbox_failed and missing Node.js disables tools per agent', async (t) => {
  const app = await startWithFakeClis(t);
  const chat = await app.createChat();

  for (const agent of ['claude', 'codex', 'gemini'] as const) {
    for (const badMode of ['office-write', 'office-sibling']) {
      app.mode(badMode);
      const sent = await app.send(chat.id, 'hello', { agent });
      assert.deepEqual([sent.status, sent.body.error?.code], [503, 'sandbox_failed'], `${agent}:${badMode}`);
    }
  }

  // If Node.js cannot start inside an agent's sandbox, the agent stays available,
  // Settings reports it in unavailableAgents, and runs do not receive Office tools.
  app.mode('office-no-node');
  const status = (await app.request('POST', 'status')).body;
  for (const entry of status.agents) {
    assert.equal(entry.problem, null, `${entry.name} should stay available without Node.js`);
  }
  const settings = (await app.request('GET', 'settings')).body;
  assert.equal(settings.officeTools.installed, true);
  assert.deepEqual(settings.officeTools.unavailableAgents.sort(), ['claude', 'codex', 'gemini']);
  // Agent still runs normally, without Office tools attached.
  const sent = await app.send(chat.id, 'hello without node', { agent: 'claude' });
  assert.equal(sent.status, 202);
  const done = await app.finished(chat.id);
  assert.equal(done.runs.at(-1).status, 'succeeded');
  assert.ok(!existsSync(join(app.dataDir, 'office-sibling-leftover')));
});
