import { isUtf8 } from 'node:buffer';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { constants, realpathSync, rmSync } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, readlink, rename, rm, rmdir, stat, symlink, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Readable } from 'node:stream';

export type Changes = { added: string[]; changed: string[]; deleted: string[]; skipped: string[] };
export type SnapshotResult = { id: string; skipped: string[] };
export type DiffLine = { type: 'same' | 'add' | 'delete' | 'gap'; old: number | null; new: number | null; text: string };
export type DiffResult = { kind: 'text' | 'binary' | 'large' | 'mode'; lines: DiffLine[]; more: number };

export const SKIP = new Set(['.git', 'node_modules', '.venv', '__pycache__']);
const DAY = 24 * 60 * 60 * 1000;
const MAX_DIFF_BYTES = 1024 * 1024;
const MAX_DIFF_LINES = 5000;
const ZERO_OID = '0'.repeat(40);
export const NOFOLLOW_ANY = 0x20000000; // macOS: refuse a symlink anywhere in the path, not only at the end.
const ref = (id: string) => `refs/snapshots/${id}`;

export type Snapshots = ReturnType<typeof createSnapshots>;

const gapText = (count: number) => `${count} ${count === 1 ? 'line' : 'lines'} not shown`;

function linesFromBlob(data: Buffer, type: 'add' | 'delete', maxLines = MAX_DIFF_LINES): { lines: DiffLine[]; more: number } {
  if (!data.length) return { lines: [], more: 0 };
  const rows = data.toString('utf8').split('\n');
  if (rows.at(-1) === '') rows.pop();
  const lines = rows.slice(0, maxLines).map((raw, index): DiffLine => {
    const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    return type === 'add'
      ? { type, old: null, new: index + 1, text }
      : { type, old: index + 1, new: null, text };
  });
  return { lines, more: Math.max(0, rows.length - maxLines) };
}

function countLines(data: Buffer): number {
  if (!data.length) return 0;
  let count = 1;
  for (let i = 0; i < data.length - 1; i++) if (data[i] === 10) count++;
  return count;
}

/** Parses unified diff text using hunk line counts so content starting with ---, +++ or @@ is never mistaken for headers. */
export function parseUnifiedDiff(raw: string, oldTotalLines?: number, maxLines = MAX_DIFF_LINES): { lines: DiffLine[]; more: number } {
  const rows = raw.split('\n');
  if (rows.at(-1) === '') rows.pop();
  const lines: DiffLine[] = [];
  let more = 0;
  let [oldLine, newLine, oldRemaining, newRemaining] = [0, 0, 0, 0];
  let prevOldEnd = 1;
  let sections = 0;
  let inModify = false;

  const push = (item: DiffLine) => {
    if (lines.length < maxLines) lines.push(item);
    else if (item.type !== 'gap') more++;
  };

  for (const rawRow of rows) {
    const row = rawRow.endsWith('\r') ? rawRow.slice(0, -1) : rawRow;
    if (oldRemaining > 0 || newRemaining > 0) {
      if (row.startsWith('\\')) continue;
      const prefix = row[0];
      const text = row.slice(1);
      if (prefix === ' ') {
        push({ type: 'same', old: oldLine++, new: newLine++, text });
        oldRemaining--;
        newRemaining--;
      } else if (prefix === '+') {
        push({ type: 'add', old: null, new: newLine++, text });
        newRemaining--;
      } else if (prefix === '-') {
        push({ type: 'delete', old: oldLine++, new: null, text });
        oldRemaining--;
      }
      continue;
    }
    if (row.startsWith('diff --git ')) {
      sections++;
      prevOldEnd = 1;
      continue;
    }
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(row);
    if (!header) continue;
    const oldStart = Number(header[1]);
    const oldCount = header[2] === undefined ? 1 : Number(header[2]);
    const newStart = Number(header[3]);
    const newCount = header[4] === undefined ? 1 : Number(header[4]);
    if (oldStart > 0 && newStart > 0) {
      inModify = true;
      const skipped = oldStart - prevOldEnd;
      if (skipped > 0) push({ type: 'gap', old: null, new: null, text: gapText(skipped) });
      prevOldEnd = oldStart + oldCount;
    }
    [oldLine, newLine, oldRemaining, newRemaining] = [oldStart, newStart, oldCount, newCount];
  }

  if (sections <= 1 && inModify && oldTotalLines !== undefined) {
    const trailing = oldTotalLines - (prevOldEnd - 1);
    if (trailing > 0 && lines.length < maxLines) push({ type: 'gap', old: null, new: null, text: gapText(trailing) });
  }
  return { lines, more };
}

