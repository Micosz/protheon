import { realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { AppError } from './errors.ts';

export type WorkspaceRules = { home: string; dataDir: string; workspacesDir: string; forbidden: string[]; backupFolder?: () => string | null };

export const defaultForbidden = (home: string) => [
  join(home, 'Library'), '/System', '/Library', '/usr', '/bin', '/sbin', '/etc', '/private', '/Applications',
];

// Identity, not text: letter case, Unicode form and symlinks can all disguise a path.
const identity = (path: string) => {
  const { dev, ino } = statSync(path, { bigint: true });
  return `${dev}:${ino}`;
};

function chain(path: string): string[] {
  const ids = [identity(path)];
  for (let p = path; dirname(p) !== p; p = dirname(p)) ids.push(identity(dirname(p)));
  return ids;
}

function resolve(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}

const isInside = (child: string, parent: string) => chain(child).includes(identity(parent));

export function overlaps(a: string, b: string): boolean {
  try {
    return isInside(a, b) || isInside(b, a);
  } catch {
    return `${a}/`.startsWith(`${b}/`) || `${b}/`.startsWith(`${a}/`); // One of them is gone, so only the saved paths are left.
  }
}

export function checkWorkspace(input: string, rules: WorkspaceRules): string {
  const reject = (message: string) => new AppError(400, 'invalid_workspace', message);
  if (!isAbsolute(input) || /[\x00-\x1f\x7f]/.test(input)) throw reject('Enter the full path of the folder, such as /Users/me/Documents/work');
  const path = resolve(input);
  if (!path || !statSync(path).isDirectory()) throw reject('This folder was not found');
  // Codex 0.165.0 copies this character unescaped into the macOS sandbox rules.
  if (path.includes('"')) throw reject('A folder with " anywhere in its path does not work. Rename it first');

  const unsafe = reject('This folder holds system files or private data. Choose a folder made for the work');
  if (dirname(path) === path) throw unsafe;
  for (const kept of [rules.home, rules.dataDir, rules.workspacesDir]) {
    const real = resolve(kept);
    if (real && isInside(real, path)) throw unsafe;
  }
  const dataDir = resolve(rules.dataDir);
  if (dataDir && isInside(path, dataDir)) throw unsafe;

  const backups = rules.backupFolder?.();
  if (backups && overlaps(path, backups)) throw reject("This folder can't be used, because the agent could read the backups of every chat");

  const home = resolve(rules.home);
  const fromHome = home && isInside(path, home) ? relative(home, path) : '';
  if (fromHome.startsWith('.')) throw unsafe;
  // Google Drive, OneDrive and iCloud keep ordinary user folders inside ~/Library.
  if (/^Library\/(CloudStorage|Mobile Documents)\/[^/]+\/./.test(fromHome)) return path;
  for (const folder of rules.forbidden) {
    const real = resolve(folder);
    if (real && isInside(path, real)) throw unsafe;
  }
  return path;
}

/** Checks a saved workspace again, because the folder may have been removed or replaced. */
export function recheckWorkspace(saved: string, rules: WorkspaceRules) {
  if (!resolve(saved)) throw new AppError(409, 'workspace_missing', 'The folder of this chat was not found');
  if (checkWorkspace(saved, rules) !== saved) {
    throw new AppError(400, 'invalid_workspace', "The chat's folder now points somewhere else, so the task did not start");
  }
}
