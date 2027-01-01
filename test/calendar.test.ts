import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { calendarMcp, type ReadPage } from '../src/calendar-mcp.ts';

const range = { start: '2027-01-02T00:00:00+07:00', end: '2027-01-03T00:00:00+07:00' };
const event = { start: { date: '2027-01-02' }, end: { date: '2027-01-03' }, summary: 'Practice' };

async function call(read: ReadPage, args: object = range, name = 'list_events') {
  const messages = [
    { method: 'initialize' }, { method: 'tools/list' }, { method: 'tools/call', params: { name, arguments: args } },
  ].map((message, id) => JSON.stringify({ jsonrpc: '2.0', id, ...message }) + '\n');
  const replies: string[] = [];
  await calendarMcp(Readable.from(messages), line => replies.push(line), read);
  assert.deepEqual(JSON.parse(replies[1]!).result.tools.map((t: { name: string }) => t.name), ['list_events']);
  return JSON.parse(replies[2]!);
}

test('Calendar refuses other tools, calendar IDs and invalid ranges before reading', async () => {
  let reads = 0;
  const read = async () => { reads++; return {}; };
  assert.equal((await call(read, range, 'delete_event')).error.code, -32602);
  for (const extra of [{ calendarId: 'other' }, { query: 'a'.repeat(101) }, { end: range.start },
    { end: '2027-02-30T00:00:00Z' }, { end: '2027-04-01T00:00:00Z' }, { end: '2027-01-03T00:00:00' }]) {
    assert.equal((await call(read, { ...range, ...extra })).result.isError, true);
  }
  assert.equal(reads, 0);
});

test('Calendar searches locally, preserves all-day dates and returns only bounded fields', async () => {
  const response = await call(async params => {
    assert.equal(params.get('timeMin'), '2027-01-01T17:00:00.000Z');
    assert.equal(params.get('timeZone'), Intl.DateTimeFormat().resolvedOptions().timeZone);
    assert.equal(params.has('q'), false);
    if (!params.has('pageToken')) return { items: [event], nextPageToken: 'next' };
    return { items: Array(21).fill({ ...event, summary: 'Meeting'.repeat(40), location: 'a'.repeat(201),
      description: '<b>Example</b>'.repeat(100), attendees: ['hidden'] }) };
  }, { ...range, query: 'meeting' });
  const data = JSON.parse(response.result.content[0].text);
  assert.equal(data.events.length, 20);
  assert.equal(data.truncated, true);
  assert.ok(Number.isFinite(Date.parse(data.now)));
  assert.equal(data.timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  const first = data.events[0];
  assert.equal(first.allDay, true);
  assert.equal(first.start, event.start.date);
  assert.equal(first.end, event.end.date);
  assert.equal(first.title.length, 200);
  assert.equal(first.location.length, 200);
  assert.equal(first.description.length, 500);
  assert.doesNotMatch(JSON.stringify(data), /hidden|<b>/);
});

test('Calendar bounds bytes and pages even when no search results match', async () => {
  const result = await call(async () => ({ items: Array(20).fill({ ...event, description: '🌸'.repeat(500) }) }));
  const text = result.result.content[0].text;
  assert.ok(Buffer.byteLength(text) <= 32768);
  assert.ok(JSON.parse(text).truncated);
  let pages = 0;
  const partial = await call(async () => ({ nextPageToken: String(++pages) }), { ...range, query: 'nothing' });
  assert.equal(pages, 4);
  assert.equal(JSON.parse(partial.result.content[0].text).truncated, true);
});
