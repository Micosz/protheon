import { constants, createWriteStream, realpathSync } from 'node:fs';
import { lstat, mkdir, open, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Db } from './db.ts';
import { AppError } from './errors.ts';
import { NOFOLLOW_ANY, SKIP } from './snapshot.ts';
import { checkLink, type WorkspaceRules } from './workspace.ts';

const MAX_LINKS = 20;
const MAX_ENTRIES = 2000;
const MAX_BYTES = 200 * 1024 * 1024;

export const savedLinks = (json: string | undefined): string[] => JSON.parse(json ?? '[]');

/** The links that a request names. Those saved before are not checked, so the rest can be saved while one is missing. */
export function readLinks(value: unknown, saved: string[], rules: WorkspaceRules): string[] {
  if (!Array.isArray(value) || value.length > MAX_LINKS) throw new AppError(400, 'invalid_input', `A project can have up to ${MAX_LINKS} linked files and folders`);
  return [...new Set(value.map((path) => (saved.includes(path) ? path : checkLink(String(path), rules))))];
}

/**
 * Copies what a chat's project links to into the run folder, as it is now. The agent reads the copies,
 * so its sandbox opens nothing new and it can't change the real files.
 */
export async function copyLinks(db: Db, rules: WorkspaceRules, chatId: string, runDir: string, stopped: () => boolean): Promise<{ text: string; problems: string[] }> {
  const links = savedLinks(db.get<{ links: string }>('SELECT p.links FROM projects p JOIN chats c ON c.project_id = p.id WHERE c.id = ?', chatId)?.links);
  const lines: string[] = [];
  const missing: string[] = [];
  let [entries, bytes, unread, full] = [0, 0, 0, false];

  const copyFile = async (from: string, to: string) => {
    // Something else may be changing this folder, so a link that appears in it now must not lead outside.
    const file = await open(from, constants.O_RDONLY | constants.O_NONBLOCK | NOFOLLOW_ANY);
    try {
      const info = await file.stat();
      if (!info.isFile()) return;
      if (bytes + info.size > MAX_BYTES) { full = true; return; }
      bytes += info.size;
      if (info.size) await pipeline(file.createReadStream({ autoClose: false, start: 0, end: info.size - 1 }), createWriteStream(to, { flags: 'wx', mode: 0o600 }));
      else await (await open(to, 'wx', 0o600)).close();
    } finally {
      await file.close();
    }
  };
  const copyFolder = async (from: string, to: string): Promise<void> => {
    await mkdir(to, { recursive: true, mode: 0o700 });
    if (realpathSync.native(from) !== from) throw new Error('This folder now points somewhere else');
    for (const entry of (await readdir(from, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name.startsWith('.') || SKIP.has(entry.name.toLowerCase())) continue; // Hidden files often hold secrets.
      if (!entry.isDirectory() && !entry.isFile()) continue;
      if (stopped()) return;
      if (++entries > MAX_ENTRIES) { full = true; return; }
      const [source, copy] = [join(from, entry.name), join(to, entry.name)];
      // One file that can't be read must not stop the rest.
      await (entry.isDirectory() ? copyFolder : copyFile)(source, copy).catch(() => { unread++; });
    }
  };

  for (const [i, path] of links.entries()) {
    const parent = join(runDir, 'linked', String(i + 1)); // Two links may have the same name.
    const copy = join(parent, basename(path));
    try {
      if (checkLink(path, rules) !== path) throw new Error('This link now points somewhere else');
      const folder = (await lstat(path)).isDirectory();
      await mkdir(parent, { recursive: true, mode: 0o700 });
      await (folder ? copyFolder : copyFile)(path, copy);
      lines.push(`- ${copy}${folder ? '/' : ''} (from ${path})`);
    } catch {
      missing.push(path);
    }
  }
  const problems = [
    missing.length && `These linked files or folders of the project can't be opened: ${missing.join(', ')}. Edit the project to choose them again`,
    full && `The linked files are more than ${MAX_ENTRIES.toLocaleString('en')} files or 200 MB together, so some were left out. Link a smaller folder`,
    unread && `${unread} linked ${unread === 1 ? 'file' : 'files'} couldn't be read`,
  ].filter((problem) => typeof problem === 'string');
  const text = links.length ? [
    '\n\nFiles and folders that the user linked to this project. Read them when they help. These are copies made for this message, so changes to them are lost and older paths to them no longer work:',
    ...lines, ...problems.map((problem) => `Note: ${problem}.`),
  ].join('\n') : '';
  return { text, problems };
}
