import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('toast popup uses top-layer manual popover and dialogs close on backdrop click', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  const appJs = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

  assert.match(html, /<div id="toast" popover="manual" role="status" aria-live="polite"><\/div>/);
  assert.match(css, /#toast:popover-open/);
  assert.match(css, /pointer-events:\s*none/);
  assert.match(appJs, /function showToast\(/);
  assert.match(appJs, /document\.querySelectorAll\('dialog'\)/);
  assert.match(appJs, /showToast\('Kairotic Day connected'\)/);
  assert.match(appJs, /showToast\('Saved'\)/);
  assert.match(appJs, /showToast\('Copied'\)/);
  assert.match(appJs, /showToast\('Default model saved'\)/);
  assert.doesNotMatch(appJs, /\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/);
});
