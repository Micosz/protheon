import { constants, realpathSync } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { AppError } from './errors.ts';
import { NOFOLLOW_ANY, SKIP } from './snapshot.ts';

const MAX_TEXT = 1024 * 1024;
const MAX_IMAGE = 20 * 1024 * 1024;
export const MAX_PDF = 50 * 1024 * 1024;
const MAX_ENTRIES = 1000;
/** Not SVG: opened by itself, it could run script. */
export const images: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

const missing = () => new AppError(404, 'not_found', "This file can't be opened. It may have been moved or deleted");

/** A path inside the workspace, as text. Symlinks are refused when it is opened. */
function inside(path: string | null): string {
  if (!path) return '';
  if (/[\x00-\x1f\x7f]/.test(path) || path.split('/').some((part) => !part || part === '.' || part === '..' || SKIP.has(part.toLowerCase()))) throw missing();
  return path;
}

/** One folder of a workspace. */
export async function listFiles(workspace: string, path: string | null) {
  const folder = join(workspace, inside(path));
  try {
    // An agent can plant a symlink, and Protheon has no sandbox of its own.
    if (realpathSync.native(folder) !== folder) throw missing();
    const entries = (await readdir(folder, { withFileTypes: true }))
      .filter((entry) => (entry.isDirectory() || entry.isFile()) && !SKIP.has(entry.name.toLowerCase()) && entry.name !== '.DS_Store')
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name, 'th', { numeric: true }));
    return {
      more: Math.max(0, entries.length - MAX_ENTRIES),
      entries: await Promise.all(entries.slice(0, MAX_ENTRIES).map(async (entry) => ({
        name: entry.name, folder: entry.isDirectory(), size: entry.isFile() ? (await lstat(join(folder, entry.name))).size : null,
      }))),
    };
  } catch {
    throw missing();
  }
}

export async function readFileInside(workspace: string, path: string | null, maxBytes?: number) {
  const name = inside(path);
  const type = images[extname(name).toLowerCase()];
  const file = await open(join(workspace, name), constants.O_RDONLY | constants.O_NONBLOCK | NOFOLLOW_ANY).catch(() => { throw missing(); });
  try {
    const info = await file.stat();
    if (!info.isFile()) throw missing();
    const limit = maxBytes ?? (type ? MAX_IMAGE : MAX_TEXT);
    if (info.size > limit) throw new AppError(413, 'too_large', 'This file is too large to show here. Open it in Finder');
    return { type, data: await file.readFile() };
  } finally {
    await file.close();
  }
}

/** Checks whether a regular file exists inside workspace without following any symlink. Never throws. */
export async function fileExistsInside(workspace: string, path: string): Promise<boolean> {
  try {
    if (realpathSync.native(workspace) !== workspace) return false;
    const name = inside(path);
    if (!name) return false;
    const file = await open(join(workspace, name), constants.O_RDONLY | constants.O_NONBLOCK | NOFOLLOW_ANY);
    try {
      return (await file.stat()).isFile();
    } finally {
      await file.close();
    }
  } catch {
    return false;
  }
}
