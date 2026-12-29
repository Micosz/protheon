import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AgentStatus } from '../src/agent.ts';
import { fakeCodex } from './fake-agent.ts';
import { start } from './helper.ts';

type App = Awaited<ReturnType<typeof start>>;
const read = async (app: App, id: string) => (await app.request('GET', `chats/${id}`)).body;
const ask = async (app: App, id: string, text: string, more = {}) => {
  const { status, body } = await app.send(id, text, more);
  assert.equal(status, 202, JSON.stringify(body));
  return app.finished(id);
};
const seen = (data: any) => JSON.parse(data.messages.at(-1).text) as { args: string[]; prompt: string };
const replaced = (data: any) => data.runs.map((run: any) => Boolean(run.replacedAt));

test('an edited message takes the place of everything after it, for every agent', async (t) => {
  const app = await start(t);
  for (const agent of ['codex', 'claude']) {
    const chat = await app.createChat({ title: 'My title' });
    writeFileSync(join(chat.workspace, 'work.txt'), 'work');
    await ask(app, chat.id, 'first words');
    await ask(app, chat.id, '/none second words', { agent: 'claude' });
    const { runs } = await ask(app, chat.id, '[edit] third words');
    const notes = readFileSync(join(chat.workspace, 'notes.txt'), 'utf8');

    const data = await ask(app, chat.id, '[inspect] new words', { agent, replaces: runs[1].id });
    const { args, prompt } = seen(data);
    assert.ok(!args.includes('resume'));
    assert.deepEqual([...prompt.matchAll(/^\{"seq":(\d+)/gm)].map((match) => match[1]), ['1', '2']);
    assert.ok(prompt.includes('first words') && prompt.endsWith('[inspect] new words'));
    assert.doesNotMatch(prompt, /second words|third words/);
    assert.deepEqual([replaced(data), data.chat.title], [[false, true, true, false], 'My title']);
    assert.ok(data.messages.some((message: any) => message.text === '[edit] third words'));
    assert.deepEqual([readFileSync(join(chat.workspace, 'work.txt'), 'utf8'), readFileSync(join(chat.workspace, 'notes.txt'), 'utf8')], ['work', notes]);

    const other = seen(await ask(app, chat.id, '[inspect]', { agent: agent === 'codex' ? 'claude' : 'codex' }));
    assert.ok(!other.args.includes('resume') && !/second words|third words/.test(other.prompt));
    assert.ok(seen(await ask(app, chat.id, '[inspect]', { agent })).args.includes('resume')); // The new session goes on.

    const branch = (await app.request('POST', `chats/${chat.id}/fork`, {})).body.chat;
    assert.equal((await read(app, branch.id)).messages.length, 8);
    assert.equal((await app.request('POST', `chats/${chat.id}/fork`, { upToRunId: runs[1].id })).status, 400);
  }
});

test('an edit of the first message replaces every try, and leaves earlier edits apart', async (t) => {
  const app = await start(t);
  const chat = await app.createChat();
  const failed = (await ask(app, chat.id, '[fail]')).runs[0];
  assert.equal((await app.request('POST', `runs/${failed.id}/retry`, { agent: 'claude' })).status, 202);
  const retry = (await app.finished(chat.id)).runs[1];
  const once = await ask(app, chat.id, 'better', { replaces: retry.id }); // Any of the tries names the message.
  assert.deepEqual(replaced(once), [true, true, false]);
  assert.equal((await app.request('POST', `chats/${chat.id}/review`, { agent: 'claude' })).status, 202);
  await app.finished(chat.id);

  const twice = await ask(app, chat.id, '[fail] best', { replaces: once.runs[2].id });
  const times = twice.runs.map((run: any) => run.replacedAt);
  assert.ok(times[0] === times[1] && times[2] === times[3] && times[0] < times[2] && times[4] === null);
  const review = await app.request('POST', `chats/${chat.id}/review`, { agent: 'claude' });
  assert.deepEqual([review.status, review.body.error.message], [400, 'There is no answer to review yet']);

  assert.equal((await app.request('POST', `runs/${twice.runs[4].id}/retry`, { agent: 'codex' })).status, 202);
  assert.equal((await app.finished(chat.id)).runs.length, 6);
});

test('nothing is replaced when the new message is refused', async (t) => {
  let status: AgentStatus = { version: 'fake' };
  const app = await start(t, { agents: { codex: { ...fakeCodex, check: async () => status } } });
  const [chat, other] = [await app.createChat(), await app.createChat()];
  const first = (await ask(app, chat.id, 'one')).runs[0].id;
  const second = (await ask(app, chat.id, '[inspect]')).runs[1].id;
  const elsewhere = (await ask(app, other.id, 'two')).runs[0].id;
  const refuse = async (code: number, text: string, more: object) => {
    const before = await read(app, chat.id);
    assert.equal((await app.send(chat.id, text, more)).status, code);
    assert.deepEqual(await read(app, chat.id), before);
  };
  for (const replaces of [elsewhere, 'no', 5, null]) await refuse(400, 'x', { replaces });
  await refuse(400, ' ', { replaces: first });
  await refuse(413, 'x'.repeat(200_001), { replaces: first });
  await refuse(400, 'x', { replaces: first, attachmentIds: ['no'] });
  status = { version: 'fake', problem: { code: 'agent_signed_out', message: 'Sign in' } };
  await refuse(503, 'x', { replaces: first });
  status = { version: 'fake' };
  assert.ok(seen(await ask(app, chat.id, '[inspect]')).args.includes('resume')); // The session is still there too.

  await ask(app, chat.id, 'x', { replaces: second });
  await refuse(400, 'x', { replaces: second });
  const { body: { runId } } = await app.send(chat.id, '[stubborn]');
  const busy = await app.send(chat.id, 'x', { replaces: first });
  assert.deepEqual([busy.status, busy.body.error.code], [409, 'run_active']);
  assert.equal((await read(app, chat.id)).runs[0].replacedAt, null);
  await app.request('POST', `runs/${runId}/stop`);
  await app.finished(chat.id);
});

test('files of the old message come along, up to ten', async (t) => {
  const app = await start(t);
  const chat = await app.createChat();
  const upload = async (name: string) => (await app.request('POST', `chats/${chat.id}/attachments`, Buffer.from(name), { 'x-file-name': name })).body.attachment.id;
  const nine = [];
  for (let i = 0; i < 9; i++) nine.push(await upload(`${i}.txt`));
  const { runs } = await ask(app, chat.id, 'read these', { attachmentIds: nine });
  const more = [await upload('new.txt'), await upload('extra.txt')];
  assert.equal((await app.send(chat.id, 'x', { replaces: runs[0].id, attachmentIds: more })).status, 400);
  assert.equal((await read(app, chat.id)).attachments.length, 11);

  const data = await ask(app, chat.id, '[inspect]', { replaces: runs[0].id, attachmentIds: more.slice(0, 1) });
  const paths = [...seen(data).prompt.matchAll(/^- (.*)$/gm)].map((match) => match[1]!);
  assert.deepEqual(paths.map((path) => readFileSync(path, 'utf8')), ['0.txt', '1.txt', '2.txt', '3.txt', '4.txt', '5.txt', '6.txt', '7.txt', '8.txt', 'new.txt']);
  assert.equal(data.attachments.filter((file: any) => file.runId === runs[0].id).length, 9);
});

test('a skill of a replaced message is no longer used', async (t) => {
  const app = await start(t);
  const skill = join(app.options.home, '.claude', 'skills', 'old');
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, 'SKILL.md'), '---\nname: old\ndescription: x\n---\n');
  const chat = await app.createChat();
  const { runs } = await ask(app, chat.id, '/old do it');
  assert.match(seen(await ask(app, chat.id, '[inspect]')).prompt, /Added by Protheon/);
  assert.doesNotMatch(seen(await ask(app, chat.id, '[inspect]', { replaces: runs[0].id })).prompt, /Added by Protheon/);
});

test('replaced messages come back from a backup, still replaced', async (t) => {
  const app = await start(t);
  const chat = await app.createChat();
  const { runs } = await ask(app, chat.id, 'old words');
  const before = await ask(app, chat.id, 'new words', { replaces: runs[0].id });
  const backupFolder = join(app.root, 'backups');
  mkdirSync(backupFolder);
  await app.request('PUT', 'settings', { backupFolder, dailyBackup: true });
  const { body: { backupId } } = await app.request('POST', 'backups');
  await app.request('DELETE', `chats/${chat.id}`);
  assert.equal((await app.request('POST', 'backups/restore', { backupId })).status, 200);
  const after = await read(app, chat.id);
  assert.deepEqual([after.messages, replaced(after)], [before.messages, [true, false]]);
  assert.equal(after.messages[0].text, 'old words');
  assert.doesNotMatch(seen(await ask(app, chat.id, '[inspect]')).prompt, /old words/);
});
