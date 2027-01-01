import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { calendarGoogle, type Client, type Grant } from './calendar-google.ts';
import { CalendarRangeError, CalendarSetupRequired, readCalendarEvents, Reconnect } from './calendar-reader.ts';

type Credentials = { client: Client; grant: Grant };

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

export function calendarCredentials(dataDir: string) {
  if (!isAbsolute(dataDir)) throw new Error();
  const root = resolve(dataDir);
  const folder = join(root, 'calendar');
  const file = join(folder, 'credentials.json');

  function checkFolder(create = false) {
    const rootInfo = lstatSync(root);
    if (realpathSync.native(root) !== root || !rootInfo.isDirectory() ||
        rootInfo.uid !== process.getuid?.() || (rootInfo.mode & 0o022)) throw new Error();
    if (create) {
      try { mkdirSync(folder, { mode: 0o700 }); } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
      }
    }
    const info = lstatSync(folder);
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700) throw new Error();
  }

  return {
    read(): Credentials | undefined {
      try {
        checkFolder();
        const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const info = fstatSync(fd);
          if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() ||
              (info.mode & 0o777) !== 0o600 || info.size > 16384) throw new Error();
          const value: Credentials = JSON.parse(readFileSync(fd, 'utf8'));
          if (![value.client.id, value.client.secret, value.grant.access, value.grant.refresh]
            .every(field => typeof field === 'string' && field.length > 0) || !Number.isSafeInteger(value.grant.expires)) throw new Error();
          return value;
        } finally {
          closeSync(fd);
        }
      } catch (error) {
        if (!missing(error)) throw error;
      }
    },
    write(value: Credentials) {
      checkFolder(true);
      try {
        const info = lstatSync(file);
        if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() ||
            (info.mode & 0o777) !== 0o600) throw new Error();
      } catch (error) {
        if (!missing(error)) throw error;
      }
      const temp = join(folder, randomUUID());
      const fd = openSync(temp, 'wx', 0o600);
      try {
        try { writeFileSync(fd, JSON.stringify(value)); } finally { closeSync(fd); }
        renameSync(temp, file);
      } finally {
        try { unlinkSync(temp); } catch (error) { if (!missing(error)) throw error; }
      }
    },
    clear() {
      try {
        checkFolder();
        unlinkSync(file);
      } catch (error) {
        if (!missing(error)) throw error;
      }
    },
  };
}

export async function calendarCommand(args: string[], secret: () => Promise<string>,
    open: (url: URL) => Promise<void>, request: typeof fetch,
    write: (line: string) => void) {
  const [action, dataDir] = args;
  const valid = Boolean(dataDir) && (
    (action === 'connect' && args.length === 3 && Boolean(args[2])) ||
    (action === 'disconnect' && args.length === 2) ||
    (action === 'status' && args.length === 2) ||
    (action === 'read' && args.length === 4 && Boolean(args[2]) && Boolean(args[3]))
  );
  if (!valid) throw new Error();
  const credentials = calendarCredentials(dataDir!);
  function google(client: Client, current?: Credentials) {
    return calendarGoogle(client, {
      async load() { return current?.grant; },
      async save(grant) {
        const stored = credentials.read();
        if (JSON.stringify(stored) !== JSON.stringify(current)) throw new Reconnect();
        current = { client, grant };
        credentials.write(current);
      },
      async clear() {
        if (JSON.stringify(credentials.read()) === JSON.stringify(current)) credentials.clear();
      },
    }, request);
  }
  if (action === 'connect') {
    if (credentials.read()) throw new Error();
    const value = await secret();
    if (!value || value.length > 4096) throw new Error();
    await google({ id: args[2]!, secret: value }).connect(open);
  } else if (action === 'disconnect') {
    const stored = credentials.read();
    if (stored) await google(stored.client, stored).disconnect();
  } else if (action === 'status') {
    let connected = false;
    try { connected = Boolean(credentials.read()); } catch { connected = false; }
    write(JSON.stringify({ ok: true, connected }));
  } else {
    try {
      const data = await readCalendarEvents({ start: args[2], end: args[3] }, (params) => {
        const stored = credentials.read();
        if (!stored) throw new Reconnect();
        return google(stored.client, stored).read(params);
      });
      write(JSON.stringify({ ok: true, data }));
    } catch (error) {
      const [code, message] = error instanceof Reconnect
        ? ['reconnect', 'Reconnect Google Calendar.']
        : error instanceof CalendarSetupRequired
          ? ['setup_required', 'Check Google Calendar setup and make sure the Calendar API is enabled.']
          : error instanceof CalendarRangeError
            ? ['invalid_range', 'Invalid time range.']
            : ['unavailable', 'Calendar unavailable. Try again later.'];
      write(JSON.stringify({ ok: false, code, message }));
    }
  }
}

async function readSecret() {
  const input = process.stdin;
  const terminal = input.isTTY;
  let value = '';
  if (terminal) {
    process.stderr.write('Google client secret: ');
    input.setRawMode(true);
  }
  try {
    for await (const chunk of input) {
      for (const char of String(chunk)) {
        if (char === '\u0003' || char === '\u0004') throw new Error();
        if (char === '\n' || char === '\r') return value;
        if (char === '\u007f' && terminal) value = value.slice(0, -1);
        else value += char;
        if (value.length > 4096) throw new Error();
      }
    }
    return value;
  } finally {
    if (terminal) {
      input.setRawMode(false);
      process.stderr.write('\n');
    }
  }
}

if (import.meta.main) {
  try {
    await calendarCommand(process.argv.slice(2), readSecret,
      async url => { await promisify(execFile)('/usr/bin/open', [url.href]); },
      fetch, line => process.stdout.write(line + '\n'));
  } catch (error) {
    process.stderr.write(process.argv[2] === 'disconnect' ?
      'Could not disconnect. Check local credentials and access in your Google Account.\n' :
      error instanceof Reconnect ? 'Check Google Calendar setup and try connecting again.\n' :
        'Calendar command failed. Check the data directory and command arguments.\n');
    process.exitCode = 1;
  }
}
