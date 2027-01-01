import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statfsSync, unlinkSync } from 'node:fs';
import { chmod, open, readFile, readlink, rename, rm, symlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { AppError } from './errors.ts';
import { killTree } from './process-group.ts';
import { NOFOLLOW_ANY, SKIP, type SnapshotResult, type Snapshots } from './snapshot.ts';
import { recheckWorkspace, type WorkspaceRules } from './workspace.ts';

export const DEFAULT_COPY_TIMEOUT_MS = 30_000;
export const DEFAULT_MIN_FREE_BYTES = 256 * 1024 * 1024;

export type CopyCommand = (src: string, dest: string) => { file: string; args: string[] };

const defaultCopyCommand: CopyCommand = (src, dest) => ({
  file: 'cp',
  args: process.platform === 'darwin' ? ['-cR', src, dest] : ['-a', src, dest],
});

export const copiesRoot = (workspacesDir: string) => join(workspacesDir, 'copies');
export const copyPath = (workspacesDir: string, projectId: string, taskChatId: string) =>
  join(copiesRoot(workspacesDir), projectId, taskChatId);
export const partialCopyPath = (workspacesDir: string, projectId: string, taskChatId: string) =>
  join(copiesRoot(workspacesDir), projectId, `${taskChatId}.partial`);

/** Removes only `.partial` temporary copy folders left by a crash, keeping completed copies intact. */
export function cleanPartialCopies(workspacesDir: string) {
  const root = copiesRoot(workspacesDir);
  if (!existsSync(root)) return;
  for (const projectEntry of readdirSync(root, { withFileTypes: true })) {
    if (!projectEntry.isDirectory()) continue;
    const projectDir = join(root, projectEntry.name);
    for (const entry of readdirSync(projectDir, { withFileTypes: true })) {
      if (entry.name.endsWith('.partial')) {
        rmSync(join(projectDir, entry.name), { recursive: true, force: true });
      }
    }
  }
}

export function removeFolderCopy(copyDir: string | null | undefined) {
  if (!copyDir) return;
  rmSync(copyDir, { recursive: true, force: true });
}

/**
 * Copies `realWorkspace` into `<workspacesDir>/copies/<projectId>/<taskChatId>/` via a `.partial` folder
 * using `cp -cR` on macOS, with a free-space pre-check and a hard timeout.
 */
export async function createFolderCopy(options: {
  realWorkspace: string;
  workspacesDir: string;
  projectId: string;
  taskChatId: string;
  rules: WorkspaceRules;
  timeoutMs?: number;
  minFreeBytes?: number;
  copyCommand?: CopyCommand;
}): Promise<string> {
  const { realWorkspace, workspacesDir, projectId, taskChatId, rules } = options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_COPY_TIMEOUT_MS;
  const minFreeBytes = options.minFreeBytes ?? DEFAULT_MIN_FREE_BYTES;
  const cmd = (options.copyCommand ?? defaultCopyCommand);

  recheckWorkspace(realWorkspace, rules);
  const parentDir = join(copiesRoot(workspacesDir), projectId);
  mkdirSync(parentDir, { recursive: true, mode: 0o700 });

  // cp -c can silently fall back to a full copy, so verify free space before starting.
  const { bavail, bsize } = statfsSync(parentDir);
  const freeBytes = Number(bavail) * Number(bsize);
  if (freeBytes < minFreeBytes) {
    throw new AppError(507, 'disk_full', 'Not enough free disk space to copy the project folder');
  }

  const partial = partialCopyPath(workspacesDir, projectId, taskChatId);
  const finalDir = copyPath(workspacesDir, projectId, taskChatId);
  rmSync(partial, { recursive: true, force: true });
  rmSync(finalDir, { recursive: true, force: true });

  const { file, args } = cmd(realWorkspace, partial);
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(file, args, { detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      let timedOut = false;
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-1000); });
      const timer = setTimeout(() => {
        timedOut = true;
        if (child.pid) killTree(child.pid);
        else child.kill('SIGKILL');
      }, timeoutMs);
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(new AppError(500, 'copy_failed', `Could not copy the project folder: ${error.message}`));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (timedOut) {
          reject(new AppError(504, 'copy_timeout', `Copying the project folder timed out after ${Math.round(timeoutMs / 1000)} seconds`));
        } else if (code !== 0) {
          const detail = stderr.trim().split('\n').at(-1);
          reject(new AppError(500, 'copy_failed', detail ? `Could not copy the project folder: ${detail}` : 'Could not copy the project folder'));
        } else {
          resolve();
        }
      });
    });
    renameSync(partial, finalDir);
    const resolved = realpathSync.native(finalDir);
    recheckWorkspace(resolved, rules);
    return resolved;
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
    rmSync(finalDir, { recursive: true, force: true });
    throw error;
  }
}

