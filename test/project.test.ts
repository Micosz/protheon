import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { start } from './helper.ts';

test('chats in a project share its folder and its instructions', async (t) => {
  const app = await start(t);
  const { status, body: { project } } = await app.request('POST', 'projects', { name: ' Thesis ', instructions: 'Answer in Thai.' });
  assert.deepEqual([status, project.name], [201, 'Thesis']);
  const chat = await app.createChat({ projectId: project.id });
  assert.equal(chat.workspace, project.workspace);
  assert.equal((await app.request('GET', 'chats')).body.chats[0].projectId, project.id);

  const inspect = async (id: string) => {
    await app.send(id, '[inspect]');
    return JSON.parse((await app.finished(id)).messages.at(-1).text).prompt as string;
  };
  assert.equal(await inspect(chat.id), 'Instructions from the user for every chat in this project:\nAnswer in Thai.\n\nCurrent user message:\n[inspect]');
  await app.request('PATCH', `projects/${project.id}`, { instructions: 'Answer in English.' });
  const later = await inspect(chat.id); // The same session.
  assert.ok(later.includes('Answer in English.') && !later.includes('Thai'));

  const other = await app.createChat();
  assert.equal(await inspect(other.id), '[inspect]');
  const moved = await app.request('PATCH', `chats/${other.id}`, { projectId: project.id });
  assert.deepEqual([moved.body.chat.projectId, moved.body.chat.workspace], [project.id, other.workspace]);
  assert.ok((await inspect(other.id)).startsWith('Instructions from the user'));
  assert.equal((await app.request('PATCH', `chats/${other.id}`, { projectId: null })).body.chat.projectId, null);

  assert.equal((await app.request('DELETE', `projects/${project.id}`)).status, 200);
  const kept = (await app.request('GET', `chats/${chat.id}`)).body;
  assert.deepEqual([kept.chat.projectId, kept.chat.workspaceMissing, kept.messages.length], [null, false, 4]);
  assert.equal(await inspect(chat.id), '[inspect]');
});

test('a project is checked like a chat', async (t) => {
  const app = await start(t);
  const bad = async (method: string, path: string, body: object) => (await app.request(method, path, body)).body.error?.code;
  assert.equal(await bad('POST', 'projects', { name: ' ' }), 'invalid_input');
  assert.equal(await bad('POST', 'projects', { name: 'a', instructions: 'x'.repeat(16_001) }), 'invalid_input');
  assert.equal(await bad('POST', 'projects', { name: 'a', workspace: app.options.dataDir }), 'invalid_workspace');
  assert.equal(await bad('POST', 'chats', { projectId: 'none' }), 'not_found');
  assert.equal(await bad('PATCH', `chats/${(await app.createChat()).id}`, { projectId: 5 }), 'not_found');
  assert.equal((await app.request('GET', 'projects')).body.projects.length, 0);

  const folder = join(app.root, 'home', 'work');
  mkdirSync(folder);
  const { project } = (await app.request('POST', 'projects', { name: 'a', workspace: folder })).body;
  assert.equal(project.workspace, folder);
  assert.equal(await bad('PUT', 'settings', { backupFolder: folder, dailyBackup: true }), 'invalid_input');
  writeFileSync(join(folder, 'a.txt'), '');
  assert.equal(await bad('PATCH', `projects/${project.id}`, { workspace: join(folder, 'a.txt') }), 'invalid_workspace');
  rmSync(folder, { recursive: true });
  assert.equal(await bad('POST', 'chats', { projectId: project.id }), 'workspace_missing');
  assert.equal((await app.request('PATCH', `projects/${project.id}`, { name: 'b', workspace: folder })).body.project.name, 'b');
  assert.equal((await app.request('PATCH', `projects/${project.id}`, { workspace: '' })).status, 200);
  await app.createChat({ projectId: project.id });
});

test('a backup carries projects', async (t) => {
  const app = await start(t);
  const backupFolder = join(app.root, 'backups');
  mkdirSync(backupFolder);
  await app.request('PUT', 'settings', { backupFolder, dailyBackup: true });
  const { project } = (await app.request('POST', 'projects', { name: 'kept', instructions: 'i' })).body;
  const chat = await app.createChat({ projectId: project.id });
  const { backupId } = (await app.request('POST', 'backups')).body;
  await app.request('DELETE', `projects/${project.id}`);
  await app.request('POST', 'projects', { name: 'later' });
  assert.equal((await app.request('POST', 'backups/restore', { backupId })).status, 200);
  assert.deepEqual((await app.request('GET', 'projects')).body.projects, [project]);
  assert.equal((await app.request('GET', `chats/${chat.id}`)).body.chat.projectId, project.id);
});
