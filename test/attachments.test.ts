import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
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

test('folder attachments stream nested Thai files, enforce caps and path/collision guards, clean up disconnects, and skip --image for .png folders', async (t) => {
  const app = await start(t);
  const chat = await app.createChat();
  const folderRoot = join(app.options.dataDir, 'attachments', chat.id);
  const pack = (name: string, files: { path: string; body: string | Buffer }[]) => {
    const bufs = files.map((f) => (Buffer.isBuffer(f.body) ? f.body : Buffer.from(f.body)));
    const header = Buffer.from(`${JSON.stringify({ name, files: files.map((f, i) => ({ path: f.path, size: bufs[i]!.length })) })}\n`);
    return Buffer.concat([header, ...bufs]);
  };
  const uploadFolder = (payload: Buffer) => app.request('POST', `chats/${chat.id}/folders`, payload);

  // 1. 250 nested files with Thai names reach the agent with exact contents.
  const many = Array.from({ length: 250 }, (_, i) => ({
    path: `ชั้น${i % 5}/กลุ่ม${i % 10}/ไฟล์_${i}.txt`,
    body: `เนื้อหา-${i}`,
  }));
  const ok = await uploadFolder(pack('รายงาน.png', many));
  assert.equal(ok.status, 201);
  assert.equal(ok.body.attachment.name, 'รายงาน.png');
  assert.equal(ok.body.attachment.files, 250);
  assert.equal((await app.send(chat.id, '[inspect] folder', { attachmentIds: [ok.body.attachment.id] })).status, 202);
  const done = await app.finished(chat.id);
  const prompt = JSON.parse(done.messages.at(-1).text).prompt as string;
  assert.match(prompt, /\(folder, 250 files\)/);
  const dirPath = /- ([^\n]+)\/ \(folder, 250 files\)/.exec(prompt)![1]!;
  assert.equal(readFileSync(join(dirPath, 'ชั้น0/กลุ่ม0/ไฟล์_0.txt'), 'utf8'), 'เนื้อหา-0');
  assert.equal(readFileSync(join(dirPath, 'ชั้น4/กลุ่ม9/ไฟล์_249.txt'), 'utf8'), 'เนื้อหา-249');

  // Verify Codex never passes a .png folder to --image.
  const { createCodex } = await import('../src/codex.ts');
  const codexCmd = createCodex(app.options.dataDir).command({
    sessionId: null, workspace: chat.workspace, runDir: app.options.dataDir, network: false,
    attachments: [dirPath], model: null, effort: null, readOnly: false,
  });
  assert.ok(!codexCmd.args.some((arg) => arg.startsWith('--image=')), 'directory ending in .png must not be passed to --image');

  // 2. Reject bad paths, case collisions, NFC/NFD collisions, file-as-dir collisions, leaving nothing on disk.
  const before = readdirSync(folderRoot).length;
  const nfc = 'e\u0301.txt'.normalize('NFC');
  const nfd = 'e\u0301.txt'.normalize('NFD');
  const badCases = [
    pack('bad1', [{ path: '../x.txt', body: 'x' }]),
    pack('bad2', [{ path: '/etc/x', body: 'x' }]),
    pack('bad3', [{ path: 'a//b.txt', body: 'x' }]),
    pack('bad4', [{ path: 'a\\b.txt', body: 'x' }]),
    pack('bad5', [{ path: 'A.txt', body: '1' }, { path: 'a.txt', body: '2' }]),
    pack('bad6', [{ path: nfc, body: '1' }, { path: nfd, body: '2' }]),
    pack('bad7', [{ path: 'dir', body: '1' }, { path: 'dir/child.txt', body: '2' }]),
    // Truncated body (declared 10 bytes, sent 3)
    Buffer.from(`${JSON.stringify({ name: 'short', files: [{ path: 'a.txt', size: 10 }] })}\nabc`),
    // Extra trailing bytes
    Buffer.from(`${JSON.stringify({ name: 'long', files: [{ path: 'a.txt', size: 2 }] })}\nabcdef`),
  ];
  for (const payload of badCases) {
    const res = await uploadFolder(payload);
    assert.equal(res.status, 400);
  }
  assert.equal(readdirSync(folderRoot).length, before, 'rejected folder uploads must leave nothing on disk');

  // 3. Enforce caps with clear messages: >500 files, >20 depth, >1000-byte path, >25MB file, >100MB total.
  const tooMany = await uploadFolder(pack('many', Array.from({ length: 501 }, (_, i) => ({ path: `f${i}.txt`, body: '' }))));
  assert.equal(tooMany.status, 413);
  assert.match(tooMany.body.error.message, /500 files/);

  const tooDeep = await uploadFolder(pack('deep', [{ path: `${'a/'.repeat(20)}leaf.txt`, body: 'x' }]));
  assert.equal(tooDeep.status, 413);
  assert.match(tooDeep.body.error.message, /20 levels/);

  const tooLongPath = await uploadFolder(pack('longp', [{ path: `${'x'.repeat(150)}/${'y'.repeat(150)}/${'z'.repeat(150)}/${'a'.repeat(150)}/${'b'.repeat(150)}/${'c'.repeat(150)}/${'d'.repeat(150)}.txt`, body: 'x' }]));
  assert.equal(tooLongPath.status, 413);
  assert.match(tooLongPath.body.error.message, /1,000 bytes/);

  const tooBigFile = await uploadFolder(Buffer.from(`${JSON.stringify({ name: 'big', files: [{ path: 'big.bin', size: 25 * 1024 * 1024 + 1 }] })}\n`));
  assert.equal(tooBigFile.status, 413);
  assert.match(tooBigFile.body.error.message, /25 MB/);

  const tooBigTotal = await uploadFolder(Buffer.from(`${JSON.stringify({ name: 'huge', files: Array.from({ length: 5 }, (_, i) => ({ path: `f${i}.bin`, size: 21 * 1024 * 1024 })) })}\n`));
  assert.equal(tooBigTotal.status, 413);
  assert.match(tooBigTotal.body.error.message, /100 MB/);

  // A page that goes away in the middle leaves no row and nothing on disk.
  const left = readdirSync(folderRoot).length;
  const rows = (await app.request('GET', `chats/${chat.id}`)).body.attachments.length;
  const whole = pack('cut', [{ path: 'a.txt', body: 'first' }, { path: 'b.txt', body: 'x'.repeat(5000) }]);
  const cut = httpRequest(`${app.origin}/api/chats/${chat.id}/folders`, { method: 'POST', headers: { Cookie: app.cookie, Origin: app.origin, 'Content-Length': whole.length } });
  cut.on('error', () => {});
  cut.write(whole.subarray(0, whole.length - 1000));
  for (let i = 0; i < 100 && readdirSync(folderRoot).length === left; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(readdirSync(folderRoot).length, left + 1);
  cut.destroy();
  for (let i = 0; i < 100 && readdirSync(folderRoot).length > left; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(readdirSync(folderRoot).length, left);
  assert.equal((await app.request('GET', `chats/${chat.id}`)).body.attachments.length, rows);

  // 4. Removing an unsent folder deletes it from disk; deleting the chat removes all folders.
  const temp = await uploadFolder(pack('tempdir', [{ path: 'a.txt', body: 'hi' }]));
  assert.equal(temp.status, 201);
  assert.equal((await app.request('DELETE', `attachments/${temp.body.attachment.id}`)).status, 200);
  assert.ok(!existsSync(join(folderRoot, temp.body.attachment.id)));

  await app.request('DELETE', `chats/${chat.id}`);
  assert.ok(!existsSync(folderRoot));
});