/** Reads lines and exact byte counts from one stream. */
function reader(stream: Readable) {
  const chunks = stream[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  let rest: Buffer = Buffer.alloc(0);
  const more = async () => {
    const { value, done } = await chunks.next();
    if (done) throw new Error('git ended early');
    return value;
  };
  return {
    async line() {
      while (!rest.includes(10)) rest = Buffer.concat([rest, await more()]);
      const end = rest.indexOf(10);
      const line = rest.toString('utf8', 0, end);
      rest = rest.subarray(end + 1);
      return line;
    },
    async bytes(count: number) {
      const parts = [rest];
      for (let size = rest.length; size < count;) {
        const chunk = await more();
        parts.push(chunk);
        size += chunk.length;
      }
      const all = Buffer.concat(parts);
      rest = all.subarray(count);
      return all.subarray(0, count);
    },
  };
}

// Protheon has no sandbox of its own, so a symlink must never lead it outside.
const inPlace = (folder: string) => {
  if (realpathSync.native(folder) !== folder) throw new Error(`${folder} now points somewhere else`);
};

/**
 * Keeps file contents in one bare Git repository per workspace, outside it.
 * Git never sees the workspace: its .gitignore, attributes, hooks or config must have no effect here.
 */
export function createSnapshots(folder: string, maxFileSize = 50 * 1024 * 1024) {
  const repoOf = (workspace: string) => join(folder, `${createHash('sha256').update(workspace).digest('hex')}.git`);

  function start(repo: string, args: string[]) {
    const child = spawn('git', ['-c', 'core.protectNTFS=false', '-c', 'core.protectHFS=false', ...args], {
      cwd: folder,
      env: { PATH: process.env.PATH, GIT_DIR: repo, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let errors = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { errors = (errors + chunk).slice(-2000); });
    child.stdin.on('error', () => {}); // The exit code tells what went wrong.
    const done = new Promise<void>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`git ${args[0]}: ${errors.trim() || code}`))));
    });
    done.catch(() => {}); // Reported to whoever awaits it.
    return { child, done };
  }

  async function git(repo: string, args: string[], input = ''): Promise<string> {
    const { child, done } = start(repo, args);
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stdin.end(input);
    await done;
    return Buffer.concat(chunks).toString('utf8');
  }

  /** Lists files without following symlinks. */
  async function scan(workspace: string) {
    const files: string[] = [];
    const links: string[] = [];
    const skipped: string[] = [];
    const visit = async (inside: string): Promise<void> => {
      for (const entry of await readdir(join(workspace, inside), { withFileTypes: true })) {
        const path = join(inside, entry.name);
        if (SKIP.has(entry.name.toLowerCase())) continue;
        if (entry.isDirectory()) await visit(path);
        else if (entry.isSymbolicLink()) links.push(path);
        else if (entry.isFile()) {
          const { size } = await lstat(join(workspace, path));
          (size > maxFileSize ? skipped : files).push(path);
        }
      }
    };
    await visit('');
    return { files, links, skipped };
  }

  async function take(workspace: string, repoWorkspace = workspace): Promise<SnapshotResult> {
    const repo = repoOf(repoWorkspace);
    inPlace(workspace);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    if (!await stat(join(repo, 'HEAD')).catch(() => null)) await git(repo, ['init', '-q', '--bare']);
    const { files, links, skipped } = await scan(workspace);

    const id = randomUUID();
    const { child, done } = start(repo, ['fast-import', '--quiet', '--done', '--depth=0']);
    const write = async (data: string | Buffer) => {
      if (!child.stdin.write(data)) await Promise.race([once(child.stdin, 'drain'), done]);
    };
    const add = async (mode: string, path: string, data: Buffer) => {
      const quoted = path.replace(/[\\"\n]/g, (c) => (c === '\n' ? '\\n' : `\\${c}`));
      await write(`M ${mode} inline "${quoted}"\ndata ${data.length}\n`);
      await write(data);
      await write('\n');
    };
    try {
      const message = Buffer.from(JSON.stringify(skipped));
      await write(`commit ${ref(id)}\ncommitter Samut <samut@localhost> ${Math.floor(Date.now() / 1000)} +0000\ndata ${message.length}\n`);
      await write(message);
      await write('\n');
      for (const path of files) {
        const file = await open(join(workspace, path), constants.O_RDONLY | constants.O_NONBLOCK | NOFOLLOW_ANY);
        try {
          const { mode } = await file.stat();
          await add(mode & 0o111 ? '100755' : '100644', path, await file.readFile());
        } finally {
          await file.close();
        }
      }
      for (const path of links) await add('120000', path, await readlink(join(workspace, path), 'buffer'));
      child.stdin.end('done\n');
      await done;
    } catch (error) {
      child.kill();
      throw error;
    }
    return { id, skipped };
  }

  const exists = async (workspace: string, id: string) => {
    try {
      await git(repoOf(workspace), ['show-ref', '--verify', '--quiet', ref(id)]);
      return true;
    } catch {
      return false;
    }
  };

  async function compare(workspace: string, from: string, to: string) {
    const parts = (await git(repoOf(workspace), ['diff-tree', '-r', '-z', '--raw', '--no-abbrev', '--no-renames', ref(from), ref(to)])).split('\0');
    const changes = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const [rawOldMode, mode, oldOid, oid, status] = parts[i]!.split(' ');
      changes.push({ oldMode: rawOldMode!.slice(1), mode: mode!, oldOid: oldOid!, oid: oid!, status: status!, path: parts[i + 1]! });
    }
    return changes;
  }

  const skippedIn = async (workspace: string, id: string): Promise<string[]> =>
    JSON.parse(await git(repoOf(workspace), ['show', '-s', '--format=%B', ref(id)]));

  async function changes(workspace: string, before: string, after: string): Promise<Changes> {
    const [list, ...skips] = await Promise.all([
      compare(workspace, before, after), skippedIn(workspace, before), skippedIn(workspace, after),
    ]);
    const skipped = new Set(skips.flat());
    const named = (...status: string[]) => list.filter((c) => status.includes(c.status) && !skipped.has(c.path)).map((c) => c.path);
    return { added: named('A'), changed: named('M', 'T'), deleted: named('D'), skipped: [...skipped].sort() };
  }

  async function readBlobs(repo: string, oids: string[]): Promise<Buffer[]> {
    const { child, done } = start(repo, ['cat-file', '--batch']);
    const output = reader(child.stdout);
    const buffers: Buffer[] = [];
    try {
      for (const oid of oids) {
        child.stdin.write(`${oid}\n`);
        const size = Number((await output.line()).split(' ')[2]);
        buffers.push(await output.bytes(size));
        await output.bytes(1);
      }
      child.stdin.end();
      await done;
      return buffers;
    } catch (error) {
      child.kill();
      throw error;
    }
  }

  /** Compares one changed file between two snapshots in Samut's bare repo, never reading the workspace. */
  async function diff(workspace: string, before: string, after: string, path: string): Promise<DiffResult | null> {
    const [list, ...skips] = await Promise.all([
      compare(workspace, before, after), skippedIn(workspace, before), skippedIn(workspace, after),
    ]);
    const skipped = new Set(skips.flat());
    const entry = list.find((item) => item.path === path && !skipped.has(item.path));
    if (!entry) return null;
    if (entry.status === 'M' && entry.oldOid === entry.oid && entry.oldMode !== entry.mode) return { kind: 'mode', lines: [], more: 0 };

    const repo = repoOf(workspace);
    const oids = [entry.oldOid, entry.oid].filter((oid) => oid !== ZERO_OID);
    const sizes = (await git(repo, ['cat-file', '--batch-check=%(objectsize)'], `${oids.join('\n')}\n`))
      .trim().split('\n').filter(Boolean).map(Number);
    if (sizes.some((size) => size > MAX_DIFF_BYTES)) return { kind: 'large', lines: [], more: 0 };

    const blobs = await readBlobs(repo, oids);
    if (blobs.some((data) => !isUtf8(data) || data.includes(0))) return { kind: 'binary', lines: [], more: 0 };

    // A/D paths can share a name with a directory on the other side, so build lines directly from the single blob instead of git diff pathspec.
    if (entry.status === 'A' || entry.status === 'D') {
      return { kind: 'text', ...linesFromBlob(blobs[0]!, entry.status === 'A' ? 'add' : 'delete') };
    }

    const raw = await git(repo, [
      '-c', 'core.autocrlf=false', '--literal-pathspecs',
      'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--text', '-U3',
      ref(before), ref(after), '--', path,
    ]);
    const oldTotalLines = entry.oldOid !== ZERO_OID && entry.oid !== ZERO_OID ? countLines(blobs[0]!) : undefined;
    return { kind: 'text', ...parseUnifiedDiff(raw, oldTotalLines) };
  }

  /** Makes the workspace match `target`. `present` must be a snapshot of how it is right now. */
  async function restore(workspace: string, present: SnapshotResult, target: string) {
    const skipped = new Set(present.skipped);
    const list = (await compare(workspace, present.id, target)).filter(({ path }) => !skipped.has(path));

    for (const { status, path } of list) {
      if (status !== 'D') continue;
      let parent = dirname(join(workspace, path));
      inPlace(parent);
      await unlink(join(workspace, path));
      while (parent !== workspace && await rmdir(parent).then(() => true, () => false)) parent = dirname(parent);
    }

    const { child, done } = start(repoOf(workspace), ['cat-file', '--batch']);
    const output = reader(child.stdout);
    try {
      for (const { status, path, mode, oid } of list) {
        if (status === 'D') continue;
        child.stdin.write(`${oid}\n`);
        const size = Number((await output.line()).split(' ')[2]);
        const data = await output.bytes(size);
        await output.bytes(1);

        const full = join(workspace, path);
        const parent = dirname(full);
        let made = workspace;
        for (const name of dirname(path).split('/').filter((name) => name !== '.')) {
          made = join(made, name);
          await mkdir(made).catch((error) => { if (error.code !== 'EEXIST') throw error; });
          inPlace(made);
        }
        const old = await lstat(full).catch(() => null);
        if (old?.isDirectory()) await rmdir(full); // Fails, and stops the restore, if it still holds skipped files.
        const temporary = join(parent, `.samut-${randomUUID()}`);
        try {
          if (mode === '120000') await symlink(data, temporary);
          else {
            const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW_ANY, 0o600);
            try {
              await file.writeFile(data);
            } finally {
              await file.close();
            }
            const base = old?.isFile() ? old.mode & 0o666 : 0o644;
            await chmod(temporary, mode === '100755' ? base | ((base & 0o444) >> 2) : base);
          }
          await rename(temporary, full);
        } catch (error) {
          await rm(temporary, { force: true });
          throw error;
        }
      }
      child.stdin.end();
      await done;
    } catch (error) {
      child.kill();
      throw error;
    }
  }

  /** Deletes snapshots older than 30 days, but keeps the newest one of each workspace and any IDs in `keep`. */
  async function cleanUp(now = Date.now(), keep?: ReadonlySet<string>) {
    for (const name of await readdir(folder).catch(() => [])) {
      const repo = join(folder, name);
      try {
        const refs = (await git(repo, ['for-each-ref', '--sort=-committerdate', '--format=%(refname) %(committerdate:unix)', 'refs/snapshots']))
          .split('\n').filter(Boolean).map((line) => line.split(' '));
        const old = refs.slice(1).filter(([refName, time]) => {
          const id = refName!.replace(/^refs\/snapshots\//, '');
          return !keep?.has(id) && Number(time) * 1000 < now - 30 * DAY;
        });
        if (!old.length) continue;
        await git(repo, ['update-ref', '--stdin'], old.map(([name]) => `delete ${name}\n`).join(''));
        await git(repo, ['gc', '--quiet', '--prune=now']);
      } catch (error) {
        console.error('Could not delete old restore points', error);
      }
    }
  }

  return {
    take, changes, compare, skippedIn, readBlobs: (workspace: string, oids: string[]) => readBlobs(repoOf(workspace), oids), diff, restore, cleanUp, exists,
    /** At once, so a new run cannot start using it halfway through. */
    forget: (workspace: string) => rmSync(repoOf(workspace), { recursive: true, force: true }),
  };
}
