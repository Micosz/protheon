import assert from 'node:assert/strict';
import { test } from 'node:test';
import { start } from './helper.ts';

test('a review reads the chat, belongs to it, and changes no session', async (t) => {
  const app = await start(t);
  const chat = await app.createChat();
  const review = (agent: string) => app.request('POST', `chats/${chat.id}/review`, { agent });
  assert.equal((await review('claude')).status, 400);

  await app.send(chat.id, '[inspect]');
  await app.finished(chat.id);
  assert.equal((await review('claude')).status, 202);
  const data = await app.finished(chat.id);
  const { kind, author, text } = data.messages.at(-1);
  assert.deepEqual([data.messages.length, kind, author, data.runs[1].kind], [3, 'review', 'claude', 'review']);
  assert.match(text, /"seq":1,[^]*"seq":2,[^]*Review the latest assistant answer/);
  assert.ok(!data.events.some((e: any) => e.type === 'files' && e.runId === data.runs[1].id));

  const prompt = async (agent: string) => {
    await app.send(chat.id, '[inspect]', { agent });
    return JSON.parse((await app.finished(chat.id)).messages.at(-1).text);
  };
  const codex = await prompt('codex'); // Its session is still there, and the review is new to it.
  assert.ok(codex.args.includes('resume'));
  assert.deepEqual([...codex.prompt.matchAll(/^\{"seq":(\d+),"author":"claude","kind":"review"/gm)].map((m) => m[1]), ['3']);
  assert.ok(!codex.prompt.includes('"seq":2,'));
  const claude = await prompt('claude'); // The review did not count as Claude having seen the chat.
  assert.ok(!claude.args.includes('resume'));
  assert.ok(claude.prompt.includes('"seq":1,') && claude.prompt.includes('"kind":"review"'));
});
