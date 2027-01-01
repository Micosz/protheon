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
});
