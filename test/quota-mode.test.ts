import assert from 'node:assert/strict';
import { test } from 'node:test';
import { start } from './helper.ts';

test('quotaMode defaults to manual, validates input, and persists switch/resume', async (t) => {
  const app = await start(t);
  let status = (await app.request('GET', 'status')).body;
  assert.equal(status.quotaMode, 'manual');

  const bad = await app.request('PATCH', 'settings', { quotaMode: 'auto' });
  assert.equal(bad.status, 400);

  status = (await app.request('PATCH', 'settings', { quotaMode: 'switch' })).body;
  assert.equal(status.quotaMode, 'switch');

  status = (await app.request('PATCH', 'settings', { quotaMode: 'resume' })).body;
  assert.equal(status.quotaMode, 'resume');

  status = (await app.request('GET', 'status')).body;
  assert.equal(status.quotaMode, 'resume');
});
