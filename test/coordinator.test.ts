import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseCoordinatorTasks } from '../src/coordinator.ts';
import { fakeCodex } from './fake-agent.ts';
import { start } from './helper.ts';

test('parseCoordinatorTasks validates proposals and falls back to plain text when malformed', () => {
  const ok = parseCoordinatorTasks('Plan:\n\n```protheon-tasks\n[{"title":"A","prompt":"Do A"},{"title":"B","prompt":"Do B","agent":"codex"}]\n```', 'claude');
  assert.equal(ok.text, 'Plan:');
  assert.deepEqual(ok.tasks, [
    { title: 'A', prompt: 'Do A', agent: 'claude' },
    { title: 'B', prompt: 'Do B', agent: 'codex' },
  ]);

  const fenced = parseCoordinatorTasks('Plan:\n```protheon-tasks\n[{"title":"A","prompt":"Add ```js\\nx\\n``` to it"}]\n```\nDone.', 'claude');
  assert.deepEqual(fenced, { text: 'Plan:\nDone.', tasks: [{ title: 'A', prompt: 'Add ```js\nx\n``` to it', agent: 'claude' }] });

  const badJson = 'Answer:\n```protheon-tasks\n{broken\n```';
  assert.deepEqual(parseCoordinatorTasks(badJson, 'claude'), { text: badJson, tasks: [] });

  const badAgent = 'Answer:\n```protheon-tasks\n[{"title":"A","prompt":"Do A","agent":"evil"}]\n```';
  assert.deepEqual(parseCoordinatorTasks(badAgent, 'claude'), { text: badAgent, tasks: [] });

  const plain = 'Just a direct answer.';
  assert.deepEqual(parseCoordinatorTasks(plain, 'claude'), { text: plain, tasks: [] });
});

test('project coordinator chat proposes editable sub-tasks, stays read-only, and answers while a sub-task runs', async (t) => {
  const seenReadOnly: boolean[] = [];
  const spyAgent = {
    ...fakeCodex,
    command: (opts: Parameters<typeof fakeCodex.command>[0]) => {
      seenReadOnly.push(Boolean(opts.readOnly));
      return fakeCodex.command(opts);
    },
  };
  const app = await start(t, { agents: { claude: spyAgent, codex: spyAgent } });
  const folder = join(app.root, 'work');
  mkdirSync(folder);
  const { body: { project } } = await app.request('POST', 'projects', {
    name: 'Website', workspace: folder, instructions: 'Write concise answers.', agent: 'claude',
  });
  const existing = await app.createChat({ title: 'Existing chat', projectId: project.id });

  // One coordinator chat per project; calling twice returns the same chat and leaves existing chats intact.
  const first = await app.request('POST', `projects/${project.id}/coordinator`);
  assert.equal(first.status, 201);
  assert.equal(first.body.chat.role, 'coordinator');
  const second = await app.request('POST', `projects/${project.id}/coordinator`);
  assert.equal(second.status, 200);
  assert.equal(second.body.chat.id, first.body.chat.id);
  const coordId = first.body.chat.id as string;
  const allChats = (await app.request('GET', 'chats')).body.chats;
  assert.ok(allChats.some((c: any) => c.id === existing.id));

  const elsewhere = (await app.request('POST', 'projects', { name: 'Other' })).body.project;
  assert.equal((await app.request('PATCH', `chats/${coordId}`, { projectId: elsewhere.id })).status, 400);
  assert.equal((await app.request('PATCH', `chats/${coordId}`, { projectId: null })).status, 400);

  // Short question answers directly without creating proposals, and runs read-only.
  await app.send(coordId, '[inspect]', { agent: 'claude' });
  const inspected = await app.finished(coordId);
  assert.equal(inspected.proposals.length, 0);
  assert.equal(seenReadOnly.at(-1), true);

  // Malformed task block shows as plain text and creates no proposals.
  await app.send(coordId, '[propose-bad]', { agent: 'claude' });
  const bad = await app.finished(coordId);
  assert.equal(bad.proposals.length, 0);
  assert.ok(bad.messages.at(-1).text.includes('{not valid json'));

  // Valid proposal creates 2 cards: first inherits project default (claude), second uses explicit codex.
  await app.send(coordId, '[propose]', { agent: 'claude' });
  const proposed = await app.finished(coordId);
  assert.equal(proposed.proposals.length, 2);
  assert.equal(proposed.proposals[0].title, 'Fix export button');
  assert.equal(proposed.proposals[0].agent, 'claude');
  assert.equal(proposed.proposals[1].agent, 'codex');

  // Edit proposal before starting.
  const edited = await app.request('PATCH', `proposals/${proposed.proposals[0].id}`, {
    title: 'Slow export fix', prompt: '[slow] update export button', agent: 'codex',
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.proposal.title, 'Slow export fix');
  assert.equal(edited.body.proposal.agent, 'codex');

  // Start proposal 1 (slow) and proposal 2 (inspect): both share project folder & instructions, network off, and queue on folder.
  const started1 = await app.request('POST', `proposals/${proposed.proposals[0].id}/start`, {});
  assert.equal(started1.status, 201);
  assert.equal(started1.body.chat.role, 'task');
  assert.equal(started1.body.chat.projectId, project.id);
  assert.equal(started1.body.chat.workspace, folder);
  assert.equal(started1.body.chat.network, false);

  const started2 = await app.request('POST', `proposals/${proposed.proposals[1].id}/start`, { prompt: '[inspect]' });
  assert.equal(started2.status, 201);

  // While sub-task 1 is still running [slow], coordinator answers immediately without waiting on the folder queue.
  const coordFastStart = Date.now();
  await app.send(coordId, 'quick status check', { agent: 'claude' });
  await app.finished(coordId);
  assert.ok(Date.now() - coordFastStart < 4000, 'coordinator must not wait behind slow sub-task');

  // Stop slow task 1 so task 2 runs next and proves it receives project instructions and writable mode.
  await app.request('POST', `runs/${started1.body.runId}/stop`);
  const task2Done = await app.finished(started2.body.chat.id);
  const task2Payload = JSON.parse(task2Done.messages.at(-1).text);
  assert.ok(task2Payload.prompt.includes('Write concise answers.'));
  assert.equal(seenReadOnly.at(-1), false);
});
