import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { latestDueAt, nextScheduleAt } from '../src/schedules.ts';
import { startServer } from '../src/server.ts';
import { fakeCodex } from './fake-agent.ts';
import { client, tempFolder, testOptions } from './helper.ts';

test('nextScheduleAt handles month-end, year-end and weekday bitmasks in local time', () => {
  // Dec 31, 2026 23:30 local -> daily at 09:00 must land on Jan 1, 2027 09:00 local.
  const dec31 = new Date(2026, 11, 31, 23, 30, 0, 0).getTime();
  const nextYear = new Date(nextScheduleAt(127, 9 * 60, dec31));
  assert.deepEqual([nextYear.getFullYear(), nextYear.getMonth(), nextYear.getDate(), nextYear.getHours(), nextYear.getMinutes()], [2027, 0, 1, 9, 0]);

  // Feb 28, 2027 10:00 -> daily at 09:00 must land on Mar 1, 2027 09:00.
  const feb28 = new Date(2027, 1, 28, 10, 0, 0, 0).getTime();
  const mar1 = new Date(nextScheduleAt(127, 9 * 60, feb28));
  assert.deepEqual([mar1.getFullYear(), mar1.getMonth(), mar1.getDate(), mar1.getHours(), mar1.getMinutes()], [2027, 2, 1, 9, 0]);

  // Multiple missed occurrences only pick the latest due one.
  const start = new Date(2027, 3, 1, 9, 0, 0, 0).getTime();
  const threeDaysLater = new Date(2027, 3, 4, 11, 0, 0, 0).getTime();
  const { dueAt, nextAt } = latestDueAt(127, 9 * 60, start, threeDaysLater);
  assert.equal(new Date(dueAt).getDate(), 4);
  assert.equal(new Date(nextAt).getDate(), 5);
});