export type CopyConflict = {
  path: string;
  kind: 'edit_edit' | 'edit_delete' | 'add_add';
  copyChange: 'added' | 'changed' | 'deleted';
  realChange: 'added' | 'changed' | 'deleted';
};

export type CopyInspection = {
  copySnapshot: string;
  realSnapshot: string;
  added: string[];
  changed: string[];
  deleted: string[];
  conflicts: CopyConflict[];
  skippedLarge: string[];
  packageNotice: boolean;
  copyEntries: { oldMode: string; mode: string; oldOid: string; oid: string; status: string; path: string }[];
};

const PACKAGE_FILES = new Set([
  'package.json', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'bun.lock',
  'requirements.txt', 'pyproject.toml', 'pipfile.lock', 'poetry.lock',
  'cargo.toml', 'cargo.lock', 'go.mod', 'go.sum', 'gemfile.lock', 'composer.lock',
]);

const changeLabel = (status: string): 'added' | 'changed' | 'deleted' =>
  status === 'A' ? 'added' : status === 'D' ? 'deleted' : 'changed';

type Compared = Pick<CopyInspection, 'conflicts' | 'copyEntries'> & { baseSkipped: string[]; realEntries: Map<string, CopyInspection['copyEntries'][number]> };

/** Lists what changed from `base` to `wanted`, and where the real folder changed too. */
async function compareThree(snapshots: Snapshots, realWorkspace: string, base: string, wanted: SnapshotResult, real: string): Promise<Compared> {
  const [baseSkipped, wantedEntries, realChanges] = await Promise.all([
    snapshots.skippedIn(realWorkspace, base),
    snapshots.compare(realWorkspace, base, wanted.id),
    snapshots.compare(realWorkspace, base, real),
  ]);
  const skipped = new Set([...baseSkipped, ...wanted.skipped]);
  const copyEntries = wantedEntries.filter((entry) => !skipped.has(entry.path));
  const realEntries = new Map(realChanges.map((entry) => [entry.path, entry]));
  const conflicts: CopyConflict[] = [];
  for (const c of copyEntries) {
    const r = realEntries.get(c.path);
    if (!r) continue;
    if (c.status === 'D' && r.status === 'D') continue;
    if (c.status !== 'D' && r.status !== 'D' && c.oid === r.oid && c.mode === r.mode) continue;
    const kind: CopyConflict['kind'] = c.status === 'A' && r.status === 'A'
      ? 'add_add'
      : (c.status === 'D' || r.status === 'D') ? 'edit_delete' : 'edit_edit';
    conflicts.push({ path: c.path, kind, copyChange: changeLabel(c.status), realChange: changeLabel(r.status) });
  }
  return { conflicts, copyEntries, baseSkipped, realEntries };
}

/** Compares base, copy and real folder to list changes, 3-way conflicts, large skipped files and package notices. */
export async function inspectCopy(options: {
  snapshots: Snapshots;
  realWorkspace: string;
  copyWorkspace: string;
  baseSnapshot: string;
}): Promise<CopyInspection & Compared> {
  const { snapshots, realWorkspace, copyWorkspace, baseSnapshot } = options;
  if (!existsSync(copyWorkspace)) throw new AppError(404, 'copy_missing', 'The copy folder of this task was not found');
  if (!await snapshots.exists(realWorkspace, baseSnapshot)) {
    throw new AppError(404, 'not_found', 'The base snapshot of this copy is gone');
  }
  const [copyNow, realNow] = await Promise.all([snapshots.take(copyWorkspace, realWorkspace), snapshots.take(realWorkspace)]);
  const compared = await compareThree(snapshots, realWorkspace, baseSnapshot, copyNow, realNow.id);
  const named = (...status: string[]) => compared.copyEntries.filter((entry) => status.includes(entry.status)).map((entry) => entry.path);
  return {
    ...compared,
    copySnapshot: copyNow.id,
    realSnapshot: realNow.id,
    added: named('A'),
    changed: named('M', 'T'),
    deleted: named('D'),
    skippedLarge: [...new Set([...compared.baseSkipped, ...copyNow.skipped])].sort(),
    packageNotice: compared.copyEntries.some(({ path }) => PACKAGE_FILES.has(basename(path).toLowerCase())),
  };
}

