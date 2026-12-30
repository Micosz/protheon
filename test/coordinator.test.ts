import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { asksBack, classifyTask, parseCoordinatorTasks } from '../src/coordinator.ts';
import { startServer } from '../src/server.ts';
import { fakeCodex } from './fake-agent.ts';
import { client, start, tempFolder, testOptions } from './helper.ts';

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
    name: 'Website', workspace: folder, instructions: 'Write concise answers.', agent: 'claude', autoStart: false,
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
  const beforeTask2 = seenReadOnly.length;
  await app.request('POST', `runs/${started1.body.runId}/stop`);
  const task2Done = await app.finished(started2.body.chat.id);
  const task2Payload = JSON.parse(task2Done.messages.at(-1).text);
  assert.ok(task2Payload.prompt.includes('Write concise answers.'));
  assert.ok(seenReadOnly.slice(beforeTask2).includes(false), 'sub-task must run writable');
});

test('sub-tasks report back to coordinator, batch close completions, group by status, forward follow-ups, and survive restarts', async (t) => {
  assert.equal(asksBack('Done.'), false);
  assert.equal(asksBack('Should I keep the old button?'), true);
  assert.equal(classifyTask({ closedAt: 1, lastRunStatus: 'succeeded', lastAnswer: 'Done.', queuedCount: 0 }), 'closed');
  assert.equal(classifyTask({ closedAt: null, lastRunStatus: 'quota_exhausted', lastAnswer: null, queuedCount: 0 }), 'waiting');
  assert.equal(classifyTask({ closedAt: null, lastRunStatus: 'failed', lastAnswer: null, queuedCount: 0 }), 'waiting');
  assert.equal(classifyTask({ closedAt: null, lastRunStatus: 'succeeded', lastAnswer: 'Need help?', queuedCount: 0 }), 'waiting');
  assert.equal(classifyTask({ closedAt: null, lastRunStatus: 'succeeded', lastAnswer: 'Finished.', queuedCount: 0 }), 'ready');
  assert.equal(classifyTask({ closedAt: null, lastRunStatus: 'running', lastAnswer: null, queuedCount: 0 }), 'working');
  assert.equal(classifyTask({ closedAt: null, lastRunStatus: 'queued', lastAnswer: null, queuedCount: 0 }), 'queued');

  const root = tempFolder(t);
  const options = { ...testOptions(root), reportBatchMs: 1500 };
  const folder = join(root, 'work');
  mkdirSync(folder);
  const server = await startServer(options);
  let stopped = false;
  t.after(() => stopped ? undefined : server.stop());
  const app = await client(server.port, server.loginUrl());

  const { body: { project } } = await app.request('POST', 'projects', { name: 'Portal', workspace: folder, agent: 'codex', autoStart: false });
  const { body: { chat: coord } } = await app.request('POST', `projects/${project.id}/coordinator`);

  // Propose two tasks and start both; task A edits notes.txt, task B asks a question back.
  await app.send(coord.id, '[propose]', { agent: 'codex' });
  const proposed = await app.finished(coord.id);
  const t1 = (await app.request('POST', `proposals/${proposed.proposals[0].id}/start`, { prompt: '[edit] task one' })).body.chat;
  const t2 = (await app.request('POST', `proposals/${proposed.proposals[1].id}/start`, { prompt: '[ask] task two' })).body.chat;
  await app.finished(t1.id);
  await app.finished(t2.id);

  // Both sub-tasks finished close together -> batched into ONE coordinator report run with origin 'report'.
  const reported = await app.until(coord.id, (d) =>
    d.runs.some((r: any) => r.origin === 'report' && r.status === 'succeeded'));
  const reportRuns = reported.runs.filter((r: any) => r.origin === 'report');
  assert.equal(reportRuns.length, 1);
  const reportPrompt = reported.messages.find((m: any) => m.runId === reportRuns[0].id && m.author === 'user').text;
  assert.ok(reportPrompt.includes('[Sub-task report]'));
  assert.ok(reportPrompt.includes('notes.txt'), 'report includes changed file list');
  assert.ok(reportPrompt.includes('Which color do you want for the button?'), 'report includes final answer');

  // Side-panel grouping: t1 is ready, t2 is waiting (asked back).
  const byId = Object.fromEntries(reported.tasks.map((task: any) => [task.id, task]));
  assert.equal(byId[t1.id].group, 'ready');
  assert.equal(byId[t1.id].filesChanged, 1);
  assert.equal(byId[t2.id].group, 'waiting');

  // Closing t1 moves it to 'closed'.
  assert.equal((await app.request('PATCH', `chats/${t1.id}`, { closed: true })).status, 200);
  const afterClose = (await app.request('GET', `chats/${coord.id}`)).body;
  assert.equal(afterClose.tasks.find((task: any) => task.id === t1.id).group, 'closed');

  // Opening a sub-task directly lets the user chat normally.
  await app.send(t2.id, '[slow] direct user message', { agent: 'codex' });
  const whileWorking = await app.until(coord.id, (d) => d.tasks.find((task: any) => task.id === t2.id)?.group === 'working');
  assert.equal(whileWorking.tasks.find((task: any) => task.id === t2.id).group, 'working');

  // Follow-up from coordinator forwards to busy sub-task t2 and queues via #63.
  await app.send(coord.id, `[forward:${t2.id}]`, { queue: true, agent: 'codex' }); // A report can be running at any moment.
  const t2Queued = await app.until(t2.id, (d) => d.queued.length === 1 || d.runs.length >= 3);
  assert.ok(t2Queued.queued.length === 1 || t2Queued.runs.length >= 3);

  // Also add a failed sub-task and a pending proposal before restart.
  await app.send(coord.id, '[propose]', { queue: true, agent: 'codex' });
  const moreProposals = await app.until(coord.id, (d) => d.proposals.filter((p: any) => p.status === 'pending').length >= 2);
  const pendingBefore = moreProposals.proposals.filter((p: any) => p.status === 'pending').length;
  assert.ok(pendingBefore >= 2);
  const t3 = (await app.request('POST', `proposals/${moreProposals.proposals.find((p: any) => p.status === 'pending').id}/start`, { prompt: '[fail]' })).body.chat;
  await app.finished(t3.id);

  // Stop and reopen server: task groups stay accurate and pending proposals / queued items do not auto-start.
  await server.stop();
  stopped = true;
  const server2 = await startServer(options);
  t.after(() => server2.stop());
  const app2 = await client(server2.port, server2.loginUrl());
  const afterRestart = (await app2.request('GET', `chats/${coord.id}`)).body;
  const map2 = Object.fromEntries(afterRestart.tasks.map((task: any) => [task.id, task]));
  assert.equal(map2[t1.id].group, 'closed');
  assert.equal(map2[t3.id].group, 'waiting');
  assert.ok(afterRestart.proposals.some((p: any) => p.status === 'pending'));
});

