import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { copyPath, partialCopyPath } from '../src/copies.ts';
import { startServer } from '../src/server.ts';
import { fakeCodex } from './fake-agent.ts';
import { client, start, tempFolder, testOptions } from './helper.ts';

test('parallel copies: two tasks run at the same time, third waits, real folder stays untouched until accept, follow-ups reuse or recreate copy', async (t) => {
  const app = await start(t, { reportBatchMs: 5000 });
  const folder = join(app.root, 'work');
  mkdirSync(folder);
  writeFileSync(join(folder, 'shared.txt'), 'original\n');

  const { body: { project } } = await app.request('POST', 'projects', {
    name: 'ParProj', workspace: folder, agent: 'codex', autoStart: true,
  });
  assert.equal(project.maxParallel, 2);
  const { body: { chat: coord } } = await app.request('POST', `projects/${project.id}/coordinator`);

  // Propose 3 independent tasks: first 2 run at the same time (slow), 3rd waits in queue.
  await app.send(coord.id, '[propose-parallel-3]', { agent: 'codex' });
  const bothRunning = await app.until(coord.id, (d) => {
    const working = d.tasks.filter((task: any) => task.group === 'working');
    const queued = d.tasks.filter((task: any) => task.group === 'queued');
    return working.length === 2 && queued.length === 1;
  });
  const p1 = bothRunning.tasks.find((task: any) => task.title === 'Parallel 1');
  const p2 = bothRunning.tasks.find((task: any) => task.title === 'Parallel 2');
  const p3 = bothRunning.tasks.find((task: any) => task.title === 'Parallel 3');
  assert.equal(p1.group, 'working');
  assert.equal(p2.group, 'working');
  assert.equal(p3.group, 'queued');

  // Wait for all 3 to finish; real folder must STILL not have p1.txt, p2.txt, or p3.txt.
  await app.until(coord.id, (d) => d.tasks.length === 3 && d.tasks.every((task: any) => task.group === 'ready'));
  assert.equal(existsSync(join(folder, 'p1.txt')), false, 'real folder must stay untouched before accept');
  assert.equal(existsSync(join(folder, 'p2.txt')), false);
  assert.equal(existsSync(join(folder, 'p3.txt')), false);

  // Inspect copy diff of p1 before accepting.
  const copy1 = (await app.request('GET', `chats/${p1.id}/copy`)).body;
  assert.equal(copy1.copyStatus, 'open');
  assert.deepEqual(copy1.added, ['p1.txt']);
  const diff1 = (await app.request('GET', `chats/${p1.id}/copy-diff?path=p1.txt`)).body;
  assert.equal(diff1.kind, 'text');
  assert.ok(diff1.lines.some((l: any) => l.type === 'add' && l.text === 'p1'));

  // A follow-up while p1's copy is still open continues in that same copy.
  const p1CopyDir = copyPath(join(app.root, 'workspaces'), project.id, p1.id);
  assert.equal(existsSync(p1CopyDir), true);
  await app.send(p1.id, '[run] echo p1b > p1b.txt', { agent: 'codex' });
  await app.finished(p1.id);
  const copy1AfterFollowup = (await app.request('GET', `chats/${p1.id}/copy`)).body;
  assert.deepEqual(copy1AfterFollowup.added.sort(), ['p1.txt', 'p1b.txt']);
  assert.equal(existsSync(join(folder, 'p1b.txt')), false);

  // Accept p1 -> copies files to real folder and deletes the copy.
  const accepted = await app.request('POST', `chats/${p1.id}/accept`, {});
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.undoAvailable, true);
  assert.equal(readFileSync(join(folder, 'p1.txt'), 'utf8').trim(), 'p1');
  assert.equal(readFileSync(join(folder, 'p1b.txt'), 'utf8').trim(), 'p1b');
  assert.equal(existsSync(p1CopyDir), false, 'copy must be deleted after accept');

  // Undo accept restores the real folder back to before accept.
  const undone = await app.request('POST', `chats/${p1.id}/undo-accept`, {});
  assert.equal(undone.status, 200);
  assert.equal(existsSync(join(folder, 'p1.txt')), false);
  assert.equal(existsSync(join(folder, 'p1b.txt')), false);

  // Follow-up AFTER accept gets a brand new copy.
  await app.send(p1.id, '[run] echo p1c > p1c.txt', { agent: 'codex' });
  await app.finished(p1.id);
  assert.equal(existsSync(p1CopyDir), true, 'follow-up after accept must get a new copy');
  assert.equal(existsSync(join(folder, 'p1c.txt')), false);
  const copy1New = (await app.request('GET', `chats/${p1.id}/copy`)).body;
  assert.deepEqual(copy1New.added, ['p1c.txt']);
});

