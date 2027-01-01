import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AgentModel } from '../src/agent.ts';
import { fakeCodex } from './fake-agent.ts';
import { start } from './helper.ts';

test('default models can be saved per scope (chat, coordinator, schedule) and per agent, and rejected when invalid', async (t) => {
  const app = await start(t);

  const initial = (await app.request('GET', 'status')).body.defaultModels;
  assert.deepEqual(initial, {
    chat: { claude: null, codex: null, gemini: null },
    coordinator: { claude: null, codex: null, gemini: null },
    schedule: { claude: null, codex: null, gemini: null },
  });

  // Save different defaults for each scope and agent.
  const updated = await app.request('PATCH', 'settings', {
    defaultModels: {
      chat: { claude: 'claude-opus-5-6', codex: 'gpt-5-codex', gemini: 'gemini-4-neon' },
      coordinator: { claude: 'claude-sonnet-5-5' },
      schedule: { codex: 'gpt-5-mini' },
    },
  });
  assert.equal(updated.status, 200);
  assert.deepEqual(updated.body.defaultModels, {
    chat: { claude: 'claude-opus-5-6', codex: 'gpt-5-codex', gemini: 'gemini-4-neon' },
    coordinator: { claude: 'claude-sonnet-5-5', codex: null, gemini: null },
    schedule: { claude: null, codex: 'gpt-5-mini', gemini: null },
  });

  // GET /api/settings returns the same saved defaults.
  const settings = (await app.request('GET', 'settings')).body;
  assert.deepEqual(settings.defaultModels, updated.body.defaultModels);

  // Clearing back to Auto with null or ''.
  const cleared = await app.request('PATCH', 'settings', {
    defaultModels: { chat: { claude: null, codex: '' } },
  });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.defaultModels.chat.claude, null);
  assert.equal(cleared.body.defaultModels.chat.codex, null);
  assert.equal(cleared.body.defaultModels.chat.gemini, 'gemini-4-neon');

  // Invalid scope, agent, or model name returns 400.
  for (const bad of [
    { defaultModels: {} },
    { defaultModels: { unknown: { claude: 'x' } } },
    { defaultModels: { chat: { unknown: 'x' } } },
    { defaultModels: { chat: { claude: 'bad model with spaces' } } },
    { defaultModels: { chat: { claude: 'a'.repeat(65) } } },
  ]) {
    const res = await app.request('PATCH', 'settings', bad);
    assert.equal(res.status, 400, JSON.stringify(bad));
  }
});

test('runner applies the right scope default model, respects explicit overrides, and falls back when a saved model is missing or locked', async (t) => {
  const seenModels: (string | null)[] = [];
  let offered: AgentModel[] = [
    { id: 'model-chat', family: 'Alpha', version: '1', about: '', efforts: [], standard: true, locked: false },
    { id: 'model-coord', family: 'Alpha', version: '2', about: '', efforts: [], standard: false, locked: false },
    { id: 'model-sched', family: 'Alpha', version: '3', about: '', efforts: [], standard: false, locked: false },
    { id: 'model-locked', family: 'Beta', version: '1', about: '', efforts: [], standard: false, locked: true },
  ];
  const spy = {
    ...fakeCodex,
    models: async () => offered,
    command: (opts: Parameters<typeof fakeCodex.command>[0]) => {
      seenModels.push(opts.model);
      return fakeCodex.command(opts);
    },
  };

  const app = await start(t, { agents: { claude: spy, codex: spy, gemini: spy } });
  await app.request('PATCH', 'settings', {
    defaultModels: {
      chat: { codex: 'model-chat' },
      coordinator: { codex: 'model-coord' },
      schedule: { codex: 'model-sched' },
    },
  });

  // 1. Normal chat with no explicit model uses `chat` default; explicit model overrides it.
  const chat = await app.createChat();
  await app.send(chat.id, 'normal default', { agent: 'codex' });
  await app.finished(chat.id);
  assert.equal(seenModels.at(-1), 'model-chat');

  await app.send(chat.id, 'explicit override', { agent: 'codex', model: 'model-coord' });
  await app.finished(chat.id);
  assert.equal(seenModels.at(-1), 'model-coord');

  // 2. Coordinator chat uses `coordinator` default.
  const project = (await app.request('POST', 'projects', { name: 'P', workspace: chat.workspace })).body.project;
  const coord = (await app.request('POST', `projects/${project.id}/coordinator`)).body.chat;
  await app.send(coord.id, 'coord default', { agent: 'codex' });
  await app.finished(coord.id);
  assert.equal(seenModels.at(-1), 'model-coord');

  // 3. Scheduled task with no explicit model uses `schedule` default.
  const sched = (await app.request('POST', 'schedules', {
    name: 'Daily', text: 'run check', agent: 'codex', workspace: chat.workspace, days: 127, minuteOfDay: 600,
  })).body.schedule;
  const ran = await app.request('POST', `schedules/${sched.id}/run`);
  assert.equal(ran.status, 202);
  await app.finished(ran.body.chatId);
  assert.equal(seenModels.at(-1), 'model-sched');

  // 4. Saved default that is locked or no longer offered falls back cleanly to null (CLI default).
  await app.request('PATCH', 'settings', { defaultModels: { chat: { codex: 'model-locked' } } });
  await app.send(chat.id, 'locked fallback', { agent: 'codex' });
  await app.finished(chat.id);
  assert.equal(seenModels.at(-1), null);

  await app.request('PATCH', 'settings', { defaultModels: { chat: { codex: 'removed-model' } } });
  await app.send(chat.id, 'removed fallback', { agent: 'codex' });
  await app.finished(chat.id);
  assert.equal(seenModels.at(-1), null);
});