/** Validates a relative path and walks every parent in `realWorkspace` without following symlinks. */
function assertSafeRealTarget(realWorkspace: string, relPath: string, createParents: boolean): string {
  if (!relPath || isAbsolute(relPath) || relPath.includes('\0')) {
    throw new AppError(400, 'unsafe_path', `Unsafe path: ${relPath}`);
  }
  const parts = relPath.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..' || SKIP.has(p.toLowerCase()))) {
    throw new AppError(400, 'unsafe_path', `Unsafe path: ${relPath}`);
  }
  if (realpathSync.native(realWorkspace) !== realWorkspace) {
    throw new AppError(400, 'unsafe_path', 'The project folder now points somewhere else');
  }
  let cur = realWorkspace;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = join(cur, parts[i]!);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (!st) {
      if (!createParents) return join(realWorkspace, relPath);
      mkdirSync(cur);
    } else if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new AppError(400, 'unsafe_path', `Refused to follow symlink or non-directory at ${parts.slice(0, i + 1).join('/')}`);
    }
    if (realpathSync.native(cur) !== cur) {
      throw new AppError(400, 'unsafe_path', `Refused to follow symlink at ${parts.slice(0, i + 1).join('/')}`);
    }
  }
  return join(cur, parts.at(-1)!);
}

type FileState = { oid: string; mode: string } | null;

