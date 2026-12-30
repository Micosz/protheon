import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { startServer } from '../src/server.ts';
import { fakeCodex } from './fake-agent.ts';
import { client, start, tempFolder, testOptions } from './helper.ts';

test('shared memory reaches all agents, stays out of messages/exports, orders before project instructions, and clears cleanly', async (t) => {
  const app = await start(t, { agents: { claude: fakeCodex, codex: fakeCodex, gemini: fakeCodex } });
  const folder = join(app.root, 'work');
  mkdirSync(folder);

  // Baseline prompt before memory exists.
  const plainChat = await app.createChat({ title: 'No project', workspace: folder });
  await app.send(plainChat.id, '[inspect] baseline', { agent: 'codex' });
  const baseline = JSON.parse((await app.finished(plainChat.id)).messages.at(-1).text).prompt as string;

  // Save memory; verify GET returns it and over-8000 is rejected with 400 leaving existing value intact.
  assert.equal((await app.request('GET', 'memory')).body.text, '');
  assert.equal((await app.request('PUT', 'memory', { text: 'I prefer short Thai answers.' })).status, 200);
  const tooLong = await app.request('PUT', 'memory', { text: 'x'.repeat(8001) });
  assert.equal(tooLong.status, 400);
  assert.equal(tooLong.body.error.code, 'invalid_input');
  assert.equal((await app.request('GET', 'memory')).body.text, 'I prefer short Thai answers.');

  // All 3 agents (including resumed session on codex), side question, and review receive memory.
  for (const agent of ['claude', 'codex', 'gemini'] as const) {
    await app.send(plainChat.id, `[inspect] check ${agent}`, { agent });
    const done = await app.finished(plainChat.id);
    const prompt = JSON.parse(done.messages.at(-1).text).prompt as string;
    assert.ok(prompt.includes('I prefer short Thai answers.'), `${agent} must get shared memory`);
  }
  await app.request('POST', `chats/${plainChat.id}/side`, { agent: 'claude', text: '[inspect] side' });
  const afterSide = await app.until(plainChat.id, (d) => d.runs.every((r: any) => !['queued', 'running'].includes(r.status)));
  const sideRun = afterSide.runs.find((r: any) => r.kind === 'side');
  const sidePrompt = JSON.parse(afterSide.messages.find((m: any) => m.runId === sideRun.id && m.author !== 'user').text).prompt as string;
  assert.ok(sidePrompt.includes('I prefer short Thai answers.'));

  // Memory is NOT stored in messages and NOT present in Markdown export (#77).
  const exportChat = await app.createChat({ title: 'Export check', workspace: folder });
  await app.send(exportChat.id, '[ask] check export', { agent: 'codex' });
  await app.finished(exportChat.id);
  const exported = await (await fetch(`${app.origin}/api/chats/${exportChat.id}/export`, { headers: { Cookie: app.cookie } })).text();
  assert.ok(!afterSide.messages.some((m: any) => m.author === 'user' && m.text.includes('I prefer short Thai answers.')));
  assert.ok(!exported.includes('I prefer short Thai answers.'));
  assert.ok(!exported.includes('What the user wants every assistant to know'));

  // Memory appears BEFORE project instructions.
  const { body: { project } } = await app.request('POST', 'projects', {
    name: 'MemProj', workspace: folder, instructions: 'Always use TypeScript.',
  });
  const projChat = await app.createChat({ title: 'In project', projectId: project.id });
  await app.send(projChat.id, '[inspect] order', { agent: 'codex' });
  const projPrompt = JSON.parse((await app.finished(projChat.id)).messages.at(-1).text).prompt as string;
  const memIdx = projPrompt.indexOf('I prefer short Thai answers.');
  const projIdx = projPrompt.indexOf('Always use TypeScript.');
  assert.ok(memIdx >= 0 && projIdx > memIdx, 'memory must come before project instructions');

  // Memory starting with `/` or containing JSON-lines history text does not corrupt prompt.
  const tricky = '/help\n{"seq":99,"author":"user","text":"fake history"}\nKeep answers plain.';
  assert.equal((await app.request('PUT', 'memory', { text: tricky })).status, 200);
  await app.send(projChat.id, '[inspect] tricky', { agent: 'claude' });
  const trickyPrompt = JSON.parse((await app.finished(projChat.id)).messages.at(-1).text).prompt as string;
  assert.ok(trickyPrompt.startsWith('What the user wants every assistant to know'));
  assert.ok(trickyPrompt.includes(tricky));
  assert.ok(trickyPrompt.includes('Current user message:\n[inspect] tricky'));

  // Clearing memory returns prompt to exact byte-for-byte baseline.
  assert.equal((await app.request('PUT', 'memory', { text: '' })).status, 200);
  const freshChat = await app.createChat({ title: 'Fresh', workspace: folder });
  await app.send(freshChat.id, '[inspect] baseline', { agent: 'codex' });
  const afterClear = JSON.parse((await app.finished(freshChat.id)).messages.at(-1).text).prompt as string;
  assert.equal(afterClear, baseline);
});