test('dependent task waits for earlier open copy and starts once accepted or discarded; invalid independent mark means not independent', async (t) => {
  const app = await start(t, { reportBatchMs: 5000 });
  const folder = join(app.root, 'work');
  mkdirSync(folder);

  const { body: { project } } = await app.request('POST', 'projects', { name: 'DepProj', workspace: folder, agent: 'codex', autoStart: true });
  const { body: { chat: coord } } = await app.request('POST', `projects/${project.id}/coordinator`);

  // [propose-dep] sets independent: true on Base task, and independent: "yes" (invalid -> false) on Dependent task.
  await app.send(coord.id, '[propose-dep]', { agent: 'codex' });
  const waiting = await app.until(coord.id, (d) => {
    const base = d.tasks.find((task: any) => task.title === 'Base task');
    const dep = d.tasks.find((task: any) => task.title === 'Dependent task');
    return base?.group === 'ready' && dep?.group === 'queued';
  });
  const baseTask = waiting.tasks.find((task: any) => task.title === 'Base task');
  const depTask = waiting.tasks.find((task: any) => task.title === 'Dependent task');
  assert.equal(baseTask.independent, true);
  assert.equal(depTask.independent, false);
  assert.deepEqual(depTask.waitingFor, [{ id: baseTask.id, title: 'Base task' }]);
  assert.equal(existsSync(join(folder, 'dep.txt')), false);

  // Discarding Base task unblocks Dependent task, which then runs on the real folder.
  assert.equal((await app.request('POST', `chats/${baseTask.id}/discard`, {})).status, 200);
  await app.until(coord.id, (d) => d.tasks.find((task: any) => task.id === depTask.id)?.group === 'ready');
  assert.equal(readFileSync(join(folder, 'dep.txt'), 'utf8').trim(), 'dep');
});

test('copy failure and copy timeout clean up partial copy, fall back to normal queue on real folder, and show reason before starting', async (t) => {
  // 1. Copy timeout (30s limit tested with 150ms override).
  const appTimeout = await start(t, {
    reportBatchMs: 5000,
    copyTimeoutMs: 150,
    copyCommand: (_src, dest) => ({
      file: '/bin/sh',
      args: ['-c', `mkdir -p "${dest}" && echo partial > "${dest}/partial.txt" && sleep 5`],
    }),
  });
  const folder1 = join(appTimeout.root, 'work1');
  mkdirSync(folder1);
  const { body: { project: proj1 } } = await appTimeout.request('POST', 'projects', { name: 'TimeoutProj', workspace: folder1, agent: 'codex', autoStart: false });
  const { body: { chat: coord1 } } = await appTimeout.request('POST', `projects/${proj1.id}/coordinator`);
  await appTimeout.send(coord1.id, '[propose]', { agent: 'codex' });
  const prop1 = (await appTimeout.finished(coord1.id)).proposals[0];
  const started1 = await appTimeout.request('POST', `proposals/${prop1.id}/start`, {
    prompt: '[run] echo ok > fallback-timeout.txt', independent: true,
  });
  const done1 = await appTimeout.finished(started1.body.chat.id);
  assert.equal(done1.chat.copyStatus, 'fallback');
  assert.ok(done1.chat.copyReason?.toLowerCase().includes('timed out'));
  assert.ok(done1.chat.copyReason?.toLowerCase().includes('real project folder'));
  assert.ok(done1.events.some((e: any) => e.type === 'notice' && e.payload.code === 'copy_fallback'));
  assert.equal(existsSync(partialCopyPath(join(appTimeout.root, 'workspaces'), proj1.id, started1.body.chat.id)), false, '.partial must be removed');
  assert.equal(readFileSync(join(folder1, 'fallback-timeout.txt'), 'utf8').trim(), 'ok');

  // 2. Copy failure (insufficient free space pre-check).
  const appDisk = await start(t, { reportBatchMs: 5000, minFreeBytes: Number.MAX_SAFE_INTEGER });
  const folder2 = join(appDisk.root, 'work2');
  mkdirSync(folder2);
  const { body: { project: proj2 } } = await appDisk.request('POST', 'projects', { name: 'DiskProj', workspace: folder2, agent: 'codex', autoStart: false });
  const { body: { chat: coord2 } } = await appDisk.request('POST', `projects/${proj2.id}/coordinator`);
  await appDisk.send(coord2.id, '[propose]', { agent: 'codex' });
  const prop2 = (await appDisk.finished(coord2.id)).proposals[0];
  const started2 = await appDisk.request('POST', `proposals/${prop2.id}/start`, {
    prompt: '[run] echo ok > fallback-disk.txt', independent: true,
  });
  const done2 = await appDisk.finished(started2.body.chat.id);
  assert.equal(done2.chat.copyStatus, 'fallback');
  assert.ok(done2.chat.copyReason?.toLowerCase().includes('disk space'));
  assert.equal(readFileSync(join(folder2, 'fallback-disk.txt'), 'utf8').trim(), 'ok');
});

