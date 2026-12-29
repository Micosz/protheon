import { randomUUID } from 'node:crypto';
import type { Attachments } from './attachments.ts';
import type { Db } from './db.ts';
import { AppError } from './errors.ts';

const MARK = ' (branch)';
const MAX_TITLE = 200;

/**
 * Copies the finished part of a chat to a new one, up to and including a run. Returns the new chat's ID.
 * The copy has no agent sessions, so each agent gets the copied history with its first message.
 */
export function forkChat(db: Db, attachments: Attachments, chatId: string, upToRunId?: string): string {
  const runs = db.all<{ id: string }>(
    "SELECT id FROM runs WHERE chat_id = ? AND status NOT IN ('queued', 'running') AND replaced_at IS NULL ORDER BY rowid", chatId);
  if (upToRunId !== undefined) {
    const last = runs.findIndex(({ id }) => id === upToRunId);
    if (last < 0) throw new AppError(400, 'invalid_input', 'Only a finished answer of this chat can start a branch');
    runs.length = last + 1;
  }
  const { title } = db.get<{ title: string }>('SELECT title FROM chats WHERE id = ?', chatId)!;
  // A cut in the middle of an emoji would leave half of it.
  const name = title.slice(0, MAX_TITLE - MARK.length).replace(/[\uD800-\uDBFF]$/, '') + MARK;
  const copyId = randomUUID();
  const now = Date.now();
  try {
    db.transaction(() => {
      db.run(`INSERT INTO chats (id, title, workspace, project_id, created_at, updated_at)
              SELECT ?, ?, workspace, project_id, ?, ? FROM chats WHERE id = ?`, copyId, name, now, now, chatId);
      for (const { id } of runs) {
        const runId = randomUUID();
        // No snapshots: files are restored from the first chat.
        db.run(`INSERT INTO runs (id, chat_id, agent, model, effort, kind, status, error_code, error_message, prompt_seq, created_at, started_at, ended_at)
                SELECT ?, ?, agent, model, effort, kind, status, error_code, error_message, prompt_seq, created_at, started_at, ended_at FROM runs WHERE id = ?`, runId, copyId, id);
        db.run(`INSERT INTO messages (chat_id, seq, run_id, author, kind, text, partial, created_at)
                SELECT ?, seq, ?, author, kind, text, partial, created_at FROM messages WHERE run_id = ? ORDER BY seq`, copyId, runId, id);
        attachments.copy(id, copyId, runId);
      }
    });
  } catch (error) {
    attachments.forgetChat(copyId);
    throw error;
  }
  return copyId;
}
