import assert from 'node:assert/strict';
import { existsSync, mkdirSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { createOfficePreviewer, MAX_OFFICE_PREVIEW, officePreviewPolicy, type OfficePreviewConverter } from '../src/office-preview.ts';
import { start } from './helper.ts';

const fakeZip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);

test('Office preview converts private copies with fake converter, strips scripts, inlines CSS/images/sheets, and cleans up', async (t) => {
  const seenInputs: string[] = [];
  const tempDirs: string[] = [];
  let active = 0;
  let maxActive = 0;

  const fakeConverter: OfficePreviewConverter = async (inputPath, outDir) => {
    active++;
    maxActive = Math.max(maxActive, active);
    seenInputs.push(inputPath);
    tempDirs.push(dirname(inputPath));
    await new Promise((r) => setTimeout(r, 25));
    const bundle = join(outDir, `${basename(inputPath)}.qlpreview`);
    mkdirSync(bundle, { recursive: true });
    if (inputPath.endsWith('.xlsx')) {
      writeFileSync(join(bundle, 'Attachment1.css'), 'td { color: navy; }');
      writeFileSync(join(bundle, 'Attachment2.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      writeFileSync(join(bundle, 'Attachment3.html'), '<html><head><link rel="stylesheet" href="Attachment1.css"></head><body><table><tr><td>สินค้า</td></tr></table><img src="Attachment2.png"></body></html>');
      writeFileSync(join(bundle, 'Attachment4.html'), '<html><body><table><tr><td>ชีตสอง</td></tr></table></body></html>');
      writeFileSync(join(bundle, 'Preview.html'), '<html><head><script src="bad.js"></script></head><body onload="evil()"><div class="TabHeader">สรุปยอด</div><a href="Attachment3.html"></a><div class="TabHeader">รายละเอียด</div><a href="Attachment4.html"></a></body></html>');
    } else if (inputPath.endsWith('.docx')) {
      writeFileSync(join(bundle, 'Preview.html'), '<html><body><script>alert(1)</script><p onclick="evil()">รายงานภาษาไทย</p></body></html>');
    } else {
      writeFileSync(join(bundle, 'Preview.html'), '<html><body><div>สไลด์ 1</div><div>สไลด์ 2</div></body></html>');
    }
    active--;
  };

  const app = await start(t, { officePreviewConverter: fakeConverter });
  const chat = await app.createChat();
  writeFileSync(join(chat.workspace, 'report.docx'), fakeZip);
  writeFileSync(join(chat.workspace, 'budget.xlsx'), fakeZip);
  writeFileSync(join(chat.workspace, 'slides.pptx'), fakeZip);

  const auth = { Cookie: app.cookie };

  // Run docx and xlsx in parallel to prove serialization (one at a time).
  const [docxRes, xlsxRes] = await Promise.all([
    fetch(`${app.origin}/api/chats/${chat.id}/preview?path=report.docx`, { headers: auth }),
    fetch(`${app.origin}/api/chats/${chat.id}/preview?path=budget.xlsx`, { headers: auth }),
  ]);
  assert.equal(docxRes.status, 200);
  assert.equal(xlsxRes.status, 200);
  assert.equal(maxActive, 1, 'conversions must run one at a time');

  assert.equal(docxRes.headers.get('content-security-policy'), officePreviewPolicy);
  assert.ok(!officePreviewPolicy.includes('allow-scripts'));
  const docxHtml = await docxRes.text();
  assert.ok(docxHtml.includes('รายงานภาษาไทย'));
  assert.ok(!docxHtml.includes('<script'));
  assert.ok(!docxHtml.includes('onclick='));

  const xlsxHtml = await xlsxRes.text();
  assert.ok(xlsxHtml.includes('สรุปยอด') && xlsxHtml.includes('รายละเอียด'));
  assert.ok(xlsxHtml.includes('สินค้า') && xlsxHtml.includes('ชีตสอง'));
  assert.ok(xlsxHtml.includes('td { color: navy; }'));
  assert.ok(xlsxHtml.includes('data:image/png;base64,'));
  assert.ok(!xlsxHtml.includes('<script') && !xlsxHtml.includes('onload='));

  // HEAD + GET uses short-lived cache without running converter twice.
  const callsBeforePptx = seenInputs.length;
  const pptxHead = await fetch(`${app.origin}/api/chats/${chat.id}/preview?path=slides.pptx`, { method: 'HEAD', headers: auth });
  assert.equal(pptxHead.status, 200);
  const pptxGet = await fetch(`${app.origin}/api/chats/${chat.id}/preview?path=slides.pptx`, { headers: auth });
  assert.equal(pptxGet.status, 200);
  assert.equal(seenInputs.length, callsBeforePptx + 1);
  assert.ok((await pptxGet.text()).includes('สไลด์ 2'));

  // Converter never received the workspace path or original filename, and all temp dirs were removed.
  for (const input of seenInputs) {
    assert.ok(!input.startsWith(chat.workspace), 'must copy to private temp dir, never pass workspace path');
    assert.match(basename(input), /^input\.(docx|xlsx|pptx)$/);
  }
  for (const dir of tempDirs) {
    assert.equal(existsSync(dir), false, 'temp dir must be cleaned up');
  }
});

test('Office preview rejects fake files, symlinks, >20MB files, and converter errors without calling converter or leaving temp files', async (t) => {
  let converterCalls = 0;
  let lastTempDir = '';
  const failingConverter: OfficePreviewConverter = async (inputPath) => {
    converterCalls++;
    lastTempDir = dirname(inputPath);
    throw new Error('corrupt or encrypted office document');
  };

  const app = await start(t, { officePreviewConverter: failingConverter });
  const chat = await app.createChat();
  const auth = { Cookie: app.cookie };

  // 1. Symlink and .. traversal -> 404, converter NOT called.
  writeFileSync(join(app.root, 'outside.docx'), fakeZip);
  symlinkSync(join(app.root, 'outside.docx'), join(chat.workspace, 'escape.docx'));
  for (const bad of ['escape.docx', '../outside.docx']) {
    const res = await fetch(`${app.origin}/api/chats/${chat.id}/preview?path=${encodeURIComponent(bad)}`, { headers: auth });
    assert.equal(res.status, 404, bad);
  }
  assert.equal(converterCalls, 0);

  // 2. Fake .docx (not a ZIP) -> 415, converter NOT called.
  writeFileSync(join(chat.workspace, 'fake.docx'), '<html>not a docx</html>');
  const fakeRes = await fetch(`${app.origin}/api/chats/${chat.id}/preview?path=fake.docx`, { headers: auth });
  assert.equal(fakeRes.status, 415);
  assert.equal(converterCalls, 0);

  // 3. Over 20 MB -> 413, converter NOT called.
  const huge = join(chat.workspace, 'huge.docx');
  writeFileSync(huge, fakeZip);
  truncateSync(huge, MAX_OFFICE_PREVIEW + 1);
  const hugeRes = await fetch(`${app.origin}/api/chats/${chat.id}/preview?path=huge.docx`, { headers: auth });
  assert.equal(hugeRes.status, 413);
  assert.equal(converterCalls, 0);

  // 4. Corrupt/encrypted ZIP that fails in converter -> 422 and temp dir cleaned up.
  writeFileSync(join(chat.workspace, 'broken.docx'), fakeZip);
  const brokenRes = await fetch(`${app.origin}/api/chats/${chat.id}/preview?path=broken.docx`, { headers: auth });
  assert.equal(brokenRes.status, 422);
  assert.equal(converterCalls, 1);
  assert.equal(existsSync(lastTempDir), false);
});

test('Office preview skips a cancelled conversion waiting behind another request', async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const preview = createOfficePreviewer(async (_input, outDir) => {
    calls++;
    started.resolve();
    await release.promise;
    const bundle = join(outDir, 'fixture.qlpreview');
    mkdirSync(bundle);
    writeFileSync(join(bundle, 'Preview.html'), '<p>Fixture</p>');
  });
  const first = preview.convert('.docx', fakeZip, 'first');
  await started.promise;
  const controller = new AbortController();
  const second = preview.convert('.docx', fakeZip, 'second', controller.signal);
  controller.abort();
  release.resolve();
  await assert.rejects(second, { code: 'aborted' });
  await first;
  assert.equal(calls, 1);
});