test('coordinator auto-starts up to 3 tasks by default, blocks on >=80% quota, halts on extra_usage, prevents report loops, and supports stop-all', async (t) => {
  let claudeQuota: { exhausted: boolean; windows: { minutes: number; usedPercent: number; resetsAt: number | null }[] } | null = null;
  const claudeAgent = {
    ...fakeCodex,
    quota: async () => claudeQuota,
    parse: (line: any) => {
      if (line?.item?.type === 'extra_usage') {
        return [{ type: 'notice' as const, payload: { code: 'extra_usage', message: 'Using paid extra usage credits' } }];
      }
      return fakeCodex.parse(line);
    },
  };
  const app = await start(t, { agents: { claude: claudeAgent, codex: fakeCodex, gemini: fakeCodex }, reportBatchMs: 80 });
  const folder = join(app.root, 'work');
  mkdirSync(folder);

  // Default project has autoStart = true.
  const { body: { project } } = await app.request('POST', 'projects', { name: 'AutoProj', workspace: folder, agent: 'codex' });
  assert.equal(project.autoStart, true);
  const { body: { chat: coord } } = await app.request('POST', `projects/${project.id}/coordinator`);

  // 1. Proposing 4 tasks auto-starts 3 and leaves the 4th pending with a reason.
  await app.send(coord.id, '[propose-4]', { queue: true, agent: 'codex' });
  const afterFour = await app.until(coord.id, (d) =>
    d.proposals.filter((p: any) => p.status === 'started').length === 3
    && d.tasks.length === 3
    && d.tasks.every((task: any) => task.group === 'ready'));
  const pendingFour = afterFour.proposals.filter((p: any) => p.status === 'pending' && p.title === 'Task 4');
  assert.equal(pendingFour.length, 1);
  assert.ok(pendingFour[0].reason?.includes('3'));

  // 2. The sub-task report run itself proposed 'Loop task', which MUST NOT auto-start.
  const afterReport = await app.until(coord.id, (d) =>
    d.runs.some((r: any) => r.origin === 'report' && r.status === 'succeeded'));
  const loopProposal = afterReport.proposals.find((p: any) => p.title === 'Loop task');
  assert.ok(loopProposal, 'report run created proposal');
  assert.equal(loopProposal.status, 'pending', 'report runs must never auto-start tasks');
  assert.equal(afterReport.tasks.length, 3, 'no extra sub-task chat created by report');

  // 3. Quota >= 80% blocks auto-start and records the reason.
  claudeQuota = { exhausted: false, windows: [{ minutes: 300, usedPercent: 85, resetsAt: Date.now() + 60_000 }] };
  await app.request('PATCH', `projects/${project.id}`, { agent: 'claude' });
  await app.send(coord.id, '[propose]', { queue: true, agent: 'claude' });
  const afterQuota = await app.until(coord.id, (d) =>
    d.proposals.some((p: any) => p.title === 'Fix export button' && p.reason?.includes('85%')));
  const blocked = afterQuota.proposals.find((p: any) => p.title === 'Fix export button');
  assert.equal(blocked.status, 'pending');
  assert.ok(blocked.reason.includes('80%'));

  // 4. Extra usage notice stops unattended auto-started sub-task immediately and halts remaining auto-starts;
  //    normal interactive user chat is NOT stopped on extra_usage.
  claudeQuota = { exhausted: false, windows: [{ minutes: 300, usedPercent: 20, resetsAt: Date.now() + 60_000 }] };
  await app.send(coord.id, '[propose-extra]', { queue: true, agent: 'claude' });
  const afterExtra = await app.until(coord.id, (d) => {
    const p1 = d.proposals.find((p: any) => p.title === 'Paid task 1');
    const t1 = p1?.taskChatId && d.tasks.find((task: any) => task.id === p1.taskChatId);
    return t1?.lastRun?.status === 'quota_exhausted';
  });
  const paid1 = afterExtra.proposals.find((p: any) => p.title === 'Paid task 1');
  const paid1Chat = (await app.request('GET', `chats/${paid1.taskChatId}`)).body;
  assert.equal(paid1Chat.runs[0].status, 'quota_exhausted');
  assert.equal(paid1Chat.runs[0].errorCode, 'extra_usage');
  const paid2 = afterExtra.proposals.find((p: any) => p.title === 'Paid task 2');
  if (paid2.taskChatId) {
    const paid2Chat = (await app.request('GET', `chats/${paid2.taskChatId}`)).body;
    assert.equal(paid2Chat.runs[0].status, 'quota_exhausted');
  } else {
    assert.equal(paid2.status, 'pending');
  }

  // Interactive user chat continues despite extra_usage.
  const normal = await app.createChat({ title: 'Normal user chat' });
  await app.send(normal.id, '[extra-usage] normal chat', { agent: 'claude' });
  const normalDone = await app.finished(normal.id);
  assert.equal(normalDone.runs[0].status, 'succeeded');

  // 5. Stop all tasks in project stops active & queued runs.
  await app.request('PATCH', `projects/${project.id}`, { agent: 'codex' });
  await app.send(coord.id, '[propose-slow]', { queue: true, agent: 'codex' });
  await app.until(coord.id, (d) => d.tasks.some((task: any) => task.title === 'Slow task 1' && ['working', 'queued'].includes(task.group)));
  const stoppedRes = await app.request('POST', `projects/${project.id}/stop`);
  assert.equal(stoppedRes.status, 202);
  assert.ok(stoppedRes.body.stopped >= 1);
  await app.until(coord.id, (d) => d.tasks.every((task: any) => !['working', 'queued'].includes(task.group)));
});

