import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_KAIROTIC_URL, kairoticCredentials, normalizeKairoticUrl } from '../src/kairotic-calendar.ts';
import { start, tempFolder } from './helper.ts';

function fakeStreamJson(text: string) {
  return [
    JSON.stringify({ type: 'system', subtype: 'init', tools: [], mcp_servers: [] }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text }),
  ].join('\n') + '\n';
}

test('normalizeKairoticUrl enforces HTTPS and strips path, allowing loopback only when opted in', () => {
  assert.equal(normalizeKairoticUrl(''), DEFAULT_KAIROTIC_URL);
  assert.equal(normalizeKairoticUrl('https://taskflow-ruddy-one.vercel.app/settings'), 'https://taskflow-ruddy-one.vercel.app');
  assert.throws(() => normalizeKairoticUrl('http://taskflow-ruddy-one.vercel.app'));
  assert.throws(() => normalizeKairoticUrl('https://user:pass@taskflow-ruddy-one.vercel.app'));
  assert.throws(() => normalizeKairoticUrl('http://127.0.0.1:3000', false));
  assert.equal(normalizeKairoticUrl('http://127.0.0.1:3000', true), 'http://127.0.0.1:3000');
});

test('kairoticCredentials enforces 0700/0600 permissions and refuses symlinks', (t) => {
  const root = tempFolder(t);
  const folder = join(root, 'calendar');
  const other = join(root, 'other');
  mkdirSync(other, { mode: 0o700 });
  symlinkSync(other, folder);
  const storage = kairoticCredentials(root);
  assert.throws(() => storage.read());
  unlinkSync(folder);

  mkdirSync(folder, { mode: 0o700 });
  const target = join(other, 'target');
  writeFileSync(target, 'untouched', { mode: 0o600 });
  const file = join(folder, 'kairotic.json');
  symlinkSync(target, file);
  assert.throws(() => storage.read());
  assert.throws(() => storage.write({ url: DEFAULT_KAIROTIC_URL, token: 'a_valid_secret_token_123456' }));
  storage.clear();
  assert.equal(readFileSync(target, 'utf8'), 'untouched');
});

test('POST /api/calendar/connect verifies token live, saves 0600 file, answers ask, and disconnect deletes it', async (t) => {
  let activeToken = 'kairotic_readonly_token_secret_123456';
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://127.0.0.1');
    if (url.pathname !== '/api/protheon/events') return void res.writeHead(404).end();
    if (req.headers.authorization !== `Bearer ${activeToken}`) {
      return void res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'unauthorized' }));
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      now: '2027-01-02T09:00:00Z',
      truncated: false,
      events: [{ start: '2027-01-03', end: '2027-01-04', allDay: true, title: '[exam] CS264 Midterm' }],
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const app = await start(t, {
    now: () => Date.parse('2027-01-02T09:00:00+07:00'),
    allowLoopbackCalendar: true,
    calendarClaude: async (prompt) => {
      const isRound1 = prompt.includes('Convert the user question into an inclusive date range');
      return {
        exitCode: 0,
        stdout: fakeStreamJson(isRound1 ? '{"start":"2027-01-03","end":"2027-01-03"}' : 'You have [exam] CS264 Midterm tomorrow.'),
      };
    },
  });

  // Starts disconnected.
  const s0 = await app.request('GET', 'calendar/status');
  assert.equal(s0.status, 200);
  assert.equal(s0.body.connected, false);

  // Wrong token is rejected before saving.
  const bad = await app.request('POST', 'calendar/connect', { token: 'wrong_token_value_123456', url: baseUrl });
  assert.equal(bad.status, 401);
  assert.equal(existsSync(join(app.options.dataDir, 'calendar', 'kairotic.json')), false);

  // Valid token connects, writes 0700/0600, and never echoes token in status.
  const ok = await app.request('POST', 'calendar/connect', { token: activeToken, url: baseUrl });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.connected, true);
  assert.equal(statSync(join(app.options.dataDir, 'calendar')).mode & 0o777, 0o700);
  assert.equal(statSync(join(app.options.dataDir, 'calendar', 'kairotic.json')).mode & 0o777, 0o600);

  const s1 = await app.request('GET', 'calendar/status');
  assert.equal(s1.body.connected, true);
  assert.equal(s1.body.url, baseUrl);
  assert.doesNotMatch(JSON.stringify(s1.body), /kairotic_readonly_token_secret/);

  // Ask uses the saved Kairotic Day token and returns the summary.
  const asked = await app.request('POST', 'calendar/ask', { question: 'Tomorrow?' });
  assert.equal(asked.status, 200);
  assert.match(asked.body.answer, /CS264 Midterm/);

  // Revoked token returns 401 reconnect notice without echoing the secret.
  activeToken = 'rotated_token_value_123456';
  const revoked = await app.request('POST', 'calendar/ask', { question: 'Tomorrow?' });
  assert.equal(revoked.status, 401);
  assert.equal(revoked.body.error.code, 'calendar_reconnect');
  assert.doesNotMatch(JSON.stringify(revoked.body), /kairotic_readonly_token_secret/);

  // Disconnect deletes kairotic.json.
  const disc = await app.request('POST', 'calendar/disconnect', {});
  assert.equal(disc.status, 200);
  assert.equal(disc.body.connected, false);
  assert.equal(existsSync(join(app.options.dataDir, 'calendar', 'kairotic.json')), false);
});
