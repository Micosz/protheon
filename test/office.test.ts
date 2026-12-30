import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { claudeSettings } from '../src/claude.ts';
import { permissionArgs } from '../src/codex.ts';
import { geminiSettings } from '../src/gemini.ts';
import { findOfficeTools, officeFolderName, officePrompt } from '../src/office.ts';
import { fakeCodex } from './fake-agent.ts';
import { start } from './helper.ts';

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
  assert.deepEqual(beforeSettings.officeTools, { installed: false, command: 'npm run install-office' });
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
  assert.deepEqual(afterSettings.officeTools, { installed: true, command: 'npm run install-office' });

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
});