test('conflicts (edit/edit, edit/delete, add/add), symlink swap refusal, large skipped files, package notice, and redo from latest', async (t) => {
  const app = await start(t, { reportBatchMs: 5000, maxSnapshotFile: 100 });
  const folder = join(app.root, 'work');
  mkdirSync(folder);
  writeFileSync(join(folder, 'edit-both.txt'), 'base-edit\n');
  writeFileSync(join(folder, 'edit-del.txt'), 'base-del\n');
  writeFileSync(join(folder, 'package.json'), '{"name":"demo"}\n');

  const { body: { project } } = await app.request('POST', 'projects', { name: 'ConfProj', workspace: folder, agent: 'codex', autoStart: false });
  const { body: { chat: coord } } = await app.request('POST', `projects/${project.id}/coordinator`);
  await app.send(coord.id, '[propose]', { agent: 'codex' });
  const prop = (await app.finished(coord.id)).proposals[0];

  // Task edits edit-both.txt, deletes edit-del.txt, adds add-both.txt, updates package.json, and creates a >100B skipped file.
  const started = await app.request('POST', `proposals/${prop.id}/start`, {
    prompt: '[run] echo copy-edit > edit-both.txt && rm edit-del.txt && echo copy-add > add-both.txt && echo \'{"name":"demo","v":2}\' > package.json && printf "%0150d" 0 > huge.bin',
    independent: true,
  });
  const taskId = started.body.chat.id as string;
  await app.finished(taskId);

  // Mutate the real folder to create all 3 conflict kinds: edit/edit, edit/delete, add/add.
  writeFileSync(join(folder, 'edit-both.txt'), 'real-edit\n');
  writeFileSync(join(folder, 'edit-del.txt'), 'real-edited-after-base\n');
  writeFileSync(join(folder, 'add-both.txt'), 'real-add\n');

  const info = (await app.request('GET', `chats/${taskId}/copy`)).body;
  assert.equal(info.packageNotice, true);
  assert.deepEqual(info.skippedLarge, ['huge.bin']);
  const byPath = Object.fromEntries(info.conflicts.map((c: any) => [c.path, c]));
  assert.equal(byPath['edit-both.txt']?.kind, 'edit_edit');
  assert.equal(byPath['edit-del.txt']?.kind, 'edit_delete');
  assert.equal(byPath['add-both.txt']?.kind, 'add_add');

  // Accept without choices -> 409 merge_conflict, real folder completely unchanged.
  const blocked = await app.request('POST', `chats/${taskId}/accept`, {});
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error.code, 'merge_conflict');
  assert.equal(readFileSync(join(folder, 'edit-both.txt'), 'utf8'), 'real-edit\n');
  assert.equal(readFileSync(join(folder, 'package.json'), 'utf8'), '{"name":"demo"}\n');

  // Symlink swapped in right before accept must be refused and never write outside.
  const outside = join(app.root, 'outside.txt');
  writeFileSync(outside, 'secret\n');
  unlinkSync(join(folder, 'package.json'));
  symlinkSync(outside, join(folder, 'package.json'));
  const symBlocked = await app.request('POST', `chats/${taskId}/accept`, {
    choices: { 'edit-both.txt': 'copy', 'edit-del.txt': 'real', 'add-both.txt': 'copy', 'package.json': 'copy' },
  });
  assert.equal(symBlocked.status, 400);
  assert.equal(symBlocked.body.error.code, 'unsafe_path');
  assert.equal(readFileSync(outside, 'utf8'), 'secret\n', 'symlink target outside project must never be written');
  // It is refused before the first write, so nothing changed and there is nothing to undo.
  assert.equal(readFileSync(join(folder, 'edit-both.txt'), 'utf8'), 'real-edit\n');
  assert.equal(readFileSync(join(folder, 'add-both.txt'), 'utf8'), 'real-add\n');
  assert.equal((await app.request('POST', `chats/${taskId}/undo-accept`, {})).status, 404);
  // Restore real package.json and accept with explicit choices.
  unlinkSync(join(folder, 'package.json'));
  writeFileSync(join(folder, 'package.json'), '{"name":"demo"}\n');
  const accepted = await app.request('POST', `chats/${taskId}/accept`, {
    choices: { 'edit-both.txt': 'copy', 'edit-del.txt': 'real', 'add-both.txt': 'copy' },
  });
  assert.equal(accepted.status, 200);
  assert.equal(readFileSync(join(folder, 'edit-both.txt'), 'utf8').trim(), 'copy-edit');
  assert.equal(readFileSync(join(folder, 'edit-del.txt'), 'utf8').trim(), 'real-edited-after-base');
  assert.equal(readFileSync(join(folder, 'add-both.txt'), 'utf8').trim(), 'copy-add');
  assert.equal(existsSync(join(folder, 'huge.bin')), false, 'skipped >50MB file must not be accepted');

  // Redo from latest files creates a fresh copy that sees the latest real folder.
  const redone = await app.request('POST', `chats/${taskId}/redo`, { prompt: '[run] cat edit-both.txt > redo-seen.txt' });
  assert.equal(redone.status, 202);
  await app.finished(taskId);
  const redoInfo = (await app.request('GET', `chats/${taskId}/copy`)).body;
  assert.deepEqual(redoInfo.added, ['redo-seen.txt']);
});

