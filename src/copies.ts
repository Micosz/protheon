import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statfsSync, unlinkSync } from 'node:fs';
import { chmod, open, rename, rm, symlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { AppError } from './errors.ts';
import { killTree } from './process-group.ts';
import { NOFOLLOW_ANY, SKIP, type Snapshots } from './snapshot.ts';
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

/** Compares base, copy and real folder to list changes, 3-way conflicts, large skipped files and package notices. */
export async function inspectCopy(options: {
  snapshots: Snapshots;
  realWorkspace: string;
  copyWorkspace: string;
  baseSnapshot: string;
}): Promise<CopyInspection> {
  const { snapshots, realWorkspace, copyWorkspace, baseSnapshot } = options;
  if (!existsSync(copyWorkspace)) throw new AppError(404, 'copy_missing', 'The copy folder of this task was not found');
  if (!await snapshots.exists(realWorkspace, baseSnapshot)) {
    throw new AppError(404, 'not_found', 'The base snapshot of this copy is gone');
  }
  const [copyNow, realNow, baseSkipped] = await Promise.all([
    snapshots.take(copyWorkspace, realWorkspace),
    snapshots.take(realWorkspace, realWorkspace),
    snapshots.skippedIn(realWorkspace, baseSnapshot),
  ]);
  const [rawCopyEntries, rawRealEntries] = await Promise.all([
    snapshots.compare(realWorkspace, baseSnapshot, copyNow.id),
    snapshots.compare(realWorkspace, baseSnapshot, realNow.id),
  ]);
  const skippedSet = new Set([...baseSkipped, ...copyNow.skipped]);
  const copyEntries = rawCopyEntries.filter((entry) => !skippedSet.has(entry.path));
  const realMap = new Map(rawRealEntries.map((entry) => [entry.path, entry]));

  const added: string[] = [];
  const changed: string[] = [];
  const deleted: string[] = [];
  const conflicts: CopyConflict[] = [];

  for (const c of copyEntries) {
    if (c.status === 'A') added.push(c.path);
    else if (c.status === 'D') deleted.push(c.path);
    else changed.push(c.path);

    const r = realMap.get(c.path);
    if (!r) continue;
    if (c.status === 'D' && r.status === 'D') continue;
    if (c.status !== 'D' && r.status !== 'D' && c.oid === r.oid && c.mode === r.mode) continue;
    const kind: CopyConflict['kind'] = c.status === 'A' && r.status === 'A'
      ? 'add_add'
      : (c.status === 'D' || r.status === 'D') ? 'edit_delete' : 'edit_edit';
    conflicts.push({
      path: c.path,
      kind,
      copyChange: changeLabel(c.status),
      realChange: changeLabel(r.status),
    });
  }

  const allTouched = [...added, ...changed, ...deleted];
  const packageNotice = allTouched.some((p) => PACKAGE_FILES.has(basename(p).toLowerCase()));
  return {
    copySnapshot: copyNow.id,
    realSnapshot: realNow.id,
    added,
    changed,
    deleted,
    conflicts,
    skippedLarge: [...skippedSet].sort(),
    packageNotice,
    copyEntries,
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
  const full = join(cur, parts.at(-1)!);
  const target = lstatSync(full, { throwIfNoEntry: false });
  if (target?.isSymbolicLink()) {
    throw new AppError(400, 'unsafe_path', `Refused to follow symlink at ${relPath}`);
  }
  return full;
}

export class MergeConflictError extends AppError {
  conflicts: CopyConflict[];
  constructor(conflicts: CopyConflict[]) {
    super(409, 'merge_conflict', 'Some files changed in both the copy and the project folder. Choose a version for each file or redo the task');
    this.conflicts = conflicts;
  }
}

/**
 * Copies accepted changes from the copy's snapshot directly into `realWorkspace`.
 * Refuses on unresolved conflicts, never follows symlinks, checks every path right before writing,
 * and invokes `onBeforeWrite(realSnapshot)` before mutating any file so partial failures can be undone.
 */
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
  const unresolved = plan.conflicts.filter((c) => choices[c.path] !== 'copy' && choices[c.path] !== 'real');
  if (unresolved.length) throw new MergeConflictError(plan.conflicts);

  const toApply = plan.copyEntries.filter((entry) => choices[entry.path] !== 'real');
  onBeforeWrite(plan.realSnapshot);

  const applied = { added: [] as string[], changed: [] as string[], deleted: [] as string[] };

  // Apply deletes first so file/folder replacements succeed cleanly.
  for (const entry of toApply) {
    if (entry.status !== 'D') continue;
    const full = assertSafeRealTarget(realWorkspace, entry.path, false);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (st) {
      if (st.isDirectory()) throw new AppError(409, 'unsafe_path', `Cannot delete directory at ${entry.path}`);
      unlinkSync(full);
      let parent = dirname(full);
      while (parent !== realWorkspace) {
        try { rmdirSync(parent); } catch { break; }
        parent = dirname(parent);
      }
    }
    applied.deleted.push(entry.path);
  }

  const writes = toApply.filter((entry) => entry.status !== 'D');
  const blobs = writes.length
    ? await snapshots.readBlobs(realWorkspace, writes.map((entry) => entry.oid))
    : [];

  for (let i = 0; i < writes.length; i++) {
    const entry = writes[i]!;
    const data = blobs[i]!;
    const full = assertSafeRealTarget(realWorkspace, entry.path, true);
    const existing = lstatSync(full, { throwIfNoEntry: false });
    if (existing?.isDirectory()) {
      throw new AppError(409, 'unsafe_path', `Cannot overwrite directory at ${entry.path}`);
    }
    const parent = dirname(full);
    const temporary = join(parent, `.protheon-accept-${randomUUID()}`);
    try {
      if (entry.mode === '120000') {
        const target = data.toString('utf8');
        const resolved = resolve(parent, target);
        if (isAbsolute(target) || (resolved !== realWorkspace && !resolved.startsWith(`${realWorkspace}/`))) {
          throw new AppError(400, 'unsafe_path', `Refused to create symlink pointing outside the project folder: ${entry.path}`);
        }
        await symlink(target, temporary);
      } else {
        const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW_ANY, 0o600);
        try {
          await file.writeFile(data);
        } finally {
          await file.close();
        }
        const baseMode = existing?.isFile() ? existing.mode & 0o666 : 0o644;
        await chmod(temporary, entry.mode === '100755' ? baseMode | ((baseMode & 0o444) >> 2) : baseMode);
      }
      // Re-check right before renaming into place in case a symlink was swapped in.
      assertSafeRealTarget(realWorkspace, entry.path, false);
      await rename(temporary, full);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
    if (entry.status === 'A') applied.added.push(entry.path);
    else applied.changed.push(entry.path);
  }

  return {
    accepted: applied,
    skippedLarge: plan.skippedLarge,
    packageNotice: plan.packageNotice,
    acceptSnapshot: plan.realSnapshot,
  };
}
