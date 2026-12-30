import { randomUUID } from 'node:crypto';
import type { AgentName, Agents } from './agent.ts';
import type { Db } from './db.ts';
import { AppError } from './errors.ts';
import { quotaLimitReason } from './quota-guard.ts';
import { recheckWorkspace, type WorkspaceRules } from './workspace.ts';

export const TWELVE_HOURS = 12 * 60 * 60 * 1000;

export type ScheduleRow = {
  id: string;
  name: string;
  text: string;
  agent: AgentName;
  model: string | null;
  effort: string | null;
  workspace: string;
  projectId: string | null;
  network: number;
  days: number;
  minuteOfDay: number;
  enabled: number;
  nextAt: number | null;
  lastChatId: string | null;
  lastProblem: string | null;
  createdAt: number;
};

export const scheduleColumns = `id, name, text, agent, model, effort, workspace, project_id AS projectId,
  network, days, minute_of_day AS minuteOfDay, enabled, next_at AS nextAt, last_chat_id AS lastChatId,
  last_problem AS lastProblem, created_at AS createdAt`;

/** Local calendar occurrence on `base`'s day shifted by `dayOffset` days. */
function localOccurrence(base: Date, dayOffset: number, minuteOfDay: number): Date {
  return new Date(base.getFullYear(), base.getMonth(), base.getDate() + dayOffset, Math.floor(minuteOfDay / 60), minuteOfDay % 60, 0, 0);
}

/**
 * Computes the next local occurrence strictly after `afterMs`.
 * Walks day-by-day using local Date so DST transitions, month ends and year ends are handled accurately.
 */
export function nextScheduleAt(days: number, minuteOfDay: number, afterMs: number): number {
  const base = new Date(afterMs);
  for (let offset = 0; offset <= 8; offset++) {
    const candidate = localOccurrence(base, offset, minuteOfDay);
    if ((days & (1 << candidate.getDay())) === 0) continue;
    const ms = candidate.getTime();
    if (ms > afterMs) return ms;
  }
  throw new Error('Invalid schedule days mask');
}

/**
 * Finds the most recent due occurrence in `[scheduledAt, nowMs]`, plus the next future occurrence after `nowMs`.
 * If multiple occurrences were missed while asleep, only the latest one is returned.
 */
export function latestDueAt(days: number, minuteOfDay: number, scheduledAt: number, nowMs: number): { dueAt: number; nextAt: number } {
  const nextAt = nextScheduleAt(days, minuteOfDay, nowMs);
  const base = new Date(nowMs);
  for (let offset = 0; offset >= -8; offset--) {
    const candidate = localOccurrence(base, offset, minuteOfDay);
    if ((days & (1 << candidate.getDay())) === 0) continue;
    const ms = candidate.getTime();
    if (ms <= nowMs && ms >= scheduledAt) return { dueAt: ms, nextAt };
  }
  return { dueAt: scheduledAt, nextAt };
}

