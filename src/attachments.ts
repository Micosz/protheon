import { randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Db } from './db.ts';
import { AppError } from './errors.ts';

export type Attachment = { id: string; name: string; size: number; runId: string | null };

const MAX_SIZE = 25 * 1024 * 1024;
const MAX_PER_MESSAGE = 10;
const DAY = 24 * 60 * 60 * 1000;

function cleanName(header: unknown): string {
  let name: string;
  try {
    name = decodeURIComponent(String(header ?? '')).normalize('NFC');
  } catch {
    throw new AppError(400, 'invalid_input', "That file name can't be used");
  }
  // The quote is replaced for the same reason as in workspace paths.
  name = name.replace(/[/\\:"\p{Cc}\p{Cf}\p{Cs}]/gu, '_').replace(/^\.+/, '_').trim() || 'file';
  const extension = /\.[^.]{1,20}$/.exec(name)?.[0] ?? '';
  let stem = name.slice(0, name.length - extension.length);
  while (Buffer.byteLength(stem + extension) > 200) stem = [...stem].slice(0, -1).join('');
  return stem + extension;
}

/** Files live in attachments/<chat>/<attachment>/<name>, so names never meet each other. */
export function createAttachments(db: Db, dataDir: string) {
  const folderOf = (chatId: string, id = '') => join(dataDir, 'attachments', chatId, id);

  async function add(chatId: string, req: IncomingMessage): Promise<Attachment> {
    const name = cleanName(req.headers['x-file-name']);
    const tooLarge = new AppError(413, 'too_large', 'This file is larger than 25 MB');
    if (Number(req.headers['content-length']) > MAX_SIZE) throw tooLarge;
    const id = randomUUID();
    const folder = folderOf(chatId, id);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    let size = 0;
    const count = new Transform({
      transform(chunk: Buffer, _encoding, next) {
        size += chunk.length;
        next(size > MAX_SIZE ? tooLarge : null, chunk);
      },
    });
    try {
      await pipeline(req, count, createWriteStream(join(folder, name), { flags: 'wx', mode: 0o600 }));
      // Fails if the chat was deleted meanwhile.
      db.run('INSERT INTO attachments (id, chat_id, name, size, created_at) VALUES (?, ?, ?, ?, ?)', id, chatId, name, size, Date.now());
    } catch (error) {
      rmSync(folder, { recursive: true, force: true });
      throw error;
    }
    return { id, name, size, runId: null };
  }

  function remove(id: string) {
    const row = db.get<{ chat_id: string }>('SELECT chat_id FROM attachments WHERE id = ? AND run_id IS NULL', id);
    if (!row) throw new AppError(404, 'not_found', 'This attachment was not found');
    db.run('DELETE FROM attachments WHERE id = ?', id);
    rmSync(folderOf(row.chat_id, id), { recursive: true, force: true });
  }

  /** Call inside the transaction that saves the message. */
  function claim(chatId: string, ids: unknown, runId: string) {
    if (!Array.isArray(ids) || ids.length > MAX_PER_MESSAGE) throw new AppError(400, 'invalid_input', `A message can have up to ${MAX_PER_MESSAGE} files`);
    for (const id of ids) {
      const { changes } = db.run('UPDATE attachments SET run_id = ? WHERE id = ? AND chat_id = ? AND run_id IS NULL', runId, String(id), chatId);
      if (changes !== 1) throw new AppError(400, 'invalid_input', 'An attachment is missing. Attach it again');
    }
  }

  return {
    add, remove, claim,
    list: (chatId: string) => db.all<Attachment>(
      'SELECT id, name, size, run_id AS runId FROM attachments WHERE chat_id = ? ORDER BY created_at, rowid', chatId),
    /** Real paths of the files sent with a message. */
    paths: (chatId: string, promptSeq: number) => db.all<{ id: string; name: string }>(
      `SELECT id, name FROM attachments
       WHERE run_id = (SELECT run_id FROM messages WHERE chat_id = ? AND seq = ?) ORDER BY created_at, rowid`, chatId, promptSeq)
      .map(({ id, name }) => join(folderOf(chatId, id), name))
      .filter((path) => existsSync(path)) // A restored chat has the names, not the files.
      .map((path) => realpathSync.native(path)),
    forgetChat: (chatId: string) => rmSync(folderOf(chatId), { recursive: true, force: true }),
    cleanUp(now = Date.now()) {
      for (const { id } of db.all<{ id: string }>('SELECT id FROM attachments WHERE run_id IS NULL AND created_at < ?', now - DAY)) remove(id);
    },
  };
}
export type Attachments = ReturnType<typeof createAttachments>;
