import assert from 'node:assert/strict';
import { test } from 'node:test';
import { start } from './helper.ts';

test('POST /api/chats/:id/review runs with the explicitly chosen reviewer agent', async (t) => {
  const app = await start(t);
  const chat = await app.createChat();
  assert.equal((await app.send(chat.id, 'initial', { agent: 'codex' })).status, 202);
  await app.finished(chat.id);

  assert.equal((await app.request('POST', `chats/${chat.id}/review`, { agent: 'claude' })).status, 202);
  const state = await app.finished(chat.id);
  const reviewRun = state.runs.at(-1);
  assert.equal(reviewRun.kind, 'review');
  assert.equal(reviewRun.agent, 'claude');
  assert.equal(reviewRun.status, 'succeeded');
});
