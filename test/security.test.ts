import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { request as rawRequest } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
// @ts-ignore: a plain browser module
import { renderText } from '../public/render.js';
import { injectPickerScript } from '../src/preview-picker.ts';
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
  for (const path of ['/', '/app.js', '/render.js', '/find.js', '/usage.js', '/figures.js', '/style.css']) {
    const response = await fetch(app.origin + path);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-security-policy')!, /default-src 'none'; script-src 'self';/);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('access-control-allow-origin'), null);
  }
  assert.equal((await fetch(`${app.origin}/../package.json`)).status, 401);
});

test('agent text is shown as text', () => {
  const doc = { createElement: (tag: string) => ({ tag, children: [] as any[], append(...nodes: any[]) { this.children.push(...nodes); } }) };
  const show = (node: any): string => (typeof node === 'string' ? node : `(${node.tag}${node.href ? ` ${node.href}` : ''} ${node.children.map(show).join('')})`);
  const render = (text: string) => renderText(text, doc).map(show).join('');
  const attack = '<img src=x onerror=alert(1)>';
  assert.equal(render(`${attack}\n\`\`\`html\n${attack}\n\`\`\`\n`), `(p ${attack})(pre (code ${attack}))`);
  assert.equal(render('[a](javascript:alert(1)) [b](data:text/html,x) ![c](https://x.test/c.png)'),
    '(p [a](javascript:alert(1)) [b](data:text/html,x) (a https://x.test/c.png c))'); // A picture could report that the chat was read.
  assert.equal(render('# หัวข้อ\n\nใช้**ตัวหนา**กับ`a*b*c`\n\n- หนึ่ง\n  1. ย่อย\n- สอง\n\n> อ้าง'),
    '(h3 หัวข้อ)(p ใช้(strong ตัวหนา)กับ(code a*b*c))(ul (li (p หนึ่ง)(ol (li (p ย่อย))))(li (p สอง)))(blockquote (p อ้าง))');
  assert.equal(render('| a | b |\n|---|---|\n| 1 | `x\\|y` |'), '(table (thead (tr (th a)(th b)))(tbody (tr (td 1)(td (code x|y)))))');
  const calloutNodes = renderText('> [!WARNING]\n> **ระวัง** `<script>`', doc);
  assert.equal(calloutNodes.length, 1);
  assert.equal(calloutNodes[0].className, 'callout callout-warning');
  assert.equal(show(calloutNodes[0]), '(blockquote (p Warning)(p (strong ระวัง) (code <script>)))');
  const inlineCallout = renderText('> [!TIP] กด `Enter` ได้เลย', doc);
  assert.equal(inlineCallout[0].className, 'callout callout-tip');
  assert.equal(show(inlineCallout[0]), '(blockquote (p Tip)(p กด (code Enter) ได้เลย))');
  for (const text of ['```\nยังไม่จบ', '**', '| a |', '- ', '>', `${'*a '.repeat(20_000)}`, '['.repeat(20_000), '> '.repeat(5000)]) render(text);
  const folder = new URL('../public/', import.meta.url);
  for (const file of readdirSync(folder).filter((name) => /\.\w+$/.test(name))) {
    assert.doesNotMatch(readFileSync(new URL(file, folder), 'utf8'), /innerHTML|outerHTML|insertAdjacentHTML|document\.write/, file);
  }
});

test('files are shown only from inside the workspace', async (t) => {
  const app = await start(t);
  const chat = await app.createChat();
  mkdirSync(join(chat.workspace, 'งาน'));
  mkdirSync(join(chat.workspace, '.git'));
  writeFileSync(join(app.root, 'secret.txt'), 'secret');
  writeFileSync(join(chat.workspace, '.git/config'), 'x');
  writeFileSync(join(chat.workspace, 'งาน/a.md'), '# สวัสดี');
  writeFileSync(join(chat.workspace, 'b.bin'), Buffer.from([0, 255]));
  writeFileSync(join(chat.workspace, 'page.html'), '<script>1</script>');
  symlinkSync(join(app.root, 'secret.txt'), join(chat.workspace, 'link.txt'));
  symlinkSync(app.root, join(chat.workspace, 'folder'));
  const get = (kind: string, path: string) => app.request('GET', `chats/${chat.id}/${kind}?path=${encodeURIComponent(path)}`);
  assert.deepEqual((await get('files', '')).body, { more: 0, entries: [{ name: 'งาน', folder: true, size: null }, { name: 'b.bin', folder: false, size: 2 }, { name: 'page.html', folder: false, size: 18 }] });
  assert.deepEqual((await get('file', 'งาน/a.md')).body, { text: '# สวัสดี' });
  assert.deepEqual((await get('file', 'b.bin')).body, { text: null });
  for (const path of ['../../secret.txt', 'งาน/../../../secret.txt', '/etc/hosts', '.git/config', '.GIT/config', 'งาน', 'none', '']) assert.equal((await get('file', path)).status, 404, path);
  for (const path of ['..', '.git', '/', 'folder', 'none']) assert.equal((await get('files', path)).status, 404, path);
  if (process.platform === 'darwin') for (const path of ['link.txt', 'folder/secret.txt']) assert.equal((await get('file', path)).status, 404, path); // Only macOS has O_NOFOLLOW_ANY.

  const page = await fetch(`${app.origin}/api/chats/${chat.id}/preview?path=page.html`, { headers: { cookie: app.cookie } });
  assert.equal(await page.text(), injectPickerScript('<script>1</script>'));
  const policy = page.headers.get('content-security-policy')!;
  assert.match(policy, /^sandbox allow-scripts; default-src 'none';/); // An origin of its own, and no network.
  assert.doesNotMatch(policy, /allow-same-origin|https?:|connect-src/);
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
