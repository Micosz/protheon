import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sumUsage, usageOfRuns } from '../public/usage.js';
import { start } from './helper.ts';

const run = (id: string, agent: string, status = 'succeeded', kind = 'chat') => ({ id, agent, status, kind });
const usage = (runId: string, inputTokens: number, cachedInputTokens: number, outputTokens: number) => ({ type: 'usage', runId, payload: { inputTokens, cachedInputTokens, outputTokens } });
const tokens = (inputTokens: number, cachedInputTokens: number, outputTokens: number) => ({ inputTokens, cachedInputTokens, outputTokens });

test('usage is added up for each agent, and runs without it are counted', () => {
  const runs = [run('a', 'claude'), run('b', 'codex'), run('c', 'claude', 'failed'), run('d', 'gemini'), run('e', 'claude', 'succeeded', 'review'), run('f', 'claude', 'running')];
  const used = usageOfRuns(runs, [usage('a', 100, 60, 5), usage('b', 10, 5, 3), usage('e', 200, 0, 7), usage('f', 999, 999, 999)]);
  assert.deepEqual(sumUsage(runs, used), {
    agents: [{ agent: 'claude', used: tokens(300, 60, 12) }, { agent: 'codex', used: tokens(10, 5, 3) }, { agent: 'gemini', used: null }],
    total: tokens(310, 65, 15),
    missing: 2,
  });
  assert.deepEqual(sumUsage([run('f', 'claude', 'running')], new Map()), { agents: [], total: null, missing: 0 });
});

test('the running total of a Codex session is not counted twice', () => {
  const runs = [run('a', 'codex'), run('b', 'claude'), run('c', 'codex'), run('r', 'codex', 'succeeded', 'review'), run('d', 'codex'), run('x', 'codex', 'failed'), run('e', 'codex'), run('g', 'codex')];
  const used = usageOfRuns(runs, [usage('a', 100, 10, 5), usage('b', 1000, 0, 1), usage('c', 250, 60, 9), usage('r', 400, 0, 2), usage('d', 300, 90, 10), usage('e', 900, 0, 4), usage('g', 50, 0, 1)]);
  assert.deepEqual([...used], [
    ['a', tokens(100, 10, 5)], ['b', tokens(1000, 0, 1)], ['c', tokens(150, 50, 4)], ['r', tokens(400, 0, 2)], ['d', tokens(50, 30, 1)],
    ['e', tokens(900, 0, 4)], // The failed run closed the session.
    ['g', tokens(50, 0, 1)], // Less than before, so this session is new.
  ]);
});

test('an edited message starts a new Codex session, and what it replaced still counts', () => {
  const at = (id: string, replacedAt: number | null) => ({ ...run(id, 'codex'), replacedAt });
  // b and c were replaced by d, and then a to d by e.
  const runs = [at('a', 2), at('b', 1), at('c', 1), at('d', 2), at('e', null), at('f', null)];
  const used = usageOfRuns(runs, [usage('a', 10, 0, 1), usage('b', 30, 0, 2), usage('c', 60, 0, 3), usage('d', 70, 0, 4), usage('e', 80, 0, 5), usage('f', 95, 0, 6)]);
  assert.deepEqual([...used].map(([id, { inputTokens }]) => [id, inputTokens]), [['a', 10], ['b', 20], ['c', 30], ['d', 70], ['e', 80], ['f', 15]]);
});

test('a chat gives the usage of every run', async (t) => {
  const app = await start(t);
  const chat = await app.createChat();
  await app.send(chat.id, 'one');
  await app.finished(chat.id);
  await app.send(chat.id, 'two', { agent: 'claude' });
  const { runs, events } = await app.finished(chat.id);
  assert.deepEqual(events.filter((event: any) => event.type === 'usage').map((event: any) => [event.runId, event.payload]),
    runs.map((run: any) => [run.id, tokens(10, 5, 3)]));
});
