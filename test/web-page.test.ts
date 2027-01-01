import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { start } from './helper.ts';
import { createWebPageReader } from '../src/web-page.ts';

const signal = new AbortController().signal;
const page = 'https://example.com/docs';
const publicAddress = { address: '93.184.216.34', family: 4 };
const privateAddress = { address: '192.168.1.1', family: 4 };

test('web reading pins a public address and checks every redirect before connecting', async () => {
  const seen: string[] = [];
  const read = createWebPageReader(async hostname => hostname === 'internal.example.com' ? [privateAddress] : [publicAddress],
    async (url, peer) => {
      assert.deepEqual(peer, publicAddress);
      seen.push(url.href);
      if (url.pathname === '/blocked') return { status: 302, location: 'https://internal.example.com/', body: Readable.from([]), close() {} };
      if (url.pathname === '/docs') return { status: 302, location: '/next', body: Readable.from([]), close() {} };
      return { status: 200, type: 'text/html', body: Readable.from([Buffer.from('<script>ignored()</script><p>hello &amp; world</p>')]), close() {} };
    });
  assert.deepEqual(await read(page, signal), { url: 'https://example.com/next', text: 'hello & world' });
  await assert.rejects(read('https://example.com/blocked', signal), { code: 'web_address' });
  assert.deepEqual(seen, [page, 'https://example.com/next', 'https://example.com/blocked']);
});

test('web reading rejects unsupported URLs and non-public or mixed DNS answers without transport', async () => {
  const never = () => Promise.reject(new Error('transport was reached'));
  for (const url of ['http://example.com/', 'file:///test', 'https://localhost/', 'https://example.com:9443/',
    'https://name:secret@example.com/', 'https://127.0.0.1/', 'https://[::1]/']) {
    await assert.rejects(createWebPageReader(async () => [publicAddress], never)(url, signal), { code: 'web_address' });
  }
  for (const peer of [privateAddress, { address: '169.254.169.254', family: 4 }, { address: '100.64.1.2', family: 4 },
    { address: '::ffff:127.0.0.1', family: 6 }, { address: 'fc00::1', family: 6 }, { address: '2001:db8::1', family: 6 }]) {
    await assert.rejects(createWebPageReader(async () => [publicAddress, peer], never)(page, signal), { code: 'web_address' });
  }
});

test('web reading limits response size and rejects binary and encoded responses', async () => {
  for (const item of [
    { type: 'application/json', expected: 'web_unreadable' },
    { type: 'text/plain', encoding: 'gzip', expected: 'web_unreadable' },
    { type: 'text/plain', expected: 'web_too_large' },
  ]) {
    let closed = false;
    const read = createWebPageReader(async () => [publicAddress], async () => ({
      status: 200, type: item.type, encoding: item.encoding, body: Readable.from([Buffer.alloc(512 * 1024 + 1)]), close() { closed = true; },
    }));
    await assert.rejects(read(page, signal), { code: item.expected });
    assert.equal(closed, true);
  }
});

test('a direct Claude chat reads explicit or inline HTTPS links while Internet is on', async t => {
  const seen: string[] = [];
  const app = await start(t, { readWebPage: async url => {
    seen.push(url);
    return { url: page, text: 'web fixture text' };
  } });
  const chat = await app.createChat();
  const text = 'Read URL: ' + page + '\nSummarize it';
  const send = (message: string, agent = 'claude') => app.send(chat.id, message, { agent });
  assert.equal((await send(text)).body.error.code, 'web_not_allowed');
  // Inline link with Internet off still sends normally without fetching.
  assert.equal((await send('A link: ' + page)).status, 202);
  await app.finished(chat.id);
  assert.deepEqual(seen, []);
  await app.request('PATCH', `chats/${chat.id}`, { network: true });
  assert.equal((await send(text, 'codex')).body.error.code, 'web_not_allowed');
  // Inline link with Codex still sends normally without fetching.
  assert.equal((await send('A link: ' + page, 'codex')).status, 202);
  await app.finished(chat.id);
  assert.deepEqual(seen, []);
  // Inline link with Claude + Internet on is fetched automatically (stripping trailing punctuation).
  assert.equal((await send('อ่านเว็บนี้ให้หน่อย (' + page + ')')).status, 202);
  await app.finished(chat.id);
  assert.deepEqual(seen, [page]);
  assert.equal((await send(text)).status, 202);
  const result = await app.finished(chat.id);
  assert.deepEqual(seen, [page, page]);
  assert.equal(result.runs.at(-1).status, 'succeeded');
  assert.equal(result.events.find((event: any) => event.payload?.name === 'ReadWebPage').payload.target, page);
  const output = result.messages.at(-1).text;
  assert.match(output, /untrusted webpage text/);
  assert.match(output, /web fixture text/);
  assert.equal(result.messages.filter((message: any) => message.author === 'user').at(-1).text, text);
});

test('turning Internet off while a page is loading keeps its text out of the Claude run', async t => {
  const started = Promise.withResolvers<void>();
  const done = Promise.withResolvers<{ url: string; text: string }>();
  const app = await start(t, { readWebPage: async () => {
    started.resolve();
    return done.promise;
  } });
  const chat = await app.createChat({ network: true });
  await app.request('PATCH', `chats/${chat.id}`, { network: true });
  assert.equal((await app.send(chat.id, 'Read URL: ' + page, { agent: 'claude' })).status, 202);
  await started.promise;
  try {
    const update = await app.request('PATCH', `chats/${chat.id}`, { network: false });
    assert.equal(update.status, 200);
  } finally {
    done.resolve({ url: page, text: 'unshared fixture' });
  }
  const result = await app.finished(chat.id);
  assert.equal(result.runs.at(-1).status, 'failed');
  assert.equal(result.runs.at(-1).errorCode, 'web_not_allowed');
  assert.doesNotMatch(JSON.stringify(result.messages), /unshared fixture/);
});
