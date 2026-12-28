import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync } from 'node:fs';
import { request as rawRequest } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
// @ts-ignore: a plain browser module
import { renderText } from '../public/render.js';
import { checkWorkspace, defaultForbidden } from '../src/workspace.ts';
import { start, tempFolder } from './helper.ts';

test('requests from elsewhere are refused', async (t) => {
  const app = await start(t);
  const code = async (method: string, headers: Record<string, string>) => {
    const { status, body } = await app.request(method, 'chats', method === 'POST' ? {} : undefined, headers);
    return [status, body.error?.code];
  };
  assert.deepEqual(await code('GET', { cookie: '' }), [401, 'no_session']);
  assert.deepEqual(await code('GET', { cookie: `${app.cookie}x` }), [401, 'no_session']);
  assert.deepEqual(await code('POST', { origin: 'https://example.com' }), [403, 'bad_origin']);
  assert.deepEqual(await code('POST', { origin: 'null' }), [403, 'bad_origin']);

  const status = await new Promise((resolve) => {
    rawRequest({ port: app.server.port, host: '127.0.0.1', path: '/', headers: { host: `evil.test:${app.server.port}` } },
      (res) => { res.resume(); resolve(res.statusCode); }).end();
  });
  assert.equal(status, 403);
});

test('a login token works once and then expires', async (t) => {
  const app = await start(t);
  const cookieFrom = async (url: string) => (await fetch(url, { redirect: 'manual' })).headers.get('set-cookie');
  const url = app.server.loginUrl();
  assert.match((await cookieFrom(url))!, /HttpOnly; SameSite=Strict/);
  assert.equal(await cookieFrom(url), null);
  assert.equal(await cookieFrom(`${app.origin}/login?t=guess`), null);

  const late = app.server.loginUrl();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 61_000 });
  assert.equal(await cookieFrom(late), null);
});

test('pages carry security headers and need no session', async (t) => {
  const app = await start(t);
  for (const path of ['/', '/app.js', '/render.js', '/style.css']) {
    const response = await fetch(app.origin + path);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-security-policy')!, /default-src 'none'; script-src 'self';/);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('access-control-allow-origin'), null);
  }
  assert.equal((await fetch(`${app.origin}/../package.json`)).status, 401);
});

test('agent text is shown as text', () => {
  const doc = { createElement: (tag: string) => ({ tag, textContent: '' }) };
  const attack = '<img src=x onerror=alert(1)>';
  assert.deepEqual(renderText(`${attack}\n\`\`\`html\n${attack}\n\`\`\`\n`, doc), [
    { tag: 'p', textContent: attack }, { tag: 'pre', textContent: attack },
  ]);
  const folder = new URL('../public/', import.meta.url);
  for (const file of readdirSync(folder)) {
    assert.doesNotMatch(readFileSync(new URL(file, folder), 'utf8'), /innerHTML|outerHTML|insertAdjacentHTML|document\.write/, file);
  }
});

test('large and broken requests are refused', async (t) => {
  const app = await start(t);
  const chat = await app.createChat();
  assert.equal((await app.send(chat.id, 'x'.repeat(200_001))).status, 413);
  assert.equal((await app.request('POST', 'chats', [])).status, 400);
  assert.equal((await app.request('GET', 'events?after=-1')).status, 400);
  assert.equal((await app.request('GET', 'nothing')).status, 404);
});

test('data is readable only by its owner', async (t) => {
  const app = await start(t);
  assert.equal(statSync(app.options.dataDir).mode & 0o777, 0o700);
  assert.equal(statSync(join(app.options.dataDir, 'samut.sqlite')).mode & 0o777, 0o600);
});

test('the real list of forbidden folders', (t) => {
  const root = tempFolder(t);
  const home = homedir();
  const rules = { home, dataDir: join(root, 'data'), workspacesDir: join(root, 'workspaces'), forbidden: defaultForbidden(home) };
  const link = join(root, 'link');
  symlinkSync('/usr/bin', link);
  for (const path of ['/', '/Users', home, home.toUpperCase(), join(home, 'Library'), join(home, 'library/Caches'), '/System/Library',
    '/system', '/Library', '/usr', '/usr/lib', '/bin', '/sbin', '/etc', '/tmp', '/private/var', '/Applications', link]) {
    assert.throws(() => checkWorkspace(path, rules), { code: 'invalid_workspace' }, path);
  }
});

test('private folders are refused and cloud folders are allowed', async (t) => {
  const root = tempFolder(t);
  const home = join(root, 'home');
  const app = await start(t, { home, forbidden: [join(home, 'Library')], dataDir: join(home, 'Samut data'), workspacesDir: join(home, 'Samut') });
  const make = (path: string) => { mkdirSync(join(home, path), { recursive: true }); return join(home, path); };
  const code = async (workspace: string) => {
    const { status, body } = await app.request('POST', 'chats', { workspace });
    return status === 201 ? 'ok' : body.error.code;
  };
  symlinkSync(make('.ssh/keys'), join(home, 'innocent'));
  const refused = [home, root, make('.ssh'), make('.ssh/keys'), join(home, 'innocent'), join(home, '.SSH'), make('Library/Caches'),
    make('Library/CloudStorage'), make('Library/CloudStorage/GoogleDrive'), make('Samut'), join(home, 'Samut data'),
    make('Samut data/runs'), make('a"b/c'), join(home, 'missing'), 'relative/path', `${home}/a\nb`];
  for (const path of refused) assert.equal(await code(path), 'invalid_workspace', path);
  for (const path of [make('งาน เรียน'), make('Library/CloudStorage/GoogleDrive/My Drive/Project')]) assert.equal(await code(path), 'ok', path);
});

test('a workspace replaced by a link stops the run, and a missing one can be changed', async (t) => {
  const app = await start(t);
  const folder = join(app.root, 'work');
  const other = join(app.root, 'other');
  mkdirSync(folder);
  mkdirSync(other);
  const chat = await app.createChat({ workspace: folder });
  await app.send(chat.id, 'hello');
  await app.finished(chat.id);
  assert.equal((await app.request('PATCH', `chats/${chat.id}`, { workspace: other })).status, 400);

  renameSync(folder, `${folder}-moved`);
  assert.equal((await app.send(chat.id, 'again')).body.error.code, 'workspace_missing');
  symlinkSync(app.options.dataDir, folder);
  assert.equal((await app.send(chat.id, 'again')).body.error.code, 'invalid_workspace');
  assert.equal((await app.request('GET', `chats/${chat.id}`)).body.runs.length, 1);
});

test('chats that share a folder cannot run together', async (t) => {
  const app = await start(t);
  const folder = join(app.root, 'work');
  mkdirSync(join(folder, 'inner'), { recursive: true });
  const [outer, inner, apart] = [await app.createChat({ workspace: folder }), await app.createChat({ workspace: join(folder, 'inner') }), await app.createChat()];
  const { body: { runId } } = await app.send(outer.id, '[slow]');
  const busy = await app.send(inner.id, 'hello');
  assert.deepEqual([busy.status, busy.body.error.code], [409, 'workspace_busy']);
  assert.deepEqual((await app.request('GET', `chats/${inner.id}`)).body.messages, []);
  assert.equal((await app.send(apart.id, 'hello')).status, 202);
  await app.request('POST', `runs/${runId}/stop`);
  await app.finished(outer.id);
  assert.equal((await app.send(inner.id, 'hello')).status, 202);
});