test('an answer to a report only proposes a follow-up, and a stopped task is not reported', async (t) => {
  const app = await start(t, { reportBatchMs: 20 });
  const folder = join(app.root, 'work');
  mkdirSync(folder);
  const { body: { project } } = await app.request('POST', 'projects', { name: 'Loop', workspace: folder, agent: 'codex', autoStart: false });
  const { body: { chat: coord } } = await app.request('POST', `projects/${project.id}/coordinator`);
  await app.send(coord.id, '[propose]');
  const proposed = await app.finished(coord.id);
  const { body: { chat: task, runId } } = await app.request('POST', `proposals/${proposed.proposals[0].id}/start`, { prompt: '[stubborn]' });
  await app.request('PATCH', `chats/${task.id}`, { title: `[forward:${task.id}]` }); // The fake coordinator reads this in the report.
  await app.request('POST', `runs/${runId}/stop`);
  await app.finished(task.id);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal((await app.request('GET', `chats/${coord.id}`)).body.runs.length, 1);

  await app.send(task.id, 'hello');
  const answered = await app.until(coord.id, (d) => d.runs.at(-1).origin === 'report' && d.runs.at(-1).status === 'succeeded');
  const card = answered.proposals.at(-1);
  assert.deepEqual([card.runId, card.status, card.taskChatId], [answered.runs.at(-1).id, 'pending', task.id]);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal((await app.request('GET', `chats/${task.id}`)).body.runs.length, 2);
  assert.equal((await app.request('GET', `chats/${coord.id}`)).body.runs.length, 2);
  assert.equal((await app.request('POST', `proposals/${card.id}/start`, {})).status, 202); // The user can still send it.
});

