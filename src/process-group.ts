import { execFileSync } from 'node:child_process';
import { uptime } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';

const ps = (...args: string[]) => {
  try {
    return execFileSync('/bin/ps', args, { encoding: 'utf8', env: { LC_ALL: 'C' } });
  } catch {
    return ''; // ps exits 1 when nothing matches
  }
};

/** The only variables an agent gets. zsh needs TMPPREFIX because its default, /tmp, is blocked. An API key, for example, could switch billing away from the plan. */
export function childEnv(tmp: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { TMPDIR: tmp, TMPPREFIX: `${tmp}/zsh`, GIT_CONFIG_GLOBAL: '/dev/null' };
  for (const key of ['PATH', 'HOME', 'USER', 'LANG', 'TERM']) if (process.env[key]) env[key] = process.env[key];
  return env;
}

export const startTime = (pid: number) => ps('-o', 'lstart=', '-p', String(pid)).trim();

export function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    // macOS reports EPERM for a group that only holds exited processes.
    if (['ESRCH', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
}

/** Also stops the agent's commands, which Claude starts in groups of their own. False when nothing was left. */
export function killTree(pid: number): boolean {
  const processes = ps('-Ao', 'pid=,ppid=,pgid=').trim().split('\n').map((line) => line.trim().split(/\s+/).map(Number) as [number, number, number]);
  const found = new Set([pid]);
  const groups = new Set([pid]);
  for (const id of found) { // It also visits what is added on the way.
    for (const [child, parent, group] of processes) if (parent === id) { found.add(child); groups.add(group); }
  }
  return [...groups].map((group) => signalGroup(group, 'SIGKILL')).some(Boolean);
}

/** Stops an agent left behind by a killed Protheon. Throws if it survives. */
export async function stopLeftover(pid: number, started: string, savedAt: number) {
  if (savedAt < Date.now() - uptime() * 1000) return; // The Mac restarted since, so this ID belongs to something else.
  const now = startTime(pid);
  if (now && now !== started) return; // The ID was reused.
  if (!killTree(pid)) return;
  for (let i = 0; i < 50; i++) {
    if (!signalGroup(pid, 0)) return;
    await sleep(100);
  }
  throw new Error(`Could not stop a leftover agent (process ${pid}). Restart the computer, then open Protheon again`);
}
