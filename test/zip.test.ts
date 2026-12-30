import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';
import { start } from './helper.ts';

type ZipSpec = {
  name: string | Buffer;
  data: Buffer;
  method?: number;
  flags?: number;
  versionMadeBy?: number;
  externalAttr?: number;
  overrideCrc?: number;
  overrideUncompressed?: number;
  overrideLocalOffset?: number;
  zip64Marker?: boolean;
};

/** Builds a valid or deliberately malformed ZIP buffer in memory (no binary fixtures in repo). */
function buildZip(entries: ZipSpec[], opts: { multiDisk?: boolean } = {}): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const spec of entries) {
    const nameBuf = Buffer.isBuffer(spec.name) ? spec.name : Buffer.from(spec.name, 'utf8');
    const method = spec.method ?? 8;
    const flags = spec.flags ?? (Buffer.isBuffer(spec.name) ? 0 : 0x0800);
    const compressed = method === 8 ? deflateRawSync(spec.data) : spec.data;
    const crc = spec.overrideCrc ?? crc32(spec.data);
    const uncomp = spec.overrideUncompressed ?? spec.data.length;
    const localOffset = spec.overrideLocalOffset ?? offset;

    if (spec.overrideLocalOffset === undefined) {
      const lfh = Buffer.alloc(30);
      lfh.writeUInt32LE(0x04034b50, 0);
      lfh.writeUInt16LE(20, 4);
      lfh.writeUInt16LE(flags, 6);
      lfh.writeUInt16LE(method, 8);
      lfh.writeUInt32LE(crc >>> 0, 14);
      lfh.writeUInt32LE(compressed.length, 18);
      lfh.writeUInt32LE(uncomp, 22);
      lfh.writeUInt16LE(nameBuf.length, 26);
      lfh.writeUInt16LE(0, 28);
      localParts.push(lfh, nameBuf, compressed);
      offset += lfh.length + nameBuf.length + compressed.length;
    }

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(spec.versionMadeBy ?? (3 << 8) | 20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(crc >>> 0, 16);
    cdh.writeUInt32LE(compressed.length, 20);
    cdh.writeUInt32LE(uncomp, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(spec.externalAttr ?? ((0o100644 << 16) >>> 0), 38);
    cdh.writeUInt32LE(localOffset, 42);
    cdParts.push(cdh, nameBuf);
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(opts.multiDisk ? 1 : 0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  const zip64 = entries.some((e) => e.zip64Marker) ? (() => { const b = Buffer.alloc(20); b.writeUInt32LE(0x07064b50, 0); return b; })() : Buffer.alloc(0);
  return Buffer.concat([...localParts, cdBuf, zip64, eocd]);
}

test('zip attachments unpack safely into folder attachments, strip redundant root, skip macOS/hidden files, and leave .docx untouched', async (t) => {
  const app = await start(t);
  const chat = await app.createChat();
  const upload = (name: string, data: Buffer) => app.request('POST', `chats/${chat.id}/attachments`, data, { 'x-file-name': encodeURIComponent(name) });

  const innerZip = buildZip([{ name: 'nested.txt', data: Buffer.from('stay zipped') }]);
  const archive = buildZip([
    { name: 'รายงาน/บทที่1/สรุป.txt', data: Buffer.from('เนื้อหาภาษาไทยครบถ้วน'), method: 8 },
    { name: 'รายงาน/plain.txt', data: Buffer.from('stored-content'), method: 0 },
    { name: 'รายงาน/inner.zip', data: innerZip, method: 0 },
    { name: '__MACOSX/รายงาน/._สรุป.txt', data: Buffer.from('junk') },
    { name: 'รายงาน/.env', data: Buffer.from('SECRET=1') },
    { name: 'รายงาน/node_modules/pkg/index.js', data: Buffer.from('skip') },
  ]);

  const res = await upload('รายงาน.zip', archive);
  assert.equal(res.status, 201);
  assert.equal(res.body.attachment.name, 'รายงาน');
  assert.equal(res.body.attachment.files, 3);

  assert.equal((await app.send(chat.id, '[inspect] zip', { attachmentIds: [res.body.attachment.id] })).status, 202);
  const done = await app.finished(chat.id);
  const prompt = JSON.parse(done.messages.at(-1).text).prompt as string;
  const dirPath = /- ([^\n]+)\/ \(folder, 3 files\)/.exec(prompt)![1]!;
  assert.equal(readFileSync(join(dirPath, 'บทที่1/สรุป.txt'), 'utf8'), 'เนื้อหาภาษาไทยครบถ้วน');
  assert.equal(readFileSync(join(dirPath, 'plain.txt'), 'utf8'), 'stored-content');
  assert.ok(readFileSync(join(dirPath, 'inner.zip')).equals(innerZip), 'nested zip must remain a plain file');
  assert.ok(!existsSync(join(dirPath, '.env')));
  assert.ok(!existsSync(join(dirPath, 'node_modules')));

  // .docx is zip-based but must NOT be unpacked.
  const docxRes = await upload('doc.docx', archive);
  assert.equal(docxRes.status, 201);
  assert.equal(docxRes.body.attachment.name, 'doc.docx');
  assert.equal(docxRes.body.attachment.files, null);
});

test('malicious, unsupported, damaged, empty and zip-bomb archives are rejected cleanly with nothing left on disk', async (t) => {
  const app = await start(t);
  const chat = await app.createChat();
  const folderRoot = join(app.options.dataDir, 'attachments', chat.id);
  const upload = (name: string, data: Buffer) => app.request('POST', `chats/${chat.id}/attachments`, data, { 'x-file-name': encodeURIComponent(name) });

  const cases: [string, Buffer, number][] = [
    ['zip-slip-dotdot.zip', buildZip([{ name: '../evil.txt', data: Buffer.from('x') }]), 400],
    ['zip-slip-abs.zip', buildZip([{ name: '/etc/passwd', data: Buffer.from('x') }]), 400],
    ['zip-slip-backslash.zip', buildZip([{ name: 'a\\b.txt', data: Buffer.from('x') }]), 400],
    ['symlink.zip', buildZip([{ name: 'link', data: Buffer.from('/etc/passwd'), externalAttr: ((0o120777 << 16) >>> 0) }]), 400],
    ['fifo.zip', buildZip([{ name: 'pipe', data: Buffer.alloc(0), externalAttr: ((0o010600 << 16) >>> 0) }]), 400],
    ['duplicate.zip', buildZip([{ name: 'A.txt', data: Buffer.from('1') }, { name: 'a.txt', data: Buffer.from('2') }]), 400],
    ['overlap.zip', buildZip([{ name: 'a.txt', data: Buffer.from('12345') }, { name: 'b.txt', data: Buffer.from('12345'), overrideLocalOffset: 0 }]), 400],
    ['encrypted.zip', buildZip([{ name: 'a.txt', data: Buffer.from('x'), flags: 0x0801 }]), 400],
    ['zip64.zip', buildZip([{ name: 'a.txt', data: Buffer.from('x'), zip64Marker: true }]), 400],
    ['multipart.zip', buildZip([{ name: 'a.txt', data: Buffer.from('x') }], { multiDisk: true }), 400],
    ['method99.zip', buildZip([{ name: 'a.txt', data: Buffer.from('x'), method: 99 }]), 400],
    ['bad-crc.zip', buildZip([{ name: 'a.txt', data: Buffer.from('hello'), overrideCrc: 0xdeadbeef }]), 400],
    ['bad-size.zip', buildZip([{ name: 'a.txt', data: Buffer.from('hello'), overrideUncompressed: 999 }]), 400],
    ['empty.zip', buildZip([]), 400],
    ['only-skipped.zip', buildZip([{ name: '__MACOSX/._a', data: Buffer.from('x') }, { name: '.env', data: Buffer.from('x') }]), 400],
  ];

  for (const [name, buf, expectedStatus] of cases) {
    const res = await upload(name, buf);
    assert.equal(res.status, expectedStatus, `${name} should return ${expectedStatus}`);
  }

  // Zip bomb: small compressed entry that expands beyond 25 MB (lies about uncompressed size as 10 MB, actually inflates 26 MB).
  const bombData = Buffer.alloc(26 * 1024 * 1024, 0x41); // compresses down to ~26 KB!
  const bomb = buildZip([{ name: 'bomb.txt', data: bombData, method: 8, overrideUncompressed: 25 * 1024 * 1024 }]);
  assert.ok(bomb.length < 200_000, 'bomb archive itself is tiny');
  const rssBefore = process.memoryUsage().rss;
  const bombRes = await upload('bomb.zip', bomb);
  const rssDelta = process.memoryUsage().rss - rssBefore;
  assert.equal(bombRes.status, 413);
  assert.ok(rssDelta < 100 * 1024 * 1024, `RSS grew too much during zip bomb defense: ${rssDelta}`);

  assert.equal(existsSync(folderRoot) ? readdirSync(folderRoot).length : 0, 0, 'rejected zips must leave nothing on disk');
});