test('a task that waited for the folder does not start by itself once the quota is nearly used up', async (t) => {
  let usedPercent = 20;
  const agent = { ...fakeCodex, quota: async () => ({ exhausted: false, windows: [{ minutes: 300, usedPercent, resetsAt: Date.now() + 60_000 }] }) };
  const app = await start(t, { agents: { claude: agent, codex: agent }, reportBatchMs: 5000 });
  const folder = join(app.root, 'work');
  mkdirSync(folder);
  const { body: { project } } = await app.request('POST', 'projects', { name: 'Quota', workspace: folder, agent: 'codex' });
  const { body: { chat: coord } } = await app.request('POST', `projects/${project.id}/coordinator`);
  await app.send(coord.id, '[propose-slow]');
  await app.until(coord.id, (d) => d.tasks.length === 2 && d.tasks.some((task: any) => task.group === 'working'));
  usedPercent = 90;
  const done = await app.until(coord.id, (d) => d.tasks.every((task: any) => !['working', 'queued'].includes(task.group)));
  const second = done.tasks.find((task: any) => task.title === 'Slow task 2');
  const { runs } = (await app.request('GET', `chats/${second.id}`)).body;
  assert.deepEqual([runs[0].status, runs[0].errorCode], ['failed', 'quota_limit']);
});

