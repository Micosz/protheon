import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { calendarCommand, calendarCredentials } from '../src/calendar-cli.ts';
import { calendarGoogle, type CalendarStore } from '../src/calendar-google.ts';
import { CalendarRangeError, readCalendarEvents, type ReadPage } from '../src/calendar-reader.ts';
import { tempFolder } from './helper.ts';

const range = { start: '2027-01-02T00:00:00+07:00', end: '2027-01-03T00:00:00+07:00' };
const event = { start: { date: '2027-01-02' }, end: { date: '2027-01-03' }, summary: 'Practice' };

test('Calendar refuses extra keys (including calendarId) and invalid or >31-day ranges before reading', async () => {
  let reads = 0;
  const read: ReadPage = async () => { reads++; return {}; };
  for (const bad of [
    { ...range, calendarId: 'other' },
    { ...range, query: 'anything' },
    { ...range, end: range.start },
    { start: '2027-01-05T00:00:00Z', end: '2027-01-02T00:00:00Z' },
    { ...range, end: '2027-02-30T00:00:00Z' },
    { ...range, end: '2027-04-01T00:00:00Z' },
    { ...range, end: '2027-01-03T00:00:00' },
  ]) {
    await assert.rejects(() => readCalendarEvents(bad, read), CalendarRangeError);
  }
  assert.equal(reads, 0);
});

