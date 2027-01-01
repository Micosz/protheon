import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { start } from './helper.ts';

test('pane.js is served and uses no global DOM IDs, innerHTML, or its own EventSource', async (t) => {
  const app = await start(t);
  const res = await fetch(`${app.origin}/pane.js`, { headers: { cookie: app.cookie } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /^text\/javascript/);
  const body = await res.text();
  assert.match(body, /export function createPane\(/);
  assert.doesNotMatch(body, /document\.getElementById/);
  assert.doesNotMatch(body, /\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/);
  assert.doesNotMatch(body, /new EventSource\(/);
});

test('app.js keeps a single page-level EventSource and pane-template has no hardcoded IDs', () => {
  const appJs = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

  const eventSources = appJs.match(/new EventSource\(/g) ?? [];
  assert.equal(eventSources.length, 1);

  const templateMatch = html.match(/<template id="pane-template">([\s\S]*?)<\/template>/);
  assert.ok(templateMatch, 'pane-template must exist in public/index.html');
  const templateBody = templateMatch[1];
  assert.doesNotMatch(templateBody, /(?<!data-)\bid="/, 'pane-template must use data-id instead of hardcoded id');

  // Every data-for / data-controls / data-describedby / data-labelledby / data-popovertarget in the template
  // must match a data-id inside the same template so suffixed per-pane references stay valid.
  const dataIds = new Set([...templateBody.matchAll(/\bdata-id="([^"]+)"/g)].map((m) => m[1]));
  assert.ok(dataIds.size > 0);
  for (const attr of ['data-for', 'data-controls', 'data-describedby', 'data-labelledby', 'data-popovertarget']) {
    for (const match of templateBody.matchAll(new RegExp(`\\b${attr}="([^"]+)"`, 'g'))) {
      assert.ok(dataIds.has(match[1]), `${attr}="${match[1]}" has no matching data-id in pane-template`);
    }
  }

  // Native menu proxy IDs required by app/main.swift stay present once outside the template.
  const outsideTemplate = html.replace(templateMatch[0], '');
  for (const id of ['title', 'toggle-files', 'open-find', 'new-chat', 'open-settings', 'open-search', 'toggle-nav']) {
    const hits = outsideTemplate.match(new RegExp(`\\bid="${id}"`, 'g')) ?? [];
    assert.equal(hits.length, 1, `expected exactly one #${id} outside pane-template`);
  }

  // Split-view wiring (#86): 420px minimum width, hash parsing, keyboard splitter, Open beside, and hidden-pane figure pause.
  assert.match(appJs, /const MIN_PANE_WIDTH = 420/);
  assert.match(appJs, /function parseHashChats\(/);
  assert.match(appJs, /role: 'separator'/);
  assert.match(appJs, /ArrowLeft/);
  assert.match(appJs, /Open beside/);
  const figuresJs = readFileSync(new URL('../public/figures.js', import.meta.url), 'utf8');
  assert.match(figuresJs, /offsetParent === null/);
});

test('two chats in different folders stream [slow] concurrently over one /api/events stream and stop independently', async (t) => {
  const app = await start(t);
  const a = await app.createChat({ title: 'Left chat' });
  const b = await app.createChat({ title: 'Right chat' });

  // Open a single /api/events stream and collect events for both chats.
  const controller = new AbortController();
  t.after(() => controller.abort());
  const sse = await fetch(`${app.origin}/api/events`, { headers: { cookie: app.cookie }, signal: controller.signal });
  assert.equal(sse.status, 200);
  const seenByChat = new Map<string, string[]>();
  const reader = sse.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const pump = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const parts = buf.split('\n\n');
        buf = parts.pop() ?? '';
        for (const chunk of parts) {
          for (const line of chunk.split('\n')) {
            if (!line.startsWith('data:')) continue;
            const ev = JSON.parse(line.slice(5).trim());
            if (ev.chatId) seenByChat.set(ev.chatId, [...(seenByChat.get(ev.chatId) ?? []), ev.type]);
          }
        }
      }
    } catch {
      // Aborted at test end.
    }
  })();

  await Promise.all([
    app.send(a.id, 'claude', '[stubborn] left message'),
    app.send(b.id, 'codex', '[slow] right message'),
  ]);

  // Wait until both chats are actively running at the same time, then stop only the left chat.
  const leftRunning = await app.until(a.id, (d) => d.runs.at(-1)?.status === 'running');
  await app.until(b.id, (d) => d.runs.at(-1)?.status === 'running');
  await app.request('POST', `runs/${leftRunning.runs.at(-1).id}/stop`);

  const leftDone = await app.finished(a.id);
  const rightDone = await app.finished(b.id);
  assert.equal(leftDone.runs.at(-1).status, 'stopped');
  assert.equal(rightDone.runs.at(-1).status, 'succeeded');
  assert.ok((seenByChat.get(a.id) ?? []).includes('status'));
  assert.ok((seenByChat.get(b.id) ?? []).includes('status'));

  controller.abort();
  await pump;
});