test('coordinator-forwarded follow-ups respect 80% quota and extra_usage both immediately and from the queue, while user messages stay attended', async (t) => {
  let usedPercent = 20;
  const makeAgent = () => ({
    ...fakeCodex,
    quota: async () => ({ exhausted: false, windows: [{ minutes: 300, usedPercent, resetsAt: Date.now() + 60_000 }] }),
    parse: (line: any) => {
      if (line?.item?.type === 'extra_usage') {
        return [{ type: 'notice' as const, payload: { code: 'extra_usage', message: 'Using paid extra usage credits' } }];
      }
      return fakeCodex.parse(line);
    },
  });
  const agent = makeAgent();
  const app = await start(t, { agents: { claude: agent, codex: agent, gemini: agent }, reportBatchMs: 5000 });
  const folder = join(app.root, 'work');
  mkdirSync(folder);

  const { body: { project } } = await app.request('POST', 'projects', { name: 'ForwardGuard', workspace: folder, agent: 'claude', autoStart: false });
  const { body: { chat: coord } } = await app.request('POST', `projects/${project.id}/coordinator`);

  // Create one sub-task via proposal.
  await app.send(coord.id, '[propose]', { agent: 'claude' });
  const proposed = await app.finished(coord.id);
  const task = (await app.request('POST', `proposals/${proposed.proposals[0].id}/start`, { prompt: 'initial work' })).body.chat;
  await app.finished(task.id);

  // 1. Immediate forward blocked when quota >= 80%: proposal stays pending with reason and task gets no new run.
  usedPercent = 85;
  await app.send(coord.id, `[forward:${task.id}]`, { queue: true, agent: 'claude' });
  const afterBlocked = await app.until(coord.id, (d) =>
    d.proposals.some((p: any) => p.taskChatId === task.id && p.reason?.includes('85%')));
  const blockedProp = afterBlocked.proposals.find((p: any) => p.taskChatId === task.id && p.reason?.includes('85%'));
  assert.equal(blockedProp.status, 'pending');
  assert.ok(blockedProp.reason.includes('80%'));
  assert.equal((await app.request('GET', `chats/${task.id}`)).body.runs.length, 1);

  // 2. Immediate forward when quota < 80% runs unattended and stops immediately on extra_usage.
  usedPercent = 20;
  await app.send(coord.id, `[forward-extra:${task.id}]`, { queue: true, agent: 'claude' });
  const afterImmediateExtra = await app.until(task.id, (d) => d.runs.length === 2 && d.runs[1].status === 'quota_exhausted');
  assert.deepEqual([afterImmediateExtra.runs[1].status, afterImmediateExtra.runs[1].errorCode], ['quota_exhausted', 'extra_usage']);

  // 3. Queued forward: enqueued while task is busy at 20% quota, then quota rises to 85% before the busy run finishes.
  //    When the busy run finishes, popAndSend pauses the queued forward instead of starting it.
  await app.send(task.id, '[slow] busy run 1', { agent: 'claude' });
  await app.until(task.id, (d) => d.runs.at(-1).status === 'running');
  await app.send(coord.id, `[forward:${task.id}]`, { queue: true, agent: 'claude' });
  await app.until(task.id, (d) => d.queued.length === 1);
  usedPercent = 85;
  const afterBusy1 = await app.until(task.id, (d) => d.runs.length === 3 && d.runs[2].status === 'succeeded' && d.queued[0]?.paused === true);
  assert.equal(afterBusy1.runs.length, 3, 'queued forward must not start when quota >= 80%');
  assert.ok(afterBusy1.queued[0].problem?.includes('85%'));
  assert.ok(afterBusy1.queued[0].problem?.includes('80%'));
  // Clean up the paused queued forward before the next case.
  assert.equal((await app.request('DELETE', `queued/${afterBusy1.queued[0].id}`)).status, 200);

  // 4. Queued user-typed message stays attended: runs even at 85% quota AND continues through extra_usage.
  const userChat = await app.createChat({ title: 'User queued chat' });
  await app.send(userChat.id, '[slow] first user message', { agent: 'claude' });
  await app.until(userChat.id, (d) => d.runs[0]?.status === 'running');
  const userQueued = await app.request('POST', `chats/${userChat.id}/messages`, { agent: 'claude', text: '[extra-usage] second user message', queue: true });
  assert.equal(userQueued.status, 202);
  assert.ok(userQueued.body.queued);
  const userDone = await app.until(userChat.id, (d) => d.runs.length === 2 && d.runs[1].status === 'succeeded');
  assert.equal(userDone.queued.length, 0);
  assert.equal(userDone.runs[1].status, 'succeeded');

  // 5. Queued forward pops at 20% quota and still stops immediately on extra_usage.
  usedPercent = 20;
  await app.send(task.id, '[slow] busy run 2', { agent: 'claude' });
  await app.until(task.id, (d) => d.runs.length === 4 && d.runs[3].status === 'running');
  await app.send(coord.id, `[forward-extra:${task.id}]`, { queue: true, agent: 'claude' });
  await app.until(task.id, (d) => d.queued.length === 1);
  const afterQueuedExtra = await app.until(task.id, (d) => d.runs.length === 5 && d.runs[4].status === 'quota_exhausted');
  assert.deepEqual([afterQueuedExtra.runs[4].status, afterQueuedExtra.runs[4].errorCode], ['quota_exhausted', 'extra_usage']);
});
