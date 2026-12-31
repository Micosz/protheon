import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, mkdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { chmod, copyFile, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { hostname } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { migrate, type Db } from './db.ts';
import { AppError } from './errors.ts';
import type { Choice } from './lease.ts';
import { nextScheduleAt } from './schedules.ts';
import { overlaps } from './workspace.ts';

export type BackupInfo = { id: string; parentId: string | null; deviceId: string; deviceName: string; createdAt: number };

const KEEP = 14;
const DAY = 24 * 60 * 60 * 1000;
const NAME = /^samut-(\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z)-([0-9a-f-]{36})\.sqlite$/;
const stamp = (time = Date.now()) => new Date(time).toISOString().replaceAll(':', '-');
const invalid = (message: string) => new AppError(400, 'invalid_backup', message);

/** What a backup carries, in an order that satisfies foreign keys. */
const tables = {
  projects: 'id, name, workspace, instructions, agent, links, auto_start, max_parallel, memory, created_at',
  chats: 'id, title, workspace, network, starred, project_id, role, parent_chat_id, closed_at, copy_status, copy_reason, copy_independent, created_at, updated_at',
  runs: 'id, chat_id, agent, model, effort, kind, origin, unattended, status, error_code, error_message, prompt_seq, created_at, started_at, ended_at, replaced_at',
  run_files: 'run_id, path, change',
  messages: 'chat_id, seq, run_id, author, kind, text, partial, created_at',
  attachments: 'id, chat_id, run_id, name, size, files, created_at',
  task_proposals: 'id, chat_id, run_id, title, prompt, agent, status, reason, independent, task_chat_id, created_at',
  memory_proposals: 'id, chat_id, run_id, text, status, created_at',
  memory: 'id, text, updated_at',
  schedules: 'id, name, text, agent, model, effort, workspace, project_id, network, days, minute_of_day, enabled, created_at',
};

export type Backups = ReturnType<typeof createBackups>;

export function createBackups(options: { db: Db; dataDir: string; deviceName?: string; now?: () => number }) {
  const { db, dataDir } = options;
  const setting = (key: string) => db.get<{ value: string }>('SELECT value FROM settings WHERE key = ?', key)?.value ?? null;
  const save = (key: string, value: string | null) => (value === null
    ? db.run('DELETE FROM settings WHERE key = ?', key)
    : db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT DO UPDATE SET value = excluded.value', key, value));
  if (!setting('deviceId')) save('deviceId', randomUUID());
  const device = { id: setting('deviceId')!, name: options.deviceName ?? hostname().replace(/\.local$/, '') };
  const folder = () => setting('backupFolder') || null;
  let problem: string | null = null;
  let running: Promise<string> | undefined;

  /** Changes when anything a backup would carry changes. */
  function digest() {
    const hash = createHash('sha256');
    for (const [table, columns] of Object.entries(tables)) {
      // Backfilling old runs adds rows here without new user work, and new runs already change `runs`.
      if (table === 'run_files') continue;
      for (const row of db.all(`SELECT ${columns} FROM ${table} ORDER BY rowid`)) hash.update(JSON.stringify(row));
    }
    return hash.digest('hex');
  }

  function setFolder(input: unknown, workspaces: string[]) {
    if (input === '' || input === null) return save('backupFolder', ''); // Kept, so that the default does not come back.
    const bad = (message: string) => new AppError(400, 'invalid_input', message);
    if (typeof input !== 'string' || !isAbsolute(input)) throw bad('Enter the full path of the backup folder');
    let path: string;
    try {
      path = realpathSync.native(input);
      if (!statSync(path).isDirectory()) throw new Error('not a folder');
      accessSync(path, constants.W_OK);
    } catch {
      throw bad("The backup folder was not found, or Protheon can't write to it");
    }
    if (overlaps(path, realpathSync.native(dataDir))) throw bad("The backup folder must be separate from Protheon's own data");
    // An agent there could read every chat, or change a backup.
    if (workspaces.some((workspace) => overlaps(path, workspace))) throw bad("The backup folder must be separate from every chat's folder");
    save('backupFolder', path);
  }

  /** Only for someone who never chose a folder. */
  function useDefaultFolder(path: string, workspaces: string[]) {
    if (setting('backupFolder') !== null) return;
    try {
      mkdirSync(path, { recursive: true, mode: 0o700 });
      setFolder(path, workspaces);
    } catch (error) {
      console.error('Could not use the default backup folder', error); // Protheon still opens, and the user can choose another.
    }
  }

  const files = async (path: string) => (await readdir(path)).flatMap((name) => {
    const match = NAME.exec(name);
    return match ? [{ name, id: match[2]!, createdAt: Date.parse(match[1]!.replace(/T(\d\d)-(\d\d)-/, 'T$1:$2:')) }] : [];
  }).sort((a, b) => b.name.localeCompare(a.name));

  async function write(): Promise<string> {
    const target = folder();
    if (!target) throw new AppError(400, 'invalid_input', 'Choose a backup folder first');
    const id = randomUUID();
    const local = join(dataDir, `backup-${id}.tmp`);
    const partial = join(target, `.samut-${id}.partial`);
    try {
      const content = digest();
      // shortcut: this blocks Protheon while it copies, move it to a worker if chats grow past about 1 GB.
      db.run('VACUUM INTO ?', local);
      await chmod(local, 0o600);
      const copy = new DatabaseSync(local);
      try {
        copy.exec(`
          PRAGMA foreign_keys = ON;
          DELETE FROM run_events; DELETE FROM agent_state; DELETE FROM settings;
          DELETE FROM attachments WHERE run_id IS NULL OR queued_id IS NOT NULL;
          DELETE FROM queued_messages;
          UPDATE runs SET before_snapshot = NULL, after_snapshot = NULL, pid = NULL, pid_started = NULL;
          UPDATE chats SET copy_workspace = NULL, copy_base_snapshot = NULL, accept_snapshot = NULL, accepted_snapshot = NULL;
          UPDATE runs SET status = 'failed', error_code = 'interrupted', error_message = 'This backup was made while the task was running' WHERE status IN ('queued', 'running');
          CREATE TABLE backup_info (id TEXT, parent_id TEXT, device_id TEXT, device_name TEXT, created_at INTEGER) STRICT;`);
        copy.prepare('INSERT INTO backup_info VALUES (?, ?, ?, ?, ?)').run(id, setting('lastBackup'), device.id, device.name, Date.now());
        copy.exec('PRAGMA journal_mode = DELETE; VACUUM'); // Deleted rows would otherwise stay readable in the file.
        check(copy);
      } finally {
        copy.close();
      }
      await copyFile(local, partial);
      const file = await open(partial, 'r+');
      try {
        await file.chmod(0o600);
        await file.sync();
      } finally {
        await file.close();
      }
      // Another device's clock may be ahead. A later backup must still sort later.
      const time = Math.max(Date.now(), ((await files(target))[0]?.createdAt ?? 0) + 1);
      await rename(partial, join(target, `samut-${stamp(time)}-${id}.sqlite`));
      remember(id, content);
      for (const old of (await files(target)).slice(KEEP)) await rm(join(target, old.name), { force: true });
      return id;
    } finally {
      await rm(local, { force: true });
      await rm(partial, { force: true }).catch(() => {});
    }
  }

  function remember(id: string, content: string) {
    db.transaction(() => {
      save('lastBackup', id);
      save('lastBackupAt', String(Date.now()));
      save('lastBackupDigest', content);
    });
  }

  function check(sql: DatabaseSync) {
    const { integrity_check: result } = sql.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
    if (result !== 'ok' || sql.prepare('PRAGMA foreign_key_check').get()) throw invalid('This backup file is damaged');
  }

  function backUp(): Promise<string> {
    return running ??= write().then((id) => { problem = null; return id; }, (error) => {
      problem = error instanceof AppError ? error.message : 'The backup failed. See Terminal for details';
      if (!(error instanceof AppError)) console.error(error);
      throw error instanceof AppError ? error : new AppError(500, 'backup_failed', problem);
    }).finally(() => { running = undefined; });
  }

  /** Copies a backup next to the database and proves that it is whole. The caller deletes it. */
  async function fetch(id: string): Promise<{ file: string; info: BackupInfo }> {
    const source = folder() && (await files(folder()!)).find((file) => file.id === id);
    if (!source) throw new AppError(404, 'not_found', 'This backup was not found');
    const file = join(dataDir, `restore-${randomUUID()}.tmp`);
    try {
      await copyFile(join(folder()!, source.name), file);
      await chmod(file, 0o600);
      const sql = new DatabaseSync(file);
      try {
        check(sql);
        const info = sql.prepare(
          'SELECT id, parent_id AS parentId, device_id AS deviceId, device_name AS deviceName, created_at AS createdAt FROM backup_info').get() as BackupInfo;
        if (info?.id !== id) throw invalid('This backup file is damaged');
        migrate(sql);
        return { file, info };
      } finally {
        sql.close();
      }
    } catch (error) {
      rmSync(file, { force: true });
      if (error instanceof AppError) throw error;
      if (String(error).includes('newer version')) throw invalid('This backup is from a newer version of Protheon. Update Protheon first');
      console.error(error);
      throw invalid('This backup file is damaged');
    }
  }

  /** `isIdle` is asked right before the change, because fetching takes time. */
  async function restore(id: string, isIdle: () => boolean) {
    const busy = new AppError(409, 'run_active', 'A task is running. Wait for it or stop it before you restore');
    if (!isIdle()) throw busy;
    const { file } = await fetch(id);
    try {
      if (!isIdle()) throw busy;
      const kept = join(dataDir, `before-restore-${stamp()}.sqlite`);
      db.run('VACUUM INTO ?', kept);
      await chmod(kept, 0o600);
      if (!isIdle()) throw busy;
      // Rows are copied, not the file: a backup folder may be shared, so its schema and triggers are not trusted.
      db.run('ATTACH ? AS backup', file);
      try {
        db.transaction(() => {
          db.run('DELETE FROM chats');
          db.run('DELETE FROM projects');
          db.run('DELETE FROM schedules');
          const hasBackupMemory = Boolean(db.get('SELECT 1 FROM backup.memory'));
          if (hasBackupMemory) db.run('DELETE FROM memory');
          for (const [table, columns] of Object.entries(tables)) {
            if (table === 'memory' && !hasBackupMemory) continue;
            db.run(`INSERT INTO main.${table} (${columns}) SELECT ${columns} FROM backup.${table} ORDER BY rowid`);
          }
          const restoredAt = (options.now ?? Date.now)();
          for (const row of db.all<{ id: string; days: number; minute_of_day: number; enabled: number }>('SELECT id, days, minute_of_day, enabled FROM schedules')) {
            const nextAt = row.enabled ? nextScheduleAt(row.days, row.minute_of_day, restoredAt) : null;
            db.run('UPDATE schedules SET next_at = ?, last_chat_id = NULL, last_problem = NULL WHERE id = ?', nextAt, row.id);
          }
          // Backups never carry folder copies, so any open copy from another computer is marked missing.
          db.run("UPDATE chats SET copy_workspace = NULL, copy_base_snapshot = NULL, accept_snapshot = NULL, accepted_snapshot = NULL, copy_status = 'missing', copy_reason = 'This task ran in a copy on another computer' WHERE copy_status IN ('copying', 'open', 'accepting')");
        });
      } finally {
        db.run('DETACH backup');
      }
      remember(id, digest());
    } finally {
      await rm(file, { force: true });
    }
    if ((await list())[0]?.id !== id) await backUp(); // The user went back in time, so this is the newest state now.
  }

  const hasChanged = () => (setting('lastBackup') ? setting('lastBackupDigest') !== digest() : Boolean(db.get("SELECT 1 FROM chats UNION SELECT 1 FROM projects UNION SELECT 1 FROM schedules UNION SELECT 1 FROM memory WHERE text != ''")));

  /** Is there newer work from another device in the folder, and did this device change anything since? */
  async function compare(): Promise<{ choice: Choice | null; changed: boolean }> {
    const changed = hasChanged();
    const [newest] = await list();
    if (!newest || newest.id === setting('lastBackup')) return { choice: null, changed };
    const about = { backupId: newest.id, createdAt: newest.createdAt };
    try {
      const { file, info } = await fetch(newest.id);
      await rm(file, { force: true });
      if (info.deviceId === device.id) return { choice: null, changed };
      return { choice: { ...about, type: changed ? 'conflict' : 'restore', deviceName: String(info.deviceName).slice(0, 100) }, changed };
    } catch {
      return { choice: { ...about, type: 'unreadable', deviceName: null }, changed };
    }
  }

  async function list() {
    if (!folder()) return [];
    return (await files(folder()!)).map(({ id, createdAt }) => ({ id, createdAt }));
  }

  return {
    setFolder, useDefaultFolder, backUp, restore, list, folder, device, compare, hasChanged,
    status: async () => {
      let backups: Awaited<ReturnType<typeof list>> = [];
      let folderProblem: string | null = null;
      try {
        backups = await list();
      } catch {
        folderProblem = "Protheon can't open the backup folder";
      }
      return {
        backupFolder: folder(), dailyBackup: setting('dailyBackup') !== '0', deviceName: device.name,
        lastBackupAt: Number(setting('lastBackupAt')) || null, problem: folderProblem ?? problem, backups,
      };
    },
    setDaily: (on: boolean) => save('dailyBackup', on ? null : '0'),
    /** Call often; it does the work at most once a day, and only when something changed. */
    async daily(now = Date.now()) {
      if (!folder() || setting('dailyBackup') === '0' || now - Number(setting('lastBackupAt') ?? 0) < DAY) return;
      if (!hasChanged()) return;
      await backUp().catch(() => {}); // The settings page shows the problem.
    },
    async idle() { await running?.catch(() => {}); },
  };
}
