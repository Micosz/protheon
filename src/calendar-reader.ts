type EventTime = { date?: string; dateTime?: string };
type GoogleEvent = { start?: EventTime; end?: EventTime; summary?: unknown };
type Page = { items?: GoogleEvent[]; nextPageToken?: unknown };
export type ReadPage = (params: URLSearchParams) => Promise<Page>;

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

export class Reconnect extends Error {}
export class CalendarSetupRequired extends Error {}
export class CalendarRangeError extends Error {}

const MAX_RANGE_MS = 31 * 86_400_000;
const MAX_EVENTS = 20;
const MAX_TITLE_CHARS = 200;
const MAX_BYTES = 32_768;
const MAX_PAGES = 4;

function instant(value: unknown): number {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return NaN;
  const day = value.slice(0, 10);
  const date = new Date(day);
  return Number.isFinite(+date) && date.toISOString().startsWith(day) ? Date.parse(value) : NaN;
}

/** Reads primary calendar events directly for Protheon, returning only bounded time, allDay and title fields. */
export async function readCalendarEvents(args: Record<string, unknown>, read: ReadPage): Promise<CalendarReadResult> {
  const keys = Object.keys(args);
  if (keys.some((key) => key !== 'start' && key !== 'end')) {
    throw new CalendarRangeError('Only start and end are accepted.');
  }
  const start = instant(args.start);
  const end = instant(args.end);
  if (!(end > start && end - start <= MAX_RANGE_MS)) {
    throw new CalendarRangeError('Invalid time range.');
  }
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const params = new URLSearchParams({
    timeMin: new Date(start).toISOString(),
    timeMax: new Date(end).toISOString(),
    timeZone,
    singleEvents: 'true',
    orderBy: 'startTime',
    maxResults: '50',
    fields: 'nextPageToken,items(start(date,dateTime),end(date,dateTime),summary)',
  });
  const events: CalendarEvent[] = [];
  const result: CalendarReadResult = { now: new Date().toISOString(), timeZone, events, truncated: false };
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/;

  pages: for (let page = 0; page < MAX_PAGES; page++) {
    const { items = [], nextPageToken } = await read(params);
    if (!Array.isArray(items) || (nextPageToken !== undefined && typeof nextPageToken !== 'string')) throw new Error();
    for (const item of items) {
      const from = item?.start?.date ?? item?.start?.dateTime;
      const to = item?.end?.date ?? item?.end?.dateTime;
      const allDay = item?.start?.date !== undefined;
      const begin = allDay && typeof from === 'string' && dateOnly.test(from) ? instant(`${from}T00:00:00Z`) : instant(from);
      const finish = allDay && typeof to === 'string' && dateOnly.test(to) ? instant(`${to}T00:00:00Z`) : instant(to);
      const rawTitle = item?.summary ?? '';
      if (
        !(begin <= finish) ||
        allDay !== (item?.end?.date !== undefined) ||
        (allDay && (typeof from !== 'string' || typeof to !== 'string' || !dateOnly.test(from) || !dateOnly.test(to))) ||
        typeof from !== 'string' ||
        typeof to !== 'string' ||
        typeof rawTitle !== 'string'
      ) {
        result.truncated = true;
        continue;
      }
      const chars = [...rawTitle];
      if (chars.length > MAX_TITLE_CHARS) result.truncated = true;
      const title = chars.slice(0, MAX_TITLE_CHARS).join('');
      events.push({ start: from, end: to, allDay, title });
      if (events.length > MAX_EVENTS || Buffer.byteLength(JSON.stringify(result)) > MAX_BYTES) {
        events.pop();
        result.truncated = true;
        break pages;
      }
    }
    if (!nextPageToken) break;
    if (page === MAX_PAGES - 1) result.truncated = true;
    params.set('pageToken', nextPageToken);
  }
  return result;
}
