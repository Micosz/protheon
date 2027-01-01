import { agentNames, type AgentName } from './agent.ts';
import type { Db } from './db.ts';

export type ProposedTask = { title: string; prompt: string; agent: AgentName; taskChatId?: string; independent?: boolean };
export type CopyStatus = 'copying' | 'open' | 'accepting' | 'accepted' | 'discarded' | 'fallback' | 'missing';
export type TaskGroup = 'waiting' | 'ready' | 'working' | 'queued' | 'closed';
export type TaskSummaryRef = { id: string; title: string; group: TaskGroup };
export type TaskReport = {
  taskChatId: string;
  title: string;
  status: string;
  error: string | null;
  answer: string;
  files: { path: string; change: string }[];
};

const MAX_PROPOSALS = 20;
const MAX_MEMORY_PROPOSALS = 10;
const FENCE = /```protheon-tasks[^\S\n]*\n([\s\S]*?)\n[^\S\n]*```/; // Instructions can hold fences of their own, but never at the start of a line.
const MEMORY_FENCE = /```protheon-memory[^\S\n]*\n([\s\S]*?)\n[^\S\n]*```/;

export function coordinatorPrompt(defaultAgent: AgentName, tasks: TaskSummaryRef[] = []): string {
  const existing = tasks.length
    ? `\n\nExisting sub-tasks in this project:\n${tasks.map((t) => `- ${t.id}: "${t.title}" [${t.group}]`).join('\n')}\nTo follow up on an existing sub-task instead of creating a new one, include its "taskChatId" in the JSON item.`
    : '';
  return `\n\nYou are the coordinator for this project. You have read-only access to the project folder and cannot edit files directly.
If the user asks a simple question, answer directly without proposing tasks.
If the user asks for changes or multi-part work, explain briefly and end your reply with a fenced block labeled \`\`\`protheon-tasks containing a JSON array of tasks:
[{"title": "Short task title", "prompt": "Complete instructions for the worker", "agent": "${defaultAgent}", "independent": true}]
Set "independent": true only when a task does not depend on any other open task and can run in parallel in its own copy of the project folder. Omit it or set false when a task builds on another open task.
Use "${defaultAgent}" as the default agent unless the user named another agent (claude, codex or gemini).
If a message starts with "[Sub-task report]", summarize what was done, which files changed, and any decision needed from the user in one concise message without proposing duplicate tasks.
If an important lasting project decision was agreed on, you may suggest saving it to project memory with a fenced block labeled \`\`\`protheon-memory containing a JSON array of short strings: ["Use English in the UI"].${existing}`;
}

/**
 * Extracts validated task proposals from a coordinator reply.
 * Returns the original text unchanged with zero tasks whenever the block is absent or malformed.
 */
export function parseCoordinatorTasks(text: string, defaultAgent: AgentName): { text: string; tasks: ProposedTask[] } {
  const match = FENCE.exec(text);
  if (!match) return { text, tasks: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[1]!);
  } catch {
    return { text, tasks: [] };
  }
  if (!Array.isArray(parsed) || !parsed.length || parsed.length > MAX_PROPOSALS) return { text, tasks: [] };
  const tasks: ProposedTask[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') return { text, tasks: [] };
    const record = item as Record<string, unknown>;
    if (typeof record.prompt !== 'string') return { text, tasks: [] };
    const taskChatId = typeof record.taskChatId === 'string' && record.taskChatId.trim() ? record.taskChatId.trim() : undefined;
    if (record.taskChatId !== undefined && record.taskChatId !== null && !taskChatId) return { text, tasks: [] };
    const rawTitle = typeof record.title === 'string' ? record.title : taskChatId ? 'Follow-up' : '';
    const title = rawTitle.replace(/[\r\n]+/g, ' ').trim();
    const prompt = record.prompt.trim();
    if (!title || title.length > 200 || !prompt || prompt.length > 200_000) return { text, tasks: [] };
    let agent: AgentName = defaultAgent;
    if (record.agent !== undefined && record.agent !== null && record.agent !== '') {
      if (typeof record.agent !== 'string' || !agentNames.includes(record.agent as AgentName)) return { text, tasks: [] };
      agent = record.agent as AgentName;
    }
    // Missing or invalid independent mark always means not independent.
    const independent = record.independent === true;
    tasks.push({ title, prompt, agent, ...(taskChatId ? { taskChatId } : {}), ...(independent ? { independent: true } : {}) });
  }
  const prose = `${text.slice(0, match.index).trimEnd()}${text.slice(match.index + match[0].length)}`.trim();
  return { text: prose || 'Proposed tasks below.', tasks };
}

/** Extracts optional project memory suggestions from a coordinator reply. */
export function parseCoordinatorMemory(text: string): { text: string; memories: string[] } {
  const match = MEMORY_FENCE.exec(text);
  if (!match) return { text, memories: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[1]!);
  } catch {
    return { text, memories: [] };
  }
  if (!Array.isArray(parsed) || !parsed.length || parsed.length > MAX_MEMORY_PROPOSALS) return { text, memories: [] };
  const memories: string[] = [];
  for (const item of parsed) {
    if (typeof item !== 'string') return { text, memories: [] };
    const clean = item.replace(/[\r\n]+/g, ' ').trim();
    if (!clean || clean.length > 1000) return { text, memories: [] };
    memories.push(clean);
  }
  const prose = `${text.slice(0, match.index).trimEnd()}${text.slice(match.index + match[0].length)}`.trim();
  return { text: prose || 'Suggested project memory below.', memories };
}