test('scheduled tasks fire on simulated clock, respect catch-up/quota/extra-usage/lease/backup rules', async (t) => {
  const root = tempFolder(t);
  const folder = join(root, 'work');
  const backups = join(root, 'backups');
  mkdirSync(folder);
  mkdirSync(backups);

  // Start clock at Monday 2026-12-28 08:50 local time.
  let clock = new Date(2026, 11, 28, 8, 50, 0, 0).getTime();
  let claudeQuota: { exhausted: boolean; windows: { minutes: number; usedPercent: number; resetsAt: number | null }[] } | null = null;
  let claudeInvocations = 0;
  const claudeAgent = {
    ...fakeCodex,
    quota: async () => claudeQuota,
    command: (opts: Parameters<typeof fakeCodex.command>[0]) => {
      claudeInvocations++;
      return fakeCodex.command(opts);
    },
    parse: (line: any) => {
      if (line?.item?.type === 'extra_usage') {
        return [{ type: 'notice' as const, payload: { code: 'extra_usage', message: 'Using extra usage credits' } }];
      }
      return fakeCodex.parse(line);
    },
  };

  const server = await startServer({
    ...testOptions(root),
    agents: { claude: claudeAgent, codex: fakeCodex, gemini: fakeCodex },
    now: () => clock,
    scheduleMs: 40,
    leaseMs: 40,
  });
  let stopped = false;
  t.after(() => stopped ? undefined : server.stop());
  const app = await client(server.port, server.loginUrl());

  // 1. Create daily 09:00 schedule and advance clock to 09:05 -> creates ONE new chat with answer & advances nextAt.
  const created = await app.request('POST', 'schedules', {
    name: 'Morning summary', text: '[ask] summarize work', agent: 'codex', workspace: folder,
    days: 127, minuteOfDay: 9 * 60, network: false,
  });
  assert.equal(created.status, 201);
  const schedId = created.body.schedule.id as string;
  const firstNext = created.body.schedule.nextAt as number;
  assert.equal(new Date(firstNext).getHours(), 9);

  // Backup folder overlap check includes schedules.
  const badBackup = await app.request('PUT', 'settings', { backupFolder: folder, dailyBackup: false });
  assert.equal(badBackup.status, 400);
  assert.equal((await app.request('PUT', 'settings', { backupFolder: backups, dailyBackup: false })).status, 200);

  clock = new Date(2026, 11, 28, 9, 5, 0, 0).getTime();
  let list: any[];
  for (let i = 0; i < 60; i++) {
    list = (await app.request('GET', 'schedules')).body.schedules;
    if (list[0].lastChatId) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  const fired = list![0];
  assert.ok(fired.lastChatId);
  assert.ok(fired.nextAt > clock);
  const chatDone = await app.finished(fired.lastChatId);
  assert.ok(chatDone.chat.title.startsWith('Morning summary · '));
  assert.equal(chatDone.runs[0].status, 'succeeded');

  // 2. Late by > 12 hours (jump to next day 22:00) -> skipped with "Missed on ...".
  clock = new Date(2026, 11, 29, 22, 0, 0, 0).getTime();
  for (let i = 0; i < 60; i++) {
    list = (await app.request('GET', 'schedules')).body.schedules;
    if (list[0].lastProblem?.startsWith('Missed on')) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(list![0].lastProblem.startsWith('Missed on'));
  assert.equal(list![0].lastChatId, fired.lastChatId, 'no chat created when missed >12h');

  // 3. Quota exhausted -> no agent process spawned!
  claudeQuota = { exhausted: true, windows: [{ minutes: 300, usedPercent: 100, resetsAt: clock + 60_000 }] };
  const qSched = (await app.request('POST', 'schedules', {
    name: 'Quota check', text: 'do work', agent: 'claude', workspace: folder, days: 127, minuteOfDay: 22 * 60 + 5,
  })).body.schedule;
  const beforeCalls = claudeInvocations;
  clock = new Date(2026, 11, 29, 22, 6, 0, 0).getTime();
  for (let i = 0; i < 60; i++) {
    const s = (await app.request('GET', 'schedules')).body.schedules.find((x: any) => x.id === qSched.id);
    if (s.lastProblem) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(claudeInvocations, beforeCalls, 'quota exhausted schedule must never spawn agent process');

  // 4. Extra usage notice stops scheduled task immediately, while normal chat keeps running.
  claudeQuota = { exhausted: false, windows: [{ minutes: 300, usedPercent: 10, resetsAt: clock + 60_000 }] };
  const extraSched = (await app.request('POST', 'schedules', {
    name: 'Extra check', text: '[extra-usage] scheduled', agent: 'claude', workspace: folder, days: 127, minuteOfDay: 10 * 60,
  })).body.schedule;
  const runNowRes = await app.request('POST', `schedules/${extraSched.id}/run`);
  assert.equal(runNowRes.status, 202);
  const extraDone = await app.finished(runNowRes.body.chatId);
  assert.equal(extraDone.runs[0].status, 'quota_exhausted');
  assert.equal(extraDone.runs[0].errorCode, 'extra_usage');
  // Run now did not change nextAt.
  const afterRunNow = (await app.request('GET', 'schedules')).body.schedules.find((x: any) => x.id === extraSched.id);
  assert.equal(afterRunNow.nextAt, extraSched.nextAt);

  // Normal interactive chat succeeds despite extra_usage.
  const interactive = await app.createChat({ title: 'Interactive', workspace: folder });
  await app.send(interactive.id, '[extra-usage] normal', { agent: 'claude' });
  assert.equal((await app.finished(interactive.id)).runs[0].status, 'succeeded');

  // 5. Disabling or deleting a schedule stops future runs while keeping existing chats.
  assert.equal((await app.request('PATCH', `schedules/${schedId}`, { enabled: false })).body.schedule.enabled, false);
  const { body: { backupId } } = await app.request('POST', 'backups');
  assert.equal((await app.request('DELETE', `schedules/${schedId}`)).status, 200);
  assert.equal((await app.request('GET', `chats/${fired.lastChatId}`)).status, 200);

  // 6. Another device holding the lease prevents schedules from running.
  const leaseSched = (await app.request('POST', 'schedules', {
    name: 'Lease check', text: 'do not run', agent: 'codex', workspace: folder, days: 127, minuteOfDay: 22 * 60 + 10,
  })).body.schedule;
  for (let i = 0; i < 50 && (await app.request('GET', 'status')).body.lease.state !== 'locked'; i++) {
    // Written again each time, because a heartbeat that was already on its way can replace it.
    writeFileSync(join(backups, 'samut-lease.json'), JSON.stringify({
      deviceId: 'other', deviceName: 'Other Mac', heartbeatAt: Date.now(), released: false, term: 99,
    }));
    await new Promise((r) => setTimeout(r, 20));
  }
  clock = new Date(2026, 11, 29, 22, 15, 0, 0).getTime();
  await new Promise((r) => setTimeout(r, 120));
  const afterLocked = (await app.request('GET', 'schedules')).body.schedules.find((x: any) => x.id === leaseSched.id);
  assert.equal(afterLocked.lastChatId, null, 'locked device must not run schedules');

  // 7. Restoring a backup recalculates next_at in the future so old schedules never fire immediately.
  assert.equal((await app.request('POST', 'lease/takeover')).status, 200);
  for (const { id } of (await app.request('GET', 'schedules')).body.schedules) await app.request('DELETE', `schedules/${id}`); // The backup brings its own.
  for (let i = 0; i < 400 && (await app.request('GET', 'chats')).body.chats.some((chat: any) => chat.active); i++) await new Promise((r) => setTimeout(r, 25));
  clock = new Date(2027, 0, 5, 12, 0, 0, 0).getTime();
  assert.equal((await app.request('POST', 'backups/restore', { backupId })).status, 200);
  await new Promise((r) => setTimeout(r, 120));
  const restored = (await app.request('GET', 'schedules')).body.schedules;
  for (const s of restored) {
    assert.equal(s.lastChatId, null, 'restored schedule must not fire immediately');
    if (s.enabled) assert.ok(s.nextAt > clock, 'restored next_at must be in the future');
  }

  await server.stop();
  stopped = true;
});
