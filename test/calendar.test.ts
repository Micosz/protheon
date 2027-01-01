import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { calendarCommand, calendarCredentials } from '../src/calendar-cli.ts';
import { tempFolder } from './helper.ts';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { calendarGoogle, type CalendarStore } from '../src/calendar-google.ts';
import { calendarMcp, type ReadPage } from '../src/calendar-mcp.ts';

const range = { start: '2027-01-02T00:00:00+07:00', end: '2027-01-03T00:00:00+07:00' };
const event = { start: { date: '2027-01-02' }, end: { date: '2027-01-03' }, summary: 'Practice' };

async function call(read: ReadPage, args: object = range, name = 'list_events') {
  const messages = [
    { method: 'initialize' }, { method: 'tools/list' }, { method: 'tools/call', params: { name, arguments: args } },
  ].map((message, id) => JSON.stringify({ jsonrpc: '2.0', id, ...message }) + '\n');
  const replies: string[] = [];
  await calendarMcp(Readable.from(messages), line => replies.push(line), read);
  assert.deepEqual(JSON.parse(replies[1]!).result.tools.map((t: { name: string }) => t.name), ['list_events']);
  return JSON.parse(replies[2]!);
}

test('Calendar refuses other tools, calendar IDs and invalid ranges before reading', async () => {
  let reads = 0;
  const read = async () => { reads++; return {}; };
  assert.equal((await call(read, range, 'delete_event')).error.code, -32602);
  for (const extra of [{ calendarId: 'other' }, { query: 'a'.repeat(101) }, { end: range.start },
    { end: '2027-02-30T00:00:00Z' }, { end: '2027-04-01T00:00:00Z' }, { end: '2027-01-03T00:00:00' }]) {
    assert.equal((await call(read, { ...range, ...extra })).result.isError, true);
  }
  assert.equal(reads, 0);
});