/** True when a sub-task's final answer ends by asking the user a question. */
export function asksBack(answer: string | null | undefined): boolean {
  if (!answer) return false;
  const lines = answer.split('\n').map((line) => line.trim()).filter(Boolean);
  const last = lines.at(-1) ?? '';
  return /[?？][)"'”’\]*]*$/.test(last);
}

/** Places a sub-task into one of the five coordinator side-panel groups. */
export function classifyTask(task: {
  closedAt: number | null;
  lastRunStatus: string | null;
  lastAnswer: string | null;
  queuedCount: number;
}): TaskGroup {
  if (task.closedAt !== null) return 'closed';
  if (task.lastRunStatus === 'running') return 'working';
  if (task.lastRunStatus === 'queued') return 'queued';
  if (task.lastRunStatus === 'failed' || task.lastRunStatus === 'quota_exhausted') return 'waiting';
  if (task.lastRunStatus === 'succeeded') return asksBack(task.lastAnswer) ? 'waiting' : 'ready';
  if (task.queuedCount > 0) return 'queued';
  return 'waiting';
}

/** Formats one or more completed sub-task reports into a single coordinator message. */
export function formatTaskReports(reports: TaskReport[]): string {
  const parts = reports.map((report) => {
    const fileLines = report.files.length
      ? `Changed files (${report.files.length}):\n${report.files.slice(0, 50).map((f) => `- [${f.change}] ${f.path}`).join('\n')}`
      : 'Changed files: none';
    const body = report.answer.trim() ? report.answer.trim().slice(0, 8000) : '(no answer text)';
    const err = report.error ? `\nProblem: ${report.error}` : '';
    return `Task "${report.title}" (${report.taskChatId}) finished with status: ${report.status}${err}\n${fileLines}\nFinal answer:\n${body}`;
  });
  return `[Sub-task report]\n${parts.join('\n\n---\n\n')}`;
}

export type SubtaskSummary = {
  id: string;
  title: string;
  closedAt: number | null;
  group: TaskGroup;
  queuedCount: number;
  filesChanged: number;
  copyStatus: CopyStatus | null;
  copyReason: string | null;
  independent: boolean;
  waitingFor: { id: string; title: string }[];
  undoAvailable: boolean;
  lastRun: { id: string; agent: string; status: string; createdAt: number; endedAt: number | null } | null;
};

/** Returns earlier open sub-tasks in the same project that a non-independent task must wait for. */
export function blockingOpenTasks(db: Db, projectId: string, beforeRowid: number | null, excludeChatId?: string): { id: string; title: string }[] {
  const rows = db.all<{ id: string; title: string }>(
    `SELECT c.id, c.title FROM chats c
     WHERE c.project_id = ? AND c.role = 'task' AND c.closed_at IS NULL
       ${excludeChatId ? 'AND c.id != ?' : ''}
       ${beforeRowid !== null ? 'AND c.rowid < ?' : ''}
       AND c.copy_status IN ('copying', 'open', 'accepting')
     ORDER BY c.rowid`,
    ...[projectId, ...(excludeChatId ? [excludeChatId] : []), ...(beforeRowid !== null ? [beforeRowid] : [])]);
  return rows;
}

/** Returns all sub-tasks of a coordinator chat with their current side-panel group. */
export function listSubtasks(db: Db, coordinatorChatId: string): SubtaskSummary[] {
  const rows = db.all<{
    rowid: number; id: string; title: string; projectId: string | null; closedAt: number | null;
    copyStatus: CopyStatus | null; copyReason: string | null; copyIndependent: number; acceptSnapshot: string | null;
  }>(
    `SELECT rowid, id, title, project_id AS projectId, closed_at AS closedAt,
            copy_status AS copyStatus, copy_reason AS copyReason,
            copy_independent AS copyIndependent, accept_snapshot AS acceptSnapshot
     FROM chats WHERE parent_chat_id = ? ORDER BY created_at DESC, rowid DESC`,
    coordinatorChatId);
  return rows.map((row) => {
    const lastRun = db.get<{ id: string; agent: string; status: string; createdAt: number; endedAt: number | null }>(
      `SELECT id, agent, status, created_at AS createdAt, ended_at AS endedAt
       FROM runs WHERE chat_id = ? AND kind != 'side' AND replaced_at IS NULL ORDER BY rowid DESC LIMIT 1`,
      row.id) ?? null;
    const lastAnswer = lastRun
      ? db.get<{ text: string }>("SELECT text FROM messages WHERE run_id = ? AND author != 'user' ORDER BY seq DESC LIMIT 1", lastRun.id)?.text ?? null
      : null;
    const queuedCount = db.get<{ c: number }>('SELECT count(*) AS c FROM queued_messages WHERE chat_id = ?', row.id)?.c ?? 0;
    const filesChanged = lastRun
      ? db.get<{ c: number }>('SELECT count(*) AS c FROM run_files WHERE run_id = ?', lastRun.id)?.c ?? 0
      : 0;
    const independent = row.copyIndependent === 1;
    const waitingFor = !independent && row.projectId && row.closedAt === null && lastRun?.status === 'queued'
      ? blockingOpenTasks(db, row.projectId, row.rowid, row.id)
      : [];
    const group = classifyTask({ closedAt: row.closedAt, lastRunStatus: lastRun?.status ?? null, lastAnswer, queuedCount });
    return {
      id: row.id, title: row.title, closedAt: row.closedAt, group, queuedCount, filesChanged,
      copyStatus: row.copyStatus, copyReason: row.copyReason, independent, waitingFor,
      undoAvailable: Boolean(row.acceptSnapshot), lastRun,
    };
  });
}