export function formatScheduleDate(ms: number): string {
  return new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

export function formatMissedAt(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `Missed on ${formatScheduleDate(ms)}, ${hh}:${mm}`;
}

export function createScheduler(options: {
  db: Db;
  agents: Agents;
  rules: WorkspaceRules;
  now: () => number;
  intervalMs: number;
  canRun: () => boolean;
  send: (chatId: string, agent: AgentName, opts: { model: string | null; effort: string | null }, task: { type: 'message'; text: string; attachmentIds: unknown; origin: 'schedule'; unattended: boolean }) => Promise<string>;
}) {
  const { db, agents, rules, now, canRun, send } = options;
  let timer: NodeJS.Timeout | undefined;
  let ticking: Promise<void> | undefined;

  async function execute(row: ScheduleRow, advanceTo: number | null, atMs: number): Promise<{ chatId: string; runId: string } | null> {
    const fail = (message: string) => {
      db.run(
        advanceTo !== null ? 'UPDATE schedules SET next_at = ?, last_problem = ? WHERE id = ?' : 'UPDATE schedules SET last_problem = ? WHERE id = ?',
        ...(advanceTo !== null ? [advanceTo, message, row.id] : [message, row.id]));
      return null;
    };
    if (advanceTo !== null && row.lastChatId) {
      const stillRunning = db.get("SELECT 1 FROM runs WHERE chat_id = ? AND status IN ('queued', 'running')", row.lastChatId);
      if (stillRunning) return fail('Skipped because the previous run is still working');
    }
    try {
      recheckWorkspace(row.workspace, rules);
    } catch (error) {
      return fail(error instanceof AppError ? error.message : 'The folder is no longer available');
    }
    const agent = agents[row.agent];
    if (!agent) return fail('This agent is not ready yet');
    const { problem } = await agent.check();
    if (problem) return fail(problem.message);
    const quota = await agent.quota().catch(() => null);
    const quotaProblem = quotaLimitReason(quota, 100, atMs);
    if (quotaProblem) return fail(quotaProblem);
    // Things may have changed while the agent answered.
    if (!canRun() || !db.get(advanceTo === null ? 'SELECT 1 FROM schedules WHERE id = ?' : 'SELECT 1 FROM schedules WHERE id = ? AND enabled = 1 AND next_at = ?', ...(advanceTo === null ? [row.id] : [row.id, row.nextAt]))) return null;

    const chatId = randomUUID();
    const title = `${row.name} · ${formatScheduleDate(atMs)}`.slice(0, 200);
    db.transaction(() => {
      db.run(
        'INSERT INTO chats (id, title, workspace, network, project_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        chatId, title, row.workspace, row.network, row.projectId, atMs, atMs);
      if (advanceTo !== null) {
        db.run('UPDATE schedules SET next_at = ?, last_chat_id = ?, last_problem = NULL WHERE id = ?', advanceTo, chatId, row.id);
      } else {
        db.run('UPDATE schedules SET last_chat_id = ?, last_problem = NULL WHERE id = ?', chatId, row.id);
      }
    });
    try {
      const runId = await send(chatId, row.agent, { model: row.model, effort: row.effort }, {
        type: 'message', text: row.text, attachmentIds: [], origin: 'schedule', unattended: true,
      });
      return { chatId, runId };
    } catch (error) {
      const message = error instanceof AppError ? error.message : 'Could not start scheduled task';
      db.transaction(() => {
        db.run('DELETE FROM chats WHERE id = ?', chatId);
        db.run('UPDATE schedules SET last_chat_id = ?, last_problem = ? WHERE id = ?', row.lastChatId, message, row.id);
      });
      if (advanceTo === null) throw error;
      return null;
    }
  }

  async function tick() {
    if (!canRun()) return;
    const currentMs = now();
    const due = db.all<ScheduleRow>(
      `SELECT ${scheduleColumns} FROM schedules WHERE enabled = 1 AND next_at IS NOT NULL AND next_at <= ? ORDER BY next_at, rowid`,
      currentMs);
    for (const row of due) {
      if (!canRun()) break;
      const { dueAt, nextAt } = latestDueAt(row.days, row.minuteOfDay, row.nextAt!, currentMs);
      if (currentMs - dueAt > TWELVE_HOURS) {
        db.run('UPDATE schedules SET next_at = ?, last_problem = ? WHERE id = ?', nextAt, formatMissedAt(dueAt), row.id);
        continue;
      }
      await execute(row, nextAt, currentMs);
    }
  }

  const runTick = () => {
    if (ticking) return ticking;
    ticking = tick().catch((error) => console.error('Schedule check failed', error)).finally(() => { ticking = undefined; });
    return ticking;
  };

  return {
    start() {
      void runTick();
      timer = setInterval(() => void runTick(), options.intervalMs);
    },
    async stop() {
      clearInterval(timer);
      await ticking;
    },
    async runNow(id: string) {
      const row = db.get<ScheduleRow>(`SELECT ${scheduleColumns} FROM schedules WHERE id = ?`, id);
      if (!row) throw new AppError(404, 'not_found', 'This schedule was not found');
      const result = await execute(row, null, now());
      if (!result) {
        const updated = db.get<{ last_problem: string | null }>('SELECT last_problem FROM schedules WHERE id = ?', id);
        throw new AppError(409, 'schedule_blocked', updated?.last_problem ?? 'This schedule could not run');
      }
      return result;
    },
  };
}
