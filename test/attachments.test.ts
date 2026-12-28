import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { createAttachments } from '../src/attachments.ts';
import { openDb } from '../src/db.ts';
import { start, tempFolder } from './helper.ts';

test('attachments reach the agent, and belong to one message of one chat', async (t) => {
  const app = await start(t);
  const [chat, other] = [await app.createChat(), await app.createChat()];
  const upload = async (name: string, data = Buffer.from('data'), chatId = chat.id) =>
    (await app.request('POST', `chats/${chatId}/attachments`, data, { 'x-file-name': encodeURIComponent(name) }));
  const id = async (name: string) => (await upload(name)).body.attachment.id as string;

  const first = await id('ชีต บทที่ 1.pdf');
  const removed = await id('no.txt');
  assert.equal((await app.request('DELETE', `attachments/${removed}`)).status, 200);
  assert.equal((await app.send(other.id, 'steal', { attachmentIds: [first] })).status, 400);
  assert.deepEqual((await app.request('GET', `chats/${other.id}`)).body.messages, []);
  assert.equal((await app.send(chat.id, '[inspect]', { attachmentIds: Array(11).fill(first) })).status, 400);
  assert.equal((await app.send(chat.id, '[inspect]', { attachmentIds: [first, first] })).status, 400);

  assert.equal((await app.send(chat.id, '[inspect]', { attachmentIds: [first] })).status, 202);
  const data = await app.finished(chat.id);
  assert.deepEqual(data.attachments.map((a: any) => [a.name, a.runId]), [['ชีต บทที่ 1.pdf', data.runs[0].id]]);
  assert.equal(data.messages[0].text, '[inspect]');
  const path = JSON.parse(data.messages[1].text).prompt.split('- ')[1];
  assert.equal(readFileSync(path, 'utf8'), 'data');
  assert.equal((await app.request('DELETE', `attachments/${first}`)).status, 404);
  assert.equal((await app.send(chat.id, 'again', { attachmentIds: [first] })).status, 400);

  await app.request('DELETE', `chats/${chat.id}`);
  assert.ok(!existsSync(dirname(dirname(path))));
});

test('names stay in their folder, and large files leave nothing', async (t) => {
  const app = await start(t);
  const chat = await app.createChat();
  const folder = join(app.options.dataDir, 'attachments', chat.id);
  const upload = (header: string, data = Buffer.from('data')) => app.request('POST', `chats/${chat.id}/attachments`, data, { 'x-file-name': header });
  for (const name of ['../../../evil.txt', '..', '.', '', 'a/b\\c.txt', 'x\n\u0000\u202Efdp.txt', '.zshrc', 'q".txt', `${'ก'.repeat(300)}.pdf`]) {
    const { status, body } = await upload(encodeURIComponent(name));
    assert.equal(status, 201, name);
    const saved = body.attachment;
    assert.deepEqual(readdirSync(join(folder, saved.id)), [saved.name]);
    assert.equal(basename(saved.name), saved.name);
    assert.doesNotMatch(saved.name, /^\.|["\n\u0000\u202E]/);
  }
  assert.equal((await upload('%E0')).status, 400);
  const before = readdirSync(folder).length;
  const max = 25 * 1024 * 1024;
  assert.equal((await upload('max.bin', Buffer.alloc(max))).status, 201);
  const refused = await upload('big.bin', Buffer.alloc(max + 1)).catch(() => null); // The connection may close first.
  if (refused) assert.equal(refused.body.error.code, 'too_large');
  assert.equal(readdirSync(folder).length, before + 1);
});

test('attachments never sent are removed after a day', (t) => {
  const root = tempFolder(t);
  const db = openDb(root);
  t.after(() => db.close());
  db.run("INSERT INTO chats (id, title, workspace, created_at, updated_at) VALUES ('c', 't', '/', 0, 0)");
  db.run("INSERT INTO attachments (id, chat_id, name, size, created_at) VALUES ('a', 'c', 'n', 1, 1000)");
  const attachments = createAttachments(db, root);
  attachments.cleanUp(1000 + 23 * 60 * 60 * 1000);
  assert.equal(attachments.list('c').length, 1);
  attachments.cleanUp(1001 + 24 * 60 * 60 * 1000);
  assert.equal(attachments.list('c').length, 0);
});