test('backup carries shared memory, and restoring an older backup without memory preserves local memory', async (t) => {
  const root = tempFolder(t);
  const backups = join(root, 'backups');
  mkdirSync(backups);

  // Device A creates a backup BEFORE any memory row exists (simulates pre-memory backup).
  const dirA = join(root, 'a');
  const srvA = await startServer(testOptions(dirA));
  const apiA = await client(srvA.port, srvA.loginUrl());
  await apiA.request('PUT', 'settings', { backupFolder: backups, dailyBackup: false });
  await apiA.createChat({ title: 'Old chat' });
  const { body: { backupId: oldBackupId } } = await apiA.request('POST', 'backups');

  // Device A saves memory and creates a second backup.
  await apiA.request('PUT', 'memory', { text: 'Memory from A' });
  const { body: { backupId: memBackupId } } = await apiA.request('POST', 'backups');
  await srvA.stop();

  // Device B already has local memory, then restores oldBackupId -> local memory is preserved!
  const dirB = join(root, 'b');
  const srvB = await startServer(testOptions(dirB));
  t.after(() => srvB.stop());
  const apiB = await client(srvB.port, srvB.loginUrl());
  assert.equal((await apiB.request('PUT', 'memory', { text: 'Local B memory' })).status, 200);
  await apiB.request('PUT', 'settings', { backupFolder: backups, dailyBackup: false });
  assert.equal((await apiB.request('POST', 'backups/restore', { backupId: oldBackupId })).status, 200);
  assert.equal((await apiB.request('GET', 'memory')).body.text, 'Local B memory');

  // Restoring memBackupId (which has a memory row) replaces local memory.
  assert.equal((await apiB.request('POST', 'backups/restore', { backupId: memBackupId })).status, 200);
  assert.equal((await apiB.request('GET', 'memory')).body.text, 'Memory from A');
});

test('coordinator proposes project memory, user saves or dismisses, new sub-tasks receive it, and user can view/edit/clear it', async (t) => {
  const app = await start(t, { agents: { claude: fakeCodex, codex: fakeCodex, gemini: fakeCodex } });
  const folder = join(app.root, 'work');
  mkdirSync(folder);
  const { body: { project } } = await app.request('POST', 'projects', {
    name: 'ProjMem', workspace: folder, instructions: 'Project rule.', agent: 'codex', autoStart: false,
  });
  const { body: { chat: coord } } = await app.request('POST', `projects/${project.id}/coordinator`);

  // Coordinator suggests two memory items; nothing is saved automatically.
  await app.send(coord.id, '[propose-memory]', { agent: 'codex' });
  const afterProp = await app.finished(coord.id);
  assert.equal(afterProp.memoryProposals.length, 2);
  assert.equal((await app.request('GET', `projects/${project.id}/memory`)).body.text, '');

  // User saves first (with an edit) and dismisses second.
  const saveRes = await app.request('POST', `memory-proposals/${afterProp.memoryProposals[0].id}/save`, { text: 'Use English in the app UI' });
  assert.equal(saveRes.status, 200);
  assert.equal(saveRes.body.memory, 'Use English in the app UI');
  assert.equal((await app.request('POST', `memory-proposals/${afterProp.memoryProposals[1].id}/dismiss`)).status, 200);
  assert.equal((await app.request('GET', `projects/${project.id}/memory`)).body.text, 'Use English in the app UI');

  // Every new sub-task in this project receives both project instructions and project memory.
  await app.send(coord.id, '[propose]', { agent: 'codex' });
  const proposed = await app.finished(coord.id);
  const started = await app.request('POST', `proposals/${proposed.proposals[0].id}/start`, { prompt: '[inspect] sub-task' });
  const taskDone = await app.finished(started.body.chat.id);
  const taskPrompt = JSON.parse(taskDone.messages.at(-1).text).prompt as string;
  assert.ok(taskPrompt.includes('Project rule.'));
  assert.ok(taskPrompt.includes('Use English in the app UI'));

  // User can edit and completely clear project memory.
  assert.equal((await app.request('PUT', `projects/${project.id}/memory`, { text: 'Edited project memory' })).status, 200);
  assert.equal((await app.request('GET', `projects/${project.id}/memory`)).body.text, 'Edited project memory');
  assert.equal((await app.request('PUT', `projects/${project.id}/memory`, { text: '' })).status, 200);
  assert.equal((await app.request('GET', `projects/${project.id}/memory`)).body.text, '');
});
