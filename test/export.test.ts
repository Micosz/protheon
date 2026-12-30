import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { exportDisposition, safeExportName } from '../src/export.ts';
import { start } from './helper.ts';

test('safeExportName and exportDisposition handle Thai, emoji, traversal, quotes, and newlines safely', () => {
  assert.equal(safeExportName('รายงานสรุป 🚀'), 'รายงานสรุป 🚀');
  assert.equal(safeExportName('../x"y\r\nz'), '_x_y__z');
  assert.equal(safeExportName('...'), 'chat');
  assert.equal(safeExportName('a/b\\c:d*e?f<g>h|i'), 'a_b_c_d_e_f_g_h_i');
  const longEmoji = '🎉'.repeat(120);
  assert.equal([...safeExportName(longEmoji)].length, 100);
  const header = exportDisposition('สรุป "../evil"\r\nX-Inject: 1');
  assert.ok(!/[\r\n]/.test(header));
  assert.match(header, /^attachment; filename="[^"]+\.md"; filename\*=UTF-8''/);
  assert.ok(header.includes(encodeURIComponent('สรุป _.._evil___X-Inject_ 1.md')));
});

test('GET /api/chats/:id/export renders Markdown, omits replaced runs, labels reviews/asides/unfinished, and works read-only', async (t) => {
  const app = await start(t);
  const folder = join(app.root, 'work');
  const backups = join(app.root, 'backups');
  mkdirSync(folder);
  mkdirSync(backups);
  const chat = await app.createChat({ title: 'สรุป "../งาน" 🚀', workspace: folder });

  // Attach a file and send a message to Claude.
  const upload = await fetch(`${app.origin}/api/chats/${chat.id}/attachments`, {
    method: 'POST',
    headers: { Cookie: app.cookie, Origin: app.origin, 'X-File-Name': encodeURIComponent('report.pdf') },
    body: Buffer.from('%PDF-1.4 sample'),
  });
  assert.equal(upload.status, 201);
  const { attachment } = await upload.json() as { attachment: { id: string } };

  const { body: { runId: replacedRun } } = await app.send(chat.id, 'old draft message', { agent: 'claude' });
  await app.finished(chat.id);

  // Replace the first message with a new message carrying the attachment.
  await app.send(chat.id, 'Please read this', { agent: 'claude', model: 'claude-opus-5-6', attachmentIds: [attachment.id], replaces: replacedRun });
  await app.finished(chat.id);

  // Add a Codex review run.
  await app.request('POST', `chats/${chat.id}/review`, { agent: 'codex' });
  await app.finished(chat.id);

  // Start a stubborn run, wait for partial text, ask a side question while it runs, then stop the stubborn run so it leaves a partial answer.
  const { body: { runId: stubbornRun } } = await app.send(chat.id, '[stubborn] keep going', { agent: 'codex' });
  await app.until(chat.id, (d) => d.events.some((e: any) => e.runId === stubbornRun && e.type === 'text'));
  await app.request('POST', `chats/${chat.id}/side`, { agent: 'claude', text: 'Quick side question' });
  await app.request('POST', `runs/${stubbornRun}/stop`);
  await app.until(chat.id, (d) => d.runs.every((r: any) => !['queued', 'running'].includes(r.status)));

  const res = await fetch(`${app.origin}/api/chats/${chat.id}/export`, { headers: { Cookie: app.cookie } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/markdown; charset=utf-8');
  const cd = res.headers.get('content-disposition') ?? '';
  assert.match(cd, /^attachment; filename="[^"]+\.md"; filename\*=UTF-8''/);
  assert.ok(!/[\r\n]/.test(cd));

  const body = await res.text();
  assert.match(body, /^# สรุป "\.\.\/งาน" 🚀\n\nExported from Protheon on /);
  assert.ok(!body.includes(folder), 'workspace path must not appear in export header');
  assert.ok(!body.includes('old draft message'), 'replaced message must be omitted');
  assert.ok(body.includes('Please read this'));
  assert.ok(body.includes('Attached: report.pdf'));
  assert.match(body, /## Claude \(claude-opus-5-6\) · /);
  assert.match(body, /## Codex, review · /);
  assert.match(body, /## You, Aside · /);
  assert.match(body, /## Claude, Aside · /);
  assert.match(body, /## Codex, unfinished · /);

  // 404 on missing chat, 401 without session.
  const missing = await fetch(`${app.origin}/api/chats/no-such-chat/export`, { headers: { Cookie: app.cookie } });
  assert.equal(missing.status, 404);
  const noSession = await fetch(`${app.origin}/api/chats/${chat.id}/export`);
  assert.equal(noSession.status, 401);

  // Switch into read-only mode (another device holds the lease): writes fail with 409, export still returns 200.
  writeFileSync(join(backups, 'samut-lease.json'), JSON.stringify({
    deviceId: 'other-device', deviceName: 'Other Mac', lastSeen: Date.now(), released: false,
  }));
  assert.equal((await app.request('PUT', 'settings', { backupFolder: backups, dailyBackup: false })).status, 200);
  const blocked = await app.request('POST', 'chats', {});
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error.code, 'device_locked');
  const roExport = await fetch(`${app.origin}/api/chats/${chat.id}/export`, { headers: { Cookie: app.cookie } });
  assert.equal(roExport.status, 200);
  assert.match(await roExport.text(), /^# สรุป "\.\.\/งาน" 🚀/);
});