test('restart mid-copy and mid-accept recovery, stop-all, quota/extra_usage on parallel copies, delete protection, and backup/restore', async (t) => {
  let usedPercent = 20;
  const claudeAgent = {
    ...fakeCodex,
    quota: async () => ({ exhausted: false, windows: [{ minutes: 300, usedPercent, resetsAt: Date.now() + 60_000 }] }),
    parse: (line: any) => {
      if (line?.item?.type === 'extra_usage') {
        return [{ type: 'notice' as const, payload: { code: 'extra_usage', message: 'Using paid extra usage credits' } }];
      }
      return fakeCodex.parse(line);
    },
  };
  const root = tempFolder(t);
  const folder = join(root, 'work');
  const backups = join(root, 'backups');
  mkdirSync(folder);
  mkdirSync(backups);
  writeFileSync(join(folder, 'a.txt'), 'v1\n');

  const opts = { ...testOptions(root), agents: { claude: claudeAgent, codex: claudeAgent }, reportBatchMs: 5000 };
  const server1 = await startServer(opts);
  let stopped1 = false;
  t.after(() => stopped1 ? undefined : server1.stop());
  const app1 = await client(server1.port, server1.loginUrl());

  const { body: { project } } = await app1.request('POST', 'projects', { name: 'OpsProj', workspace: folder, agent: 'claude', autoStart: true });
  const { body: { chat: coord } } = await app1.request('POST', `projects/${project.id}/coordinator`);

  // 1. extra_usage stops parallel unattended copy tasks immediately.
  await app1.send(coord.id, '[propose-parallel-extra]', { agent: 'claude' });
  await app1.until(coord.id, (d) => {
    const t1 = d.tasks.find((task: any) => task.title === 'Paid copy 1');
    return t1?.lastRun?.status === 'quota_exhausted';
  });
  const afterExtra = (await app1.request('GET', `chats/${coord.id}`)).body;
  const paid1 = afterExtra.tasks.find((task: any) => task.title === 'Paid copy 1');
  const paid2 = afterExtra.tasks.find((task: any) => task.title === 'Paid copy 2');
  assert.equal((await app1.request('GET', `chats/${paid1.id}`)).body.runs[0].errorCode, 'extra_usage');
  if (paid2) {
    await app1.until(paid2.id, (d) => ['quota_exhausted', 'stopped'].includes(d.runs[0]?.status));
  }

  // 2. Stop all stops parallel running tasks.
  await app1.send(coord.id, '[propose-parallel-3]', { agent: 'claude' });
  await app1.until(coord.id, (d) => d.tasks.filter((task: any) => task.group === 'working').length >= 1);
  const stopRes = await app1.request('POST', `projects/${project.id}/stop`);
  assert.equal(stopRes.status, 202);
  assert.ok(stopRes.body.stopped >= 1);
  await app1.until(coord.id, (d) => d.tasks.every((task: any) => !['working', 'queued'].includes(task.group)));

  // 3. Quota >= 80% blocks new parallel auto-start tasks.
  usedPercent = 85;
  await app1.send(coord.id, '[propose-parallel-3]', { agent: 'claude' });
  const quotaBlocked = await app1.until(coord.id, (d) =>
    d.proposals.some((p: any) => p.title === 'Parallel 1' && p.status === 'pending' && p.reason?.includes('85%')));
  assert.ok(quotaBlocked.proposals.some((p: any) => p.status === 'pending' && p.reason?.includes('80%')));

  // 4. Create one clean open copy task for delete-guard, backup/restore, and mid-copy/mid-accept restart tests.
  usedPercent = 20;
  const { body: { project: proj2 } } = await app1.request('POST', 'projects', { name: 'SafeProj', workspace: folder, agent: 'codex', autoStart: false });
  const { body: { chat: coord2 } } = await app1.request('POST', `projects/${proj2.id}/coordinator`);
  await app1.send(coord2.id, '[propose]', { agent: 'codex' });
  const props2 = (await app1.finished(coord2.id)).proposals;
  const taskA = (await app1.request('POST', `proposals/${props2[0].id}/start`, { prompt: '[run] echo fromA > a.txt', independent: true })).body.chat;
  await app1.finished(taskA.id);

  // Deleting chat or project with unaccepted copy work is refused until force=1.
  assert.equal((await app1.request('DELETE', `chats/${taskA.id}`)).status, 409);
  assert.equal((await app1.request('DELETE', `projects/${proj2.id}`)).status, 409);

  // Back up while taskA has an open copy (we restore it on a second machine once server1 stops).
  assert.equal((await app1.request('PUT', 'settings', { backupFolder: backups, dailyBackup: true })).status, 200);
  const backedUp = await app1.request('POST', 'backups', {});
  assert.equal(backedUp.status, 201);
  const backupId = (await app1.request('GET', 'settings')).body.backups[0].id as string;

  // Accept taskA once to create accept_snapshot, then simulate crash mid-accept AND crash mid-copy on restart.
  // First create a second copy task B so we can simulate mid-copy on B and mid-accept on A.
  const taskB = (await app1.request('POST', `proposals/${props2[1].id}/start`, { prompt: '[run] echo fromB > b.txt', independent: true })).body.chat;
  await app1.finished(taskB.id);
  const partialB = partialCopyPath(opts.workspacesDir, proj2.id, taskB.id);
  mkdirSync(partialB, { recursive: true });
  writeFileSync(join(partialB, 'junk.txt'), 'partial');

  // Accept A to get a real accept_snapshot, then set A back to 'accepting' and B to 'copying' before restart.
  assert.equal((await app1.request('POST', `chats/${taskA.id}/accept`, {})).status, 200);
  assert.equal(readFileSync(join(folder, 'a.txt'), 'utf8').trim(), 'fromA');

  await server1.stop();
  stopped1 = true;

  const rawDb = new DatabaseSync(join(opts.dataDir, 'samut.sqlite'));
  rawDb.prepare("UPDATE chats SET copy_status = 'accepting' WHERE id = ?").run(taskA.id);
  rawDb.prepare("UPDATE chats SET copy_status = 'copying' WHERE id = ?").run(taskB.id);
  rawDb.close();

  const server2 = await startServer(opts);
  let stopped2 = false;
  t.after(() => stopped2 ? undefined : server2.stop());
  const app2 = await client(server2.port, server2.loginUrl());

  // .partial folder was cleaned on startup; B is marked fallback; A is marked open with undo still working!
  assert.equal(existsSync(partialB), false, '.partial copy folder must be removed on startup');
  const afterB = (await app2.request('GET', `chats/${taskB.id}`)).body.chat;
  assert.equal(afterB.copyStatus, 'fallback');
  const afterA = (await app2.request('GET', `chats/${taskA.id}`)).body.chat;
  assert.equal(afterA.copyStatus, 'open');
  assert.equal(afterA.undoAvailable, true);
  assert.equal((await app2.request('POST', `chats/${taskA.id}/undo-accept`, {})).status, 200);
  assert.equal(readFileSync(join(folder, 'a.txt'), 'utf8').trim(), 'v1');

  // Force-deleting taskA removes it cleanly.
  assert.equal((await app2.request('DELETE', `chats/${taskA.id}?force=1`)).status, 200);
  await server2.stop();
  stopped2 = true;

  // Restoring that earlier backup on a second machine marks taskA's copyStatus = 'missing'.
  const rootOther = tempFolder(t);
  const serverOther = await startServer({ ...testOptions(rootOther), reportBatchMs: 5000 });
  let stoppedOther = false;
  t.after(() => stoppedOther ? undefined : serverOther.stop());
  const appOther = await client(serverOther.port, serverOther.loginUrl());
  assert.equal((await appOther.request('PUT', 'settings', { backupFolder: backups, dailyBackup: true })).status, 200);
  assert.equal((await appOther.request('POST', 'backups/restore', { backupId })).status, 200);
  const restoredA = (await appOther.request('GET', `chats/${taskA.id}`)).body.chat;
  assert.equal(restoredA.copyStatus, 'missing');
  await serverOther.stop();
  stoppedOther = true;
});
