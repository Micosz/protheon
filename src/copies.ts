import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { AppError } from './errors.ts';
import { killTree } from './process-group.ts';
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