test('Calendar requests only start/end/summary, preserves all-day dates, and caps at 20 events and 200-char titles', async () => {
  const data = await readCalendarEvents(range, async (params) => {
    assert.equal(params.get('timeMin'), '2027-01-01T17:00:00.000Z');
    assert.equal(params.get('timeZone'), Intl.DateTimeFormat().resolvedOptions().timeZone);
    assert.equal(params.get('fields'), 'nextPageToken,items(start(date,dateTime),end(date,dateTime),summary)');
    assert.doesNotMatch(params.get('fields') ?? '', /location|description|attendees|attachments|htmlLink/);
    if (!params.has('pageToken')) return { items: [event], nextPageToken: 'next' };
    return {
      items: Array(21).fill({
        ...event,
        summary: 'Meeting'.repeat(40),
        location: 'Secret Room',
        description: '<b>Secret Note</b>',
        attendees: ['hidden@example.com'],
      }),
    };
  });
  assert.equal(data.events.length, 20);
  assert.equal(data.truncated, true);
  assert.ok(Number.isFinite(Date.parse(data.now)));
  assert.equal(data.timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  assert.deepEqual(Object.keys(data.events[0]!).sort(), ['allDay', 'end', 'start', 'title']);
  assert.equal(data.events[0]!.allDay, true);
  assert.equal(data.events[0]!.start, event.start.date);
  assert.equal(data.events[0]!.end, event.end.date);
  assert.equal(data.events[1]!.title.length, 200);
  assert.doesNotMatch(JSON.stringify(data), /Secret Room|Secret Note|hidden@example\.com/);
});

test('Calendar bounds pages and bytes and marks truncated', async () => {
  const big = await readCalendarEvents(range, async () => ({
    items: Array(20).fill({ ...event, summary: '🌸'.repeat(200) }),
    nextPageToken: 'more',
  }));
  assert.ok(Buffer.byteLength(JSON.stringify(big)) <= 32768);
  assert.equal(big.truncated, true);
  let pages = 0;
  const partial = await readCalendarEvents(range, async () => ({ nextPageToken: String(++pages) }));
  assert.equal(pages, 4);
  assert.equal(partial.truncated, true);
});

test('Calendar uses PKCE, refreshes once and forgets revoked access without echoing secrets', async (t) => {
  const scope = 'https://www.googleapis.com/auth/calendar.events.readonly';
  let saved: Awaited<ReturnType<CalendarStore['load']>>;
  const store: CalendarStore = {
    async load() { return saved; },
    async save(value) { saved = value; },
    async clear() { saved = undefined; },
  };
  let challenge = '';
  let mode = 'ok';
  const paths: string[] = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://127.0.0.1');
    paths.push(url.pathname);
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = new URLSearchParams(raw);
    assert.doesNotMatch(req.url!, /private|needle/);
    if (url.pathname === '/token') {
      assert.equal(req.method, 'POST');
      assert.equal(body.get('client_secret'), 'private-client');
      if (body.get('grant_type') === 'authorization_code') {
        assert.equal(createHash('sha256').update(body.get('code_verifier')!).digest('base64url'), challenge);
        assert.equal(body.get('code'), 'private-code');
      } else {
        assert.equal(body.get('refresh_token'), 'private-refresh');
        if (mode === 'revoked') return void res.writeHead(400).end(JSON.stringify({ error: 'invalid_grant' }));
      }
      res.end(JSON.stringify({
        access_token: 'private-access',
        refresh_token: 'private-refresh',
        expires_in: 3600,
        scope: mode === 'broad' ? `${scope} other` : scope,
      }));
    } else if (url.pathname === '/revoke') {
      assert.equal(body.get('token'), 'private-refresh');
      res.end();
    } else {
      assert.equal(url.pathname, '/calendar/v3/calendars/primary/events');
      assert.equal(req.method, 'GET');
      assert.equal(req.headers.authorization, 'Bearer private-access');
      if (mode === 'forbidden') return void res.writeHead(403).end('private-google-diagnostic');
      if (mode === 'unauthorized') return void res.writeHead(401).end('private-error');
      res.end(JSON.stringify({ items: [{ start: { dateTime: range.start }, end: { dateTime: range.end }, summary: 'Needle' }] }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const request: typeof fetch = (input, init) => {
    assert.equal(init?.redirect, 'error');
    if (mode === 'offline') throw new Error('private-network');
    const url = new URL(String(input));
    assert.equal(url.origin, url.pathname === '/token' || url.pathname === '/revoke'
      ? 'https://oauth2.googleapis.com'
      : 'https://www.googleapis.com');
    return fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${url.pathname}${url.search}`, init);
  };
  const google = calendarGoogle({ id: 'fixture', secret: 'private-client' }, store, request);
  const open = async (url: URL) => {
    const params = url.searchParams;
    assert.equal(url.origin, 'https://accounts.google.com');
    assert.doesNotMatch(url.href, /private/);
    assert.equal(params.get('scope'), scope);
    assert.equal(params.get('code_challenge_method'), 'S256');
    challenge = params.get('code_challenge')!;
    const callback = new URL(params.get('redirect_uri')!);
    assert.equal(callback.hostname, '127.0.0.1');
    callback.searchParams.set('state', mode === 'wrong' ? 'wrong' : params.get('state')!);
    callback.searchParams.set('code', 'private-code');
    await fetch(callback);
  };

  mode = 'wrong';
  await assert.rejects(google.connect(open));
  assert.deepEqual(paths, []);
  mode = 'broad';
  await assert.rejects(google.connect(open));
  assert.equal(await store.load(), undefined);

  mode = 'ok';
  await google.connect(open);
  (await store.load())!.expires = 0;
  const result = await readCalendarEvents(range, google.read);
  assert.equal(result.events[0]!.start, range.start);
  assert.equal(result.events[0]!.title, 'Needle');
  assert.deepEqual(paths.slice(-2), ['/token', '/calendar/v3/calendars/primary/events']);

  const root = tempFolder(t);
  const output: string[] = [];
  const run = (args: string[]) => calendarCommand(args, async () => 'private-client', open, request, (line) => output.push(line));
  await run(['status', root]);
  assert.deepEqual(JSON.parse(output.at(-1)!), { ok: true, connected: false });

  await run(['connect', root, 'fixture']);
  const folder = join(root, 'calendar');
  const file = join(folder, 'credentials.json');
  assert.equal(statSync(folder).mode & 0o777, 0o700);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  await run(['status', root]);
  assert.deepEqual(JSON.parse(output.at(-1)!), { ok: true, connected: true });

  await run(['read', root, range.start, range.end]);
  const readOut = JSON.parse(output.at(-1)!);
  assert.equal(readOut.ok, true);
  assert.equal(readOut.data.events[0].title, 'Needle');

  mode = 'offline';
  await run(['read', root, range.start, range.end]);
  assert.equal(JSON.parse(output.at(-1)!).code, 'unavailable');

  mode = 'forbidden';
  await run(['read', root, range.start, range.end]);
  assert.equal(JSON.parse(output.at(-1)!).code, 'setup_required');

  mode = 'unauthorized';
  const before = paths.length;
  await run(['read', root, range.start, range.end]);
  assert.equal(paths.length - before, 3);
  assert.equal(JSON.parse(output.at(-1)!).message, 'Reconnect Google Calendar.');
  assert.equal(existsSync(file), false);

  mode = 'ok';
  await run(['connect', root, 'fixture']);
  const creds = JSON.parse(readFileSync(file, 'utf8'));
  creds.grant.expires = 0;
  writeFileSync(file, JSON.stringify(creds), { mode: 0o600 });
  mode = 'revoked';
  await run(['read', root, range.start, range.end]);
  assert.equal(JSON.parse(output.at(-1)!).message, 'Reconnect Google Calendar.');
  assert.equal(existsSync(file), false);

  mode = 'ok';
  await run(['connect', root, 'fixture']);
  await run(['disconnect', root]);
  assert.equal(paths.at(-1), '/revoke');
  assert.equal(existsSync(file), false);
  assert.doesNotMatch(output.join(''), /private-/);
});

test('standalone Calendar CLI fails closed without saved credentials', (t) => {
  const dir = tempFolder(t);
  const status = spawnSync(process.execPath, ['src/calendar-cli.ts', 'status', dir], {
    encoding: 'utf8', env: { GOOGLE_ACCESS_TOKEN: 'private-placeholder' }, timeout: 3000,
  });
  assert.equal(status.status, 0);
  assert.deepEqual(JSON.parse(status.stdout.trim()), { ok: true, connected: false });

  const result = spawnSync(process.execPath, ['src/calendar-cli.ts', 'read', dir, range.start, range.end], {
    encoding: 'utf8', env: { GOOGLE_ACCESS_TOKEN: 'private-placeholder' }, timeout: 3000,
  });
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  assert.doesNotMatch(result.stdout, /private-placeholder/);
  assert.equal(JSON.parse(result.stdout.trim()).code, 'reconnect');
});

test('Calendar keeps a zero-duration event', async () => {
  const point = { dateTime: range.start };
  const data = await readCalendarEvents(range, async () => ({ items: [{ start: point, end: point, summary: 'Reminder' }, event] }));
  assert.deepEqual(data.events.map((item) => item.title), ['Reminder', 'Practice']);
  assert.equal(data.truncated, false);
});

test('Calendar skips malformed events and keeps the rest', async () => {
  const data = await readCalendarEvents(range, async () => ({ items: [{ ...event, end: { date: 'invalid' } }, event] }));
  assert.deepEqual(data.events.map((item) => item.title), ['Practice']);
  assert.equal(data.truncated, true);
});

test('Calendar refuses symlinked credential directories and files', (t) => {
  const root = tempFolder(t);
  const folder = join(root, 'calendar');
  const other = join(root, 'other');
  mkdirSync(other, { mode: 0o700 });
  symlinkSync(other, folder);
  const storage = calendarCredentials(root);
  assert.throws(() => storage.read());
  unlinkSync(folder);
  mkdirSync(folder, { mode: 0o700 });
  const target = join(other, 'target');
  writeFileSync(target, 'untouched', { mode: 0o600 });
  const file = join(folder, 'credentials.json');
  symlinkSync(target, file);
  assert.throws(() => storage.read());
  assert.throws(() => storage.write({ client: { id: 'a', secret: 'b' }, grant: { access: 'c', refresh: 'd', expires: 0 } }));
  storage.clear();
  assert.equal(readFileSync(target, 'utf8'), 'untouched');
});