/** What is at `full` now, in the form a snapshot has it. */
async function stateOf(full: string): Promise<FileState> {
  const st = lstatSync(full, { throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isFile() && !st.isSymbolicLink()) return { oid: '', mode: 'other' };
  const data = st.isFile() ? await readFile(full) : await readlink(full, 'buffer');
  const oid = createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex');
  return { oid, mode: st.isSymbolicLink() ? '120000' : st.mode & 0o111 ? '100755' : '100644' };
}

export class MergeConflictError extends AppError {
  conflicts: CopyConflict[];
  constructor(conflicts: CopyConflict[]) {
    super(409, 'merge_conflict', 'Some files changed in both the copy and the project folder. Choose a version for each file or redo the task');
    this.conflicts = conflicts;
  }
}

/**
 * Writes the chosen changes into the real folder. Everything is checked before the first write, and each file again right before its own,
 * so a file that someone saved meanwhile is never overwritten.
 */
async function applyChanges(snapshots: Snapshots, realWorkspace: string, compared: Compared, choices: Record<string, 'copy' | 'real'>, beforeWrite: () => void) {
  const toApply = compared.copyEntries.filter((entry) => choices[entry.path] !== 'real');
  const deletes = toApply.filter((entry) => entry.status === 'D');
  const writes = toApply.filter((entry) => entry.status !== 'D');
  const blobs = writes.length ? await snapshots.readBlobs(realWorkspace, writes.map((entry) => entry.oid)) : [];

  const check = async (entry: (typeof toApply)[number], createParents: boolean) => {
    const full = assertSafeRealTarget(realWorkspace, entry.path, createParents);
    const real = compared.realEntries.get(entry.path);
    const expected: FileState = real
      ? real.status === 'D' ? null : { oid: real.oid, mode: real.mode }
      : entry.status === 'A' ? null : { oid: entry.oldOid, mode: entry.oldMode };
    if (real && expected?.mode === '120000') throw new AppError(400, 'unsafe_path', `Refused to replace a new link at ${entry.path}`);
    const now = await stateOf(full);
    if (now?.oid !== expected?.oid || now?.mode !== expected?.mode) {
      throw new AppError(409, 'workspace_changed', `${entry.path} in the project folder has changed. Check it and try again`);
    }
    return full;
  };

  for (const [i, entry] of writes.entries()) {
    if (entry.mode !== '120000') continue;
    const target = blobs[i]!.toString('utf8');
    const resolved = resolve(dirname(join(realWorkspace, entry.path)), target);
    if (isAbsolute(target) || (resolved !== realWorkspace && !resolved.startsWith(`${realWorkspace}/`))) {
      throw new AppError(400, 'unsafe_path', `Refused to create a link that leaves the project folder: ${entry.path}`);
    }
  }
  // A path that a delete makes free, such as `a` before `a/b`, can only be checked after that delete. A Mac's disk does not mind letter case.
  const freed = deletes.map((entry) => entry.path.toLowerCase());
  const waits = (path: string) => freed.some((gone) => gone === path || gone.startsWith(`${path}/`) || path.startsWith(`${gone}/`));
  for (const entry of deletes) await check(entry, false);
  for (const entry of writes) if (!waits(entry.path.toLowerCase())) await check(entry, false);

  beforeWrite();
  for (const entry of deletes) {
    const full = await check(entry, false);
    if (!lstatSync(full, { throwIfNoEntry: false })) continue;
    unlinkSync(full);
    for (let parent = dirname(full); parent !== realWorkspace; parent = dirname(parent)) {
      try { rmdirSync(parent); } catch { break; }
    }
  }
  for (const [i, entry] of writes.entries()) {
    const full = await check(entry, true);
    const existing = lstatSync(full, { throwIfNoEntry: false });
    const temporary = join(dirname(full), `.protheon-accept-${randomUUID()}`);
    try {
      if (entry.mode === '120000') await symlink(blobs[i]!, temporary);
      else {
        const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW_ANY, 0o600);
        try {
          await file.writeFile(blobs[i]!);
        } finally {
          await file.close();
        }
        const baseMode = existing?.isFile() ? existing.mode & 0o666 : 0o644;
        await chmod(temporary, entry.mode === '100755' ? baseMode | ((baseMode & 0o444) >> 2) : baseMode);
      }
      await check(entry, false);
      await rename(temporary, full);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }
  const named = (...status: string[]) => toApply.filter((entry) => status.includes(entry.status)).map((entry) => entry.path);
  return { added: named('A'), changed: named('M', 'T'), deleted: named('D') };
}

/** Copies accepted changes from the copy into the real folder. Calls `onBeforeWrite` with a snapshot of the real folder before the first write. */
export async function applyCopyChanges(options: {
  snapshots: Snapshots;
  realWorkspace: string;
  copyWorkspace: string;
  baseSnapshot: string;
  choices?: Record<string, 'copy' | 'real'>;
  rules: WorkspaceRules;
  onBeforeWrite: (realSnapshot: string) => void;
}) {
  const { snapshots, realWorkspace, copyWorkspace, baseSnapshot, choices = {}, rules, onBeforeWrite } = options;
  recheckWorkspace(realWorkspace, rules);
  recheckWorkspace(copyWorkspace, rules);
  const plan = await inspectCopy({ snapshots, realWorkspace, copyWorkspace, baseSnapshot });
  if (plan.conflicts.some((c) => choices[c.path] !== 'copy' && choices[c.path] !== 'real')) throw new MergeConflictError(plan.conflicts);
  const accepted = await applyChanges(snapshots, realWorkspace, plan, choices, () => onBeforeWrite(plan.realSnapshot));
  return { accepted, skippedLarge: plan.skippedLarge, packageNotice: plan.packageNotice };
}

/** Takes back one accept. Files that nobody touched since go back, and everything else in the folder stays. */
export async function undoAccept(options: { snapshots: Snapshots; realWorkspace: string; before: string; after: string; rules: WorkspaceRules }) {
  const { snapshots, realWorkspace, before, after, rules } = options;
  recheckWorkspace(realWorkspace, rules);
  const present = await snapshots.take(realWorkspace);
  const wanted = { id: before, skipped: await snapshots.skippedIn(realWorkspace, before) };
  const compared = await compareThree(snapshots, realWorkspace, after, wanted, present.id);
  if (compared.conflicts.length) {
    const names = compared.conflicts.slice(0, 5).map((c) => c.path).join(', ') + (compared.conflicts.length > 5 ? ` and ${compared.conflicts.length - 5} more` : '');
    throw new AppError(409, 'workspace_changed', `Nothing was undone, because these files have changed since: ${names}`);
  }
  await applyChanges(snapshots, realWorkspace, compared, {}, () => {});
}
