import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Backups } from './backup.ts';
import { AppError } from './errors.ts';

type LeaseFile = { deviceId: string; deviceName: string; heartbeatAt: number; released: boolean; term: number };
export type Choice = { type: 'restore' | 'conflict' | 'unreadable'; backupId: string; deviceName: string | null; createdAt: number };
export type LeaseState =
  | { state: 'none' } // No backup folder, so nothing to share.
  | { state: 'offline' } // The folder cannot be opened now. Work goes on; it is checked again every minute.
  | { state: 'held' }
  | { state: 'locked'; deviceName: string; lastSeen: number; released: boolean }
  | { state: 'choose'; choice: Choice };

/** Says which device is using Protheon. Sync can be slow, so this is a warning, not a guarantee. */
export function createLease(backups: Backups, everyMs = 60_000) {
  let current: LeaseState = { state: 'none' };
  let folder: string | null = null;
  // The highest one seen. Each takeover raises it, so a lower one in the file is an old lease that was written late.
  let term = 0;
  let work: Promise<void> = Promise.resolve();
  // One at a time: a heartbeat must not cross a takeover.
  const inTurn = (task: () => Promise<void>) => {
    const next = work.then(task);
    work = next.catch(() => {});
    return next;
  };

  const fileIn = (path: string) => join(path, 'samut-lease.json');

  /** Null when there is none. Throws when the folder cannot be read. */
  async function read(path: string): Promise<LeaseFile | null> {
    await backups.list();
    let text: string;
    try {
      text = await readFile(fileIn(path), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    try {
      const lease = JSON.parse(text);
      if (typeof lease.deviceId === 'string') {
        return { deviceId: lease.deviceId, deviceName: String(lease.deviceName).slice(0, 100), heartbeatAt: Number(lease.heartbeatAt) || 0, released: lease.released === true, term: Number(lease.term) || 0 };
      }
    } catch {}
    return null; // Not a lease; ours will replace it.
  }

  async function write(path: string, released: boolean) {
    const temporary = join(path, `.samut-lease-${randomUUID()}.partial`);
    try {
      const lease: LeaseFile = { deviceId: backups.device.id, deviceName: backups.device.name, heartbeatAt: Date.now(), released, term };
      await writeFile(temporary, JSON.stringify(lease), { mode: 0o600, flag: 'wx' });
      await rename(temporary, fileIn(path));
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
    }
  }

  const isOurs = (lease: LeaseFile | null) => !lease || lease.deviceId === backups.device.id;
  const isOld = (lease: LeaseFile | null) => (lease?.term ?? term) < term;

  async function acquire(path: string) {
    term = Math.max(term, (await read(path))?.term ?? 0) + 1;
    await write(path, false);
    const { choice, changed } = await backups.compare();
    current = choice ? { state: 'choose', choice } : { state: 'held' };
    if (!choice && changed) await backups.backUp().catch(() => {}); // The settings page shows the problem.
  }

  async function check() {
    folder = backups.folder();
    if (!folder) {
      current = { state: 'none' };
      return;
    }
    try {
      const lease = await read(folder);
      const holding = current.state === 'held' || current.state === 'choose';
      const old = isOld(lease);
      term = Math.max(term, lease?.term ?? 0);
      if (holding && (old || isOurs(lease))) await write(folder, false);
      else if (old) return; // The newer one is on its way.
      else if (isOurs(lease) || (lease!.released && !holding && current.state !== 'locked')) await acquire(folder);
      else current = { state: 'locked', deviceName: lease!.deviceName, lastSeen: lease!.heartbeatAt, released: lease!.released };
    } catch (error) {
      console.error('Could not use the backup folder', error);
      if (current.state === 'none') current = { state: 'offline' };
    }
  }

  async function release() {
    const path = folder;
    if (!path || (current.state !== 'held' && current.state !== 'choose')) return;
    try {
      const lease = await read(path);
      if (!isOurs(lease) && !isOld(lease)) return;
      // Released means that this device's work is in the folder.
      if (current.state === 'held' && backups.hasChanged()) await backups.backUp();
      await write(path, true);
    } catch (error) {
      console.error('Could not release Protheon for other computers', error);
    }
  }

  let timer: NodeJS.Timeout | undefined;
  return {
    state: () => current,
    async start() {
      await inTurn(check);
      timer = setInterval(() => void inTurn(check), everyMs);
    },
    async stop() {
      clearInterval(timer);
      await inTurn(release);
    },
    /** Throws when this device may not change anything now. */
    assertWritable() {
      if (current.state === 'locked') throw new AppError(409, 'device_locked', `Protheon is in use on ${current.deviceName}`);
      if (current.state === 'choose') throw new AppError(409, 'backup_conflict', 'First choose which chats to keep');
    },
    takeOver: () => inTurn(async () => {
      if (current.state !== 'locked' || !folder) throw new AppError(400, 'invalid_input', 'This computer can already use Protheon');
      await acquire(folder);
    }),
    /** Keeps this device's chats. The other backup stays in the folder. */
    keepLocal: () => inTurn(async () => {
      if (current.state !== 'choose') throw new AppError(400, 'invalid_input', 'There is nothing to choose');
      await backups.backUp();
      current = { state: 'held' };
    }),
    restored: () => inTurn(async () => { if (current.state === 'choose') current = { state: 'held' }; }),
    /** Moves the lease along when the user picks another folder. */
    changeFolder: (change: () => void) => inTurn(async () => {
      const before = backups.folder();
      const undo = current;
      change();
      if (backups.folder() === before) return;
      if (before && (undo.state === 'held' || undo.state === 'choose') && isOurs(await read(before).catch(() => null))) {
        await write(before, true).catch(() => {});
      }
      current = { state: 'none' };
      term = 0;
      await check();
    }),
  };
}