test('Calendar searches locally, preserves all-day dates and returns only bounded fields', async () => {
  const response = await call(async params => {
    assert.equal(params.get('timeMin'), '2027-01-01T17:00:00.000Z');
    assert.equal(params.get('timeZone'), Intl.DateTimeFormat().resolvedOptions().timeZone);
    assert.equal(params.has('q'), false);
    if (!params.has('pageToken')) return { items: [event], nextPageToken: 'next' };
    return { items: Array(21).fill({ ...event, summary: 'Meeting'.repeat(40), location: 'a'.repeat(201),
      description: '<b>Example</b>'.repeat(100), attendees: ['hidden'] }) };
  }, { ...range, query: 'meeting' });
  const data = JSON.parse(response.result.content[0].text);
  assert.equal(data.events.length, 20);
  assert.equal(data.truncated, true);
  assert.ok(Number.isFinite(Date.parse(data.now)));
  assert.equal(data.timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  const first = data.events[0];
  assert.equal(first.allDay, true);
  assert.equal(first.start, event.start.date);
  assert.equal(first.end, event.end.date);
  assert.equal(first.title.length, 200);
  assert.equal(first.location.length, 200);
  assert.equal(first.description.length, 500);
  assert.doesNotMatch(JSON.stringify(data), /hidden|<b>/);
});

test('Calendar bounds bytes and pages even when no search results match', async () => {
  const result = await call(async () => ({ items: Array(20).fill({ ...event, description: '🌸'.repeat(500) }) }));
  const text = result.result.content[0].text;
  assert.ok(Buffer.byteLength(text) <= 32768);
  assert.ok(JSON.parse(text).truncated);
  let pages = 0;
  const partial = await call(async () => ({ nextPageToken: String(++pages) }), { ...range, query: 'nothing' });
  assert.equal(pages, 4);
  assert.equal(JSON.parse(partial.result.content[0].text).truncated, true);
});

test('Calendar uses PKCE, refreshes once and forgets revoked access without echoing secrets', async t => {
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
      res.end(JSON.stringify({ access_token: 'private-access', refresh_token: 'private-refresh', expires_in: 3600,
        scope: mode === 'broad' ? scope + ' other' : scope }));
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
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const google = calendarGoogle({ id: 'fixture', secret: 'private-client' }, store, (input, init) => {
    assert.equal(init?.redirect, 'error');
    if (mode === 'offline') throw new Error('private-network');
    const url = new URL(String(input));
    assert.equal(url.origin, url.pathname === '/token' || url.pathname === '/revoke' ?
      'https://oauth2.googleapis.com' : 'https://www.googleapis.com');
    return fetch('http://127.0.0.1:' + (server.address() as AddressInfo).port + url.pathname + url.search, init);
  });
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
  const result = await call(google.read, { ...range, query: 'needle' });
  assert.equal(JSON.parse(result.result.content[0].text).events[0].start, range.start);
  assert.deepEqual(paths.slice(-2), ['/token', '/calendar/v3/calendars/primary/events']);
  mode = 'offline';
  const offline = await call(google.read);
  assert.equal(offline.result.isError, true);
  assert.doesNotMatch(JSON.stringify(offline), /private/);
  mode = 'forbidden';
  const forbidden = await call(google.read);
  assert.match(forbidden.result.content[0].text, /Calendar API is enabled/);
  assert.doesNotMatch(JSON.stringify(forbidden), /private/);
  mode = 'unauthorized';
  const before = paths.length;
  const denied = await call(google.read);
  assert.equal(paths.length - before, 3);
  assert.equal(denied.result.content[0].text, 'Reconnect Google Calendar.');
  assert.equal(await store.load(), undefined);
  mode = 'revoked';
  await google.connect(open);
  (await store.load())!.expires = 0;
  const count = paths.length;
  assert.equal((await call(google.read)).result.content[0].text, 'Reconnect Google Calendar.');
  assert.equal(paths.length, count + 1);
  assert.equal(await store.load(), undefined);
  mode = 'ok';
  await google.connect(open);
  await google.disconnect();
  assert.equal(paths.at(-1), '/revoke');
  assert.equal(await store.load(), undefined);

  const root = tempFolder(t);
  const output: string[] = [];
  const request: typeof fetch = (input, init) => {
    const url = new URL(String(input));
    return fetch('http://127.0.0.1:' + (server.address() as AddressInfo).port + url.pathname + url.search, init);
  };
  const run = (args: string[], input: string[] = []) => calendarCommand(args, async () => 'private-client',
    open, request, Readable.from(input), line => output.push(line));
  await run(['connect', root, 'fixture']);
  const folder = join(root, 'calendar');
  const file = join(folder, 'credentials.json');
  assert.equal(statSync(folder).mode & 0o777, 0o700);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  await run(['serve', root], [
    '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n',
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_events', arguments: range } }) + '\n',
  ]);
  assert.match(output[1]!, /Needle/);
  assert.doesNotMatch(output.join(''), /private-/);
  await run(['disconnect', root]);
  assert.equal(paths.at(-1), '/revoke');
  assert.equal(existsSync(file), false);
});

test('standalone Calendar MCP fails closed without saved credentials', t => {
  const input = [
    { method: 'initialize' },
    { method: 'tools/call', params: { name: 'list_events', arguments: range } },
  ].map((message, id) => JSON.stringify({ jsonrpc: '2.0', id, ...message }) + '\n').join('');
  const result = spawnSync(process.execPath, ['src/calendar-cli.ts', 'serve', tempFolder(t)], {
    input, encoding: 'utf8', env: { GOOGLE_ACCESS_TOKEN: 'private-placeholder' }, timeout: 3000,
  });
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  assert.doesNotMatch(result.stdout, /private-placeholder/);
  assert.equal(JSON.parse(result.stdout.split('\n')[1]!).result.isError, true);
});

test('Calendar keeps a zero-duration event', async () => {
  const point = { dateTime: range.start };
  const response = await call(async () => ({ items: [{ start: point, end: point, summary: 'Reminder' }, event] }));
  const data = JSON.parse(response.result.content[0].text);
  assert.deepEqual(data.events.map((item: { title: string }) => item.title), ['Reminder', 'Practice']);
  assert.equal(data.truncated, false);
});

test('Calendar skips malformed events and keeps the rest', async () => {
  const response = await call(async () => ({ items: [{ ...event, end: { date: 'invalid' } }, event] }));
  const data = JSON.parse(response.result.content[0].text);
  assert.deepEqual(data.events.map((item: { title: string }) => item.title), ['Practice']);
  assert.equal(data.truncated, true);
});

test('Calendar refuses symlinked credential directories and files', t => {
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
