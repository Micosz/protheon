import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

export const DEFAULT_KAIROTIC_URL = 'https://taskflow-ruddy-one.vercel.app';

export type CalendarEvent = {
  start: string;
  end: string;
  allDay: boolean;
  title: string;
};

export type CalendarReadResult = {
  now: string;
  timeZone: string;
  events: CalendarEvent[];
  truncated: boolean;
};

export type KairoticCredentials = {
  url: string;
  token: string;
};

export type KairoticReadResponse =
  | { ok: true; data: CalendarReadResult }
  | { ok: false; code: 'reconnect' | 'invalid_range' | 'unavailable'; message: string };

const MAX_EVENTS = 20;
const MAX_TITLE_CHARS = 200;
const MAX_BYTES = 32_768;
const MAX_DAYS_INCLUSIVE = 31;

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

export function normalizeKairoticUrl(raw: unknown, allowLoopback = false): string {
  const input = typeof raw === 'string' && raw.trim() ? raw.trim() : DEFAULT_KAIROTIC_URL;
  let parsed: URL;
  try { parsed = new URL(input); } catch { throw new Error('Enter a valid HTTPS address for Kairotic Day.'); }
  if (parsed.username || parsed.password) throw new Error('The address must not include a username or password.');
  const isLoopback = parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1';
  if (parsed.protocol !== 'https:' && !(allowLoopback && isLoopback)) {
    throw new Error('Kairotic Day address must use https://.');
  }
  return parsed.origin;
}

export function isValidYmd(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  return Number.isFinite(dt.getTime()) && dt.toISOString().startsWith(value);
}

/** Stores Kairotic Day read-only token in <dataDir>/calendar/kairotic.json (0700/0600, atomic rename, no symlinks). */
export function kairoticCredentials(dataDir: string) {
  if (!isAbsolute(dataDir)) throw new Error('Data directory must be absolute');
  const root = resolve(dataDir);
  const folder = join(root, 'calendar');
  const file = join(folder, 'kairotic.json');

  function checkFolder(create = false) {
    const rootInfo = lstatSync(root);
    if (realpathSync.native(root) !== root || !rootInfo.isDirectory() ||
        rootInfo.uid !== process.getuid?.() || (rootInfo.mode & 0o022)) throw new Error('Unsafe data directory');
    if (create) {
      try { mkdirSync(folder, { mode: 0o700 }); } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
      }
    }
    const info = lstatSync(folder);
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700) {
      throw new Error('Unsafe calendar credentials folder');
    }
  }

  return {
    read(): KairoticCredentials | undefined {
      try {
        checkFolder(false);
        const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const info = fstatSync(fd);
          if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() ||
              (info.mode & 0o777) !== 0o600 || info.size > 4096) throw new Error('Unsafe credentials file');
          const value: KairoticCredentials = JSON.parse(readFileSync(fd, 'utf8'));
          if (typeof value?.url !== 'string' || !value.url || typeof value?.token !== 'string' || value.token.length < 16) {
            throw new Error('Invalid credentials');
          }
          return value;
        } finally {
          closeSync(fd);
        }
      } catch (error) {
        if (!missing(error)) throw error;
        return undefined;
      }
    },
    write(value: KairoticCredentials) {
      checkFolder(true);
      try {
        const info = lstatSync(file);
        if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() ||
            (info.mode & 0o777) !== 0o600) throw new Error('Unsafe credentials file');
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
        checkFolder(false);
        unlinkSync(file);
      } catch (error) {
        if (!missing(error)) throw error;
      }
    },
  };
}

/** Fetches read-only events from Kairotic Day for [startDate, endDate] inclusive (YYYY-MM-DD, <= 31 days). */
export async function readKairoticEvents(
  creds: KairoticCredentials,
  startDate: string,
  endDate: string,
  request: typeof fetch = fetch,
): Promise<KairoticReadResponse> {
  if (!isValidYmd(startDate) || !isValidYmd(endDate)) {
    return { ok: false, code: 'invalid_range', message: 'Invalid date range.' };
  }
  const [sy, sm, sd] = startDate.split('-').map(Number);
  const [ey, em, ed] = endDate.split('-').map(Number);
  const span = Math.round((Date.UTC(ey!, em! - 1, ed!) - Date.UTC(sy!, sm! - 1, sd!)) / 86_400_000) + 1;
  if (span < 1 || span > MAX_DAYS_INCLUSIVE) {
    return { ok: false, code: 'invalid_range', message: 'Date range must be between 1 and 31 days.' };
  }

  const endpoint = `${creds.url}/api/protheon/events?start=${encodeURIComponent(startDate)}&end=${encodeURIComponent(endDate)}`;
  let response: Response;
  try {
    response = await request(endpoint, {
      method: 'GET',
      headers: { Authorization: `Bearer ${creds.token}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return { ok: false, code: 'unavailable', message: 'Kairotic Day is unavailable. Try again later.' };
  }

  if (response.status === 401) {
    await response.body?.cancel();
    return { ok: false, code: 'reconnect', message: 'Reconnect Kairotic Day in Settings.' };
  }
  if (!response.ok) {
    await response.body?.cancel();
    return { ok: false, code: 'unavailable', message: 'Kairotic Day is unavailable. Try again later.' };
  }

  let body: any;
  try {
    const raw = await response.text();
    if (Buffer.byteLength(raw) > 256 * 1024) throw new Error();
    body = JSON.parse(raw);
  } catch {
    return { ok: false, code: 'unavailable', message: 'Kairotic Day returned an unreadable response.' };
  }

  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const now = typeof body?.now === 'string' && Number.isFinite(Date.parse(body.now)) ? body.now : new Date().toISOString();
  const rawEvents = Array.isArray(body?.events) ? body.events : [];
  let truncated = Boolean(body?.truncated);
  const events: CalendarEvent[] = [];
  const result: CalendarReadResult = { now, timeZone, events, truncated };

  for (const item of rawEvents) {
    if (typeof item?.start !== 'string' || typeof item?.end !== 'string' || typeof item?.allDay !== 'boolean' || typeof item?.title !== 'string') {
      truncated = true;
      continue;
    }
    const chars = [...item.title];
    if (chars.length > MAX_TITLE_CHARS) truncated = true;
    events.push({
      start: item.start,
      end: item.end,
      allDay: item.allDay,
      title: chars.slice(0, MAX_TITLE_CHARS).join(''),
    });
    if (events.length > MAX_EVENTS || Buffer.byteLength(JSON.stringify(result)) > MAX_BYTES) {
      events.pop();
      truncated = true;
      break;
    }
  }

  result.truncated = truncated;
  return { ok: true, data: result };
}
