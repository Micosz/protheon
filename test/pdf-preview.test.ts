import assert from 'node:assert/strict';
import { symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { MAX_PDF } from '../src/files.ts';
import { start } from './helper.ts';

const samplePdf = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'latin1');

test('GET and HEAD /api/chats/:id/preview serve PDFs with strict headers, keep HTML unchanged, and reject invalid files', async (t) => {
  const app = await start(t);
  const chat = await app.createChat();

  writeFileSync(join(chat.workspace, 'report.pdf'), samplePdf);
  writeFileSync(join(chat.workspace, 'page.html'), '<!doctype html><p>hi</p>');
  writeFileSync(join(chat.workspace, 'fake.pdf'), '<html><script>alert(1)</script></html>');
  writeFileSync(join(chat.workspace, 'note.txt'), 'plain text');
  writeFileSync(join(chat.workspace, 'icon.svg'), '<svg><script>alert(1)</script></svg>');
  writeFileSync(join(app.root, 'outside.pdf'), samplePdf);
  symlinkSync(join(app.root, 'outside.pdf'), join(chat.workspace, 'escape.pdf'));

  // Sparse file just over 50 MB to verify MAX_PDF without writing 50 MB of disk blocks.
  const huge = join(chat.workspace, 'huge.pdf');
  writeFileSync(huge, samplePdf);
  truncateSync(huge, MAX_PDF + 1);

  const auth = { Cookie: app.cookie };

  // 1. Valid PDF: GET and HEAD return 200 with strict headers and raw bytes.
  const pdfGet = await fetch(`${app.origin}/api/chats/${chat.id}/preview?path=report.pdf`, { headers: auth });
  assert.equal(pdfGet.status, 200);
  assert.equal(pdfGet.headers.get('content-type'), 'application/pdf');
  assert.equal(pdfGet.headers.get('content-security-policy'), "default-src 'none'; frame-ancestors 'self'");
  assert.equal(pdfGet.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(pdfGet.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Buffer.from(await pdfGet.arrayBuffer()), samplePdf);

  const pdfHead = await fetch(`${app.origin}/api/chats/${chat.id}/preview?path=report.pdf`, { method: 'HEAD', headers: auth });
  assert.equal(pdfHead.status, 200);
  assert.equal(pdfHead.headers.get('content-type'), 'application/pdf');
  assert.equal(await pdfHead.text(), '');

  // 2. HTML preview stays unchanged.
  const htmlRes = await fetch(`${app.origin}/api/chats/${chat.id}/preview?path=page.html`, { headers: auth });
  assert.equal(htmlRes.status, 200);
  assert.equal(htmlRes.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.match(htmlRes.headers.get('content-security-policy') ?? '', /^sandbox allow-scripts; default-src 'none'/);
  assert.match(await htmlRes.text(), /<p>hi<\/p>/);

  // 3. False .pdf (missing %PDF- magic bytes) is refused with 415.
  const fakePdf = await fetch(`${app.origin}/api/chats/${chat.id}/preview?path=fake.pdf`, { headers: auth });
  assert.equal(fakePdf.status, 415);
  assert.equal((await fakePdf.json()).error.code, 'unsupported_file');

  // 4. Non-HTML / non-PDF extensions are refused with 415.
  for (const name of ['note.txt', 'icon.svg']) {
    const res = await fetch(`${app.origin}/api/chats/${chat.id}/preview?path=${name}`, { headers: auth });
    assert.equal(res.status, 415, name);
    assert.equal((await res.json()).error.code, 'unsupported_file', name);
  }

  // 5. Over 50 MB PDF is refused with 413 too_large.
  const hugeRes = await fetch(`${app.origin}/api/chats/${chat.id}/preview?path=huge.pdf`, { headers: auth });
  assert.equal(hugeRes.status, 413);
  assert.equal((await hugeRes.json()).error.code, 'too_large');

  // 6. Symlink escaping workspace and '..' traversal return 404.
  for (const bad of ['escape.pdf', '../outside.pdf']) {
    const res = await fetch(`${app.origin}/api/chats/${chat.id}/preview?path=${encodeURIComponent(bad)}`, { headers: auth });
    assert.equal(res.status, 404, bad);
  }
});
