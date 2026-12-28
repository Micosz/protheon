import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Agent, AgentName, Agents } from './agent.ts';
import type { Db } from './db.ts';
import { AppError } from './errors.ts';
import { childEnv, signalGroup, startTime, stopLeftover } from './process-group.ts';
import { overlaps, recheckWorkspace, type WorkspaceRules } from './workspace.ts';

export type RunEvent = { id: number; chatId: string; runId: string; type: string; payload: unknown; createdAt: number };
type Chat = { id: string; workspace: string; network: boolean };
type Active = { workspace: string; stop(reason: 'stopped' | 'timeout'): void; done: Promise<void> };

const DAY = 24 * 60 * 60 * 1000;

export function createRunner(options: {
  db: Db;
  dataDir: string;
  agents: Agents;
  rules: WorkspaceRules;
  stopDelayMs: number;
  timeoutMs: number;
  onEvent(event: RunEvent): void;
}) {
  const { db, agents, rules } = options;
  const runsDir = join(options.dataDir, 'runs');
  const active = new Map<string, Active>();
  let closing = false;

  const saveEvent = (chatId: string, runId: string, type: string, payload: unknown): RunEvent => {
    const createdAt = Date.now();
    const { lastInsertRowid } = db.run(
      'INSERT INTO run_events (run_id, type, payload, created_at) VALUES (?, ?, ?, ?)',
      runId, type, JSON.stringify(payload), createdAt);
    return { id: Number(lastInsertRowid), chatId, runId, type, payload, createdAt };
  };

  const addMessage = (chatId: string, runId: string, author: string, text: string, partial: boolean) => {
    const { seq } = db.get<{ seq: number }>('SELECT coalesce(max(seq), 0) + 1 AS seq FROM messages WHERE chat_id = ?', chatId)!;
    db.run(
      `INSERT INTO messages (chat_id, seq, run_id, author, kind, text, partial, created_at)
       VALUES (?, ?, ?, ?, 'chat', ?, ?, ?)`,
      chatId, seq, runId, author, text, partial ? 1 : 0, Date.now());
    return seq;
  };

  function finish(chatId: string, runId: string, agent: string, result: {
    status: 'succeeded' | 'failed' | 'stopped';
    code?: string;
    message?: string;
    sessionId?: string | null;
  }) {
    const events = db.transaction(() => {
      const ok = result.status === 'succeeded';
      const text = db.all<{ payload: string }>("SELECT payload FROM run_events WHERE run_id = ? AND type = 'text' ORDER BY id", runId)
        .map((row) => JSON.parse(row.payload).text).join('\n\n');
      const { prompt_seq } = db.get<{ prompt_seq: number }>('SELECT prompt_seq FROM runs WHERE id = ?', runId)!;
      const seen = text ? addMessage(chatId, runId, agent, text, !ok) : prompt_seq;
      db.run(
        `INSERT INTO agent_state (chat_id, agent, session_id, seen_seq) VALUES (?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET session_id = excluded.session_id, seen_seq = excluded.seen_seq`,
        chatId, agent, ok ? result.sessionId ?? null : null, ok ? seen : 0);
      db.run(
        `UPDATE runs SET status = ?, error_code = ?, error_message = ?, pid = NULL, pid_started = NULL, ended_at = ? WHERE id = ?`,
        result.status, result.code ?? null, result.message ?? null, Date.now(), runId);
      db.run('UPDATE chats SET updated_at = ? WHERE id = ?', Date.now(), chatId);
      const saved = [];
      if (result.code) saved.push(saveEvent(chatId, runId, 'error', { code: result.code, message: result.message }));
      saved.push(saveEvent(chatId, runId, 'status', { status: result.status }));
      return saved;
    });
    rmSync(join(runsDir, runId), { recursive: true, force: true });
    events.forEach(options.onEvent);
  }

  async function send(chatId: string, agentName: AgentName, text: string): Promise<string> {
    const agent = agents[agentName];
    if (!agent) throw new AppError(503, 'agent_missing', 'ยังใช้ AI ตัวนี้ไม่ได้');
    const { problem } = await agent.check();
    if (problem) throw new AppError(503, problem.code, problem.message);
    if (closing) throw new AppError(503, 'starting', 'Samut กำลังปิด');
    // Read after the check: the chat may have been changed or deleted meanwhile.
    const row = db.get<{ id: string; workspace: string; network: number }>('SELECT id, workspace, network FROM chats WHERE id = ?', chatId);
    if (!row) throw new AppError(404, 'not_found', 'ไม่พบแชตนี้');
    const chat: Chat = { ...row, network: Boolean(row.network) };
    recheckWorkspace(chat.workspace, rules);
    if (db.get("SELECT 1 FROM runs WHERE chat_id = ? AND status IN ('queued', 'running')", chat.id)) {
      throw new AppError(409, 'run_active', 'แชตนี้กำลังทำงานอยู่');
    }
    if ([...active.values()].some((run) => overlaps(run.workspace, chat.workspace))) {
      throw new AppError(409, 'workspace_busy', 'อีกแชตกำลังใช้โฟลเดอร์นี้อยู่ กรุณารอให้เสร็จก่อน');
    }

    const runId = randomUUID();
    mkdirSync(join(runsDir, runId), { recursive: true, mode: 0o700 });
    const runDir = realpathSync.native(join(runsDir, runId));
    const event = db.transaction(() => {
      const now = Date.now();
      db.run(
        `INSERT INTO runs (id, chat_id, agent, kind, status, created_at, started_at) VALUES (?, ?, ?, 'chat', 'running', ?, ?)`,
        runId, chat.id, agentName, now, now);
      db.run('UPDATE runs SET prompt_seq = ? WHERE id = ?', addMessage(chat.id, runId, 'user', text, false), runId);
      db.run('UPDATE chats SET updated_at = ? WHERE id = ?', now, chat.id);
      return saveEvent(chat.id, runId, 'status', { status: 'running' });
    });
    options.onEvent(event);
    start(chat, runId, runDir, agentName, agent, text);
    return runId;
  }

  function start(chat: Chat, runId: string, runDir: string, agentName: AgentName, agent: Agent, text: string) {
    const previous = db.get<{ session_id: string | null }>(
      'SELECT session_id FROM agent_state WHERE chat_id = ? AND agent = ?', chat.id, agentName);
    const resumed = previous?.session_id ?? null;
    const { file, args, env } = agent.command({ sessionId: resumed, runDir, network: chat.network });

    const child = spawn(file, args, { cwd: chat.workspace, env: { ...childEnv(runDir), ...env }, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const { pid } = child;
    // The prompt is sent only after the ID is saved, so an agent that Samut cannot find later never got work.
    if (pid) db.run('UPDATE runs SET pid = ?, pid_started = ? WHERE id = ?', pid, startTime(pid), runId);

    let sessionId: string | null = null;
    let completed = false;
    let failure: string | undefined;
    let stderr = '';
    let reason: 'stopped' | 'timeout' | undefined;
    let ended = false;
    const timers: NodeJS.Timeout[] = [];
    const { promise: done, resolve } = Promise.withResolvers<void>();

    const stop = (why: 'stopped' | 'timeout') => {
      if (reason || ended || !pid) return;
      reason = why;
      signalGroup(pid, 'SIGINT');
      timers.push(setTimeout(signalGroup, options.stopDelayMs, pid, 'SIGTERM'));
      timers.push(setTimeout(signalGroup, options.stopDelayMs * 2, pid, 'SIGKILL'));
    };
    timers.push(setTimeout(stop, options.timeoutMs, 'timeout'));
    active.set(runId, { workspace: chat.workspace, stop, done });

    const readLine = (line: string) => {
      if (!line.trim()) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        console.error(`[${agentName}]`, JSON.stringify(line.slice(0, 500)));
        return;
      }
      for (const output of agent.parse(parsed)) {
        if (output.type === 'session') sessionId = output.sessionId;
        else if (output.type === 'completed') completed = true;
        else if (output.type === 'failed') failure = output.message;
        else options.onEvent(saveEvent(chat.id, runId, output.type, output.payload));
      }
    };
    // Not node:readline, which also splits on U+2028 inside a JSON string.
    let rest = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop()!;
      lines.forEach(readLine);
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-2000);
      console.error(`[${agentName}]`, JSON.stringify(chunk.slice(0, 500)));
    });
    child.stdin.on('error', () => {}); // The agent may exit before reading everything.

    const end = (exitCode: number | null) => {
      if (ended) return;
      ended = true;
      timers.forEach(clearTimeout);
      readLine(rest);
      if (reason === 'stopped') finish(chat.id, runId, agentName, { status: 'stopped' });
      else if (reason === 'timeout') finish(chat.id, runId, agentName, { status: 'failed', code: 'timeout', message: 'งานใช้เวลานานเกินกำหนด จึงถูกหยุด' });
      else if (resumed && !sessionId && exitCode !== 0) finish(chat.id, runId, agentName, { status: 'failed', code: 'session_missing', message: 'AI เปิดบทสนทนาเดิมไม่ได้ ส่งข้อความอีกครั้งเพื่อเริ่มบทสนทนาใหม่' });
      else if (failure !== undefined || exitCode !== 0) finish(chat.id, runId, agentName, { status: 'failed', code: 'agent_failed', message: failure || stderr.trim().split('\n').at(-1) || 'AI หยุดทำงานก่อนเสร็จ' });
      else if (!completed) finish(chat.id, runId, agentName, { status: 'failed', code: 'bad_output', message: 'อ่านคำตอบจาก AI ไม่ได้' });
      else finish(chat.id, runId, agentName, { status: 'succeeded', sessionId });
      active.delete(runId);
      resolve();
    };
    child.on('error', (error) => {
      console.error(`[${agentName}]`, error.message);
      if (!pid) end(null);
    });
    child.on('exit', () => {
      // Anything the agent left running could still change files.
      if (pid) signalGroup(pid, 'SIGKILL');
      timers.push(setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, 1000));
    });
    child.on('close', end);
    child.stdin.end(text);
  }

  async function recover() {
    const leftovers = db.all<{ id: string; chat_id: string; agent: string; pid: number | null; pid_started: string | null; started_at: number }>(
      "SELECT id, chat_id, agent, pid, pid_started, started_at FROM runs WHERE status IN ('queued', 'running')");
    for (const run of leftovers) if (run.pid) await stopLeftover(run.pid, run.pid_started ?? '', run.started_at);
    for (const run of leftovers) {
      finish(run.chat_id, run.id, run.agent, { status: 'failed', code: 'interrupted', message: 'Samut ปิดไประหว่างทำงาน' });
    }
    rmSync(runsDir, { recursive: true, force: true });
    db.run("DELETE FROM run_events WHERE type = 'command' AND created_at < ?", Date.now() - 30 * DAY);
  }

  return {
    send,
    recover,
    stop: (runId: string) => active.get(runId)?.stop('stopped'),
    async stopAll() {
      closing = true;
      const runs = [...active.values()];
      runs.forEach((run) => run.stop('stopped'));
      await Promise.all(runs.map((run) => run.done));
    },
  };
}
