import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Agent } from '../src/agent.ts';
import { readRepository } from '../src/github.ts';
import { fakeCodex } from './fake-agent.ts';
import { start } from './helper.ts';

/** Answers with its prompt and every file in its run folder. */
const lister: Agent = {
  ...fakeCodex,
  command: ({ runDir }) => ({ file: process.execPath, args: ['--input-type=module', '-e', `
    import { readdirSync, readFileSync, statSync } from 'node:fs';
    const files = Object.fromEntries(readdirSync(process.argv[1], { recursive: true }).filter((path) => statSync(process.argv[1] + '/' + path).isFile()).map((path) => [path, readFileSync(process.argv[1] + '/' + path, 'utf8').slice(0, 100)]));
    const say = (line) => console.log(JSON.stringify(line));
    say({ type: 'thread.started', thread_id: 's' });
    say({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({ files, prompt: readFileSync(0, 'utf8') }) } });
    say({ type: 'turn.completed', usage: {} });`, runDir] }),
};

async function linked(t: Parameters<typeof start>[0]) {
  const app = await start(t, { agents: { codex: lister } });
  const home = join(app.root, 'home');
  const docs = join(home, 'docs');
  for (const folder of ['deep/er', '.git', 'node_modules']) mkdirSync(join(docs, folder), { recursive: true });
  for (const [path, text] of [['a.txt', 'one'], ['deep/er/ข.txt', 'two'], ['.env', 'secret'], ['.git/config', 'secret'], ['node_modules/x.js', 'x'], ['empty.txt', '']] as const) writeFileSync(join(docs, path), text);
  writeFileSync(join(home, 'notes.md'), 'first');
  writeFileSync(join(app.root, 'outside.txt'), 'secret');
  symlinkSync(join(app.root, 'outside.txt'), join(docs, 'link.txt'));
  symlinkSync(app.root, join(docs, 'link'));
  const ask = async (id: string, path = `chats/${id}/messages`) => {
    assert.equal((await app.request('POST', path, { agent: 'codex', text: 'hi' })).status, 202);
    const data = await app.finished(id);
    return { ...JSON.parse(data.messages.at(-1).text) as { files: Record<string, string>; prompt: string }, notices: data.events.filter((event: any) => event.type === 'notice' && event.runId === data.runs.at(-1).id).map((event: any) => event.payload.message) as string[] };
  };
  return { ...app, home, docs, ask };
}

test('every chat of a project reads its linked files as they are now, from copies', async (t) => {
  const app = await linked(t);
  const { status, body: { project } } = await app.request('POST', 'projects', { name: 'p', links: [app.docs, join(app.home, 'notes.md'), app.docs] });
  assert.equal(status, 201);
  assert.deepEqual(project.links, [{ path: app.docs, missing: false }, { path: join(app.home, 'notes.md'), missing: false }]);
  const chat = await app.createChat({ projectId: project.id });

  const first = await app.ask(chat.id);
  assert.deepEqual(first.files, { 'linked/1/docs/a.txt': 'one', 'linked/1/docs/deep/er/ข.txt': 'two', 'linked/1/docs/empty.txt': '', 'linked/2/notes.md': 'first' });
  assert.ok(first.prompt.includes(`linked/1/docs/ (from ${app.docs})`));
  assert.deepEqual(first.notices, []);
  assert.deepEqual(readdirSync(join(app.options.dataDir, 'runs')), []);

  writeFileSync(join(app.home, 'notes.md'), 'second');
  assert.equal((await app.ask(chat.id)).files['linked/2/notes.md'], 'second');
  assert.equal((await app.ask(chat.id, `chats/${chat.id}/review`)).files['linked/2/notes.md'], 'second');

  const other = await app.createChat();
  assert.deepEqual((await app.ask(other.id)).files, {});
});

test('a link that is gone or points elsewhere is reported, and the message still goes', async (t) => {
  const app = await linked(t);
  const notes = join(app.home, 'notes.md');
  const { project } = (await app.request('POST', 'projects', { name: 'p', links: [app.docs, notes] })).body;
  const chat = await app.createChat({ projectId: project.id });
  rmSync(notes);
  renameSync(app.docs, `${app.docs}2`);
  symlinkSync(app.root, app.docs);
  const answer = await app.ask(chat.id);
  assert.deepEqual(answer.files, {});
  assert.ok(answer.notices.length === 1 && answer.notices[0]!.includes(notes) && answer.notices[0]!.includes(app.docs));

  assert.deepEqual((await app.request('GET', 'projects')).body.projects[0].links.map((link: any) => link.missing), [false, true]);
  // The rest can still be saved.
  assert.equal((await app.request('PATCH', `projects/${project.id}`, { name: 'q', links: [notes] })).body.project.links.length, 1);
});

test('too many linked files are cut off with a notice', async (t) => {
  const app = await linked(t);
  const many = join(app.home, 'many');
  mkdirSync(many);
  for (let i = 0; i < 2005; i++) writeFileSync(join(many, `${i}.txt`), 'x');
  const { project } = (await app.request('POST', 'projects', { name: 'p', links: [many] })).body;
  const { files, notices } = await app.ask((await app.createChat({ projectId: project.id })).id);
  assert.equal(Object.keys(files).length, 2000);
  assert.match(notices[0]!, /2,000 files/);
});

test('private places cannot be linked', async (t) => {
  const app = await linked(t);
  const backups = join(app.root, 'backups');
  mkdirSync(join(app.home, '.ssh'));
  mkdirSync(backups);
  writeFileSync(join(app.home, '.zshrc'), '');
  writeFileSync(join(backups, 'b.sqlite'), '');
  symlinkSync(join(app.home, '.zshrc'), join(app.home, 'plain.txt'));
  await app.request('PUT', 'settings', { backupFolder: backups, dailyBackup: true });
  for (const path of ['/', app.home, app.root, app.options.dataDir, join(app.options.dataDir, 'samut.sqlite'), join(app.home, '.ssh'), join(app.home, '.zshrc'), join(app.home, 'plain.txt'), join(app.docs, '.env'), backups, join(backups, 'b.sqlite'), 'docs', join(app.home, 'none'), 5]) {
    assert.equal((await app.request('POST', 'projects', { name: 'p', links: [path] })).body.error?.code, 'invalid_workspace', String(path));
  }
  assert.equal((await app.request('POST', 'projects', { name: 'p', links: 'x' })).body.error.code, 'invalid_input');
  assert.equal((await app.request('POST', 'projects', { name: 'p', links: [app.docs] })).status, 201);
  const inside = join(app.docs, 'deep'); // Its backups would then be copied for agents.
  assert.equal((await app.request('PUT', 'settings', { backupFolder: inside, dailyBackup: true })).body.error.code, 'invalid_input');
});

test('a project keeps the agent for its new chats', async (t) => {
  const app = await start(t);
  const { project } = (await app.request('POST', 'projects', { name: 'p', agent: 'gemini' })).body;
  assert.equal(project.agent, 'gemini');
  assert.equal((await app.request('PATCH', `projects/${project.id}`, { name: 'q' })).body.project.agent, 'gemini');
  assert.equal((await app.request('PATCH', `projects/${project.id}`, { agent: '' })).body.project.agent, null);
  assert.equal((await app.request('POST', 'projects', { name: 'p', agent: 'other' })).status, 400);
});

test('only whole repositories on GitHub are accepted', () => {
  for (const link of ['https://github.com/Owner/na.me', 'https://github.com/Owner/na.me.git', ' http://www.github.com/Owner/na.me/ ', 'github.com/Owner/na.me', 'git@github.com:Owner/na.me.git']) {
    assert.equal(readRepository(link), 'https://github.com/Owner/na.me.git');
  }
  for (const link of ['', 'Owner/name', 'https://github.com/Owner', 'https://github.com/Owner/..', 'https://github.com/Owner/name/tree/main', 'https://github.com.evil.com/a/b', 'https://evil.com/github.com/a/b', 'https://user:pass@github.com/a/b', 'file:///etc/passwd', '--upload-pack=x', 'ext::sh -c x', 'https://github.com/a/b?x=1', 5, null]) {
    assert.throws(() => readRepository(link), /Paste the link/, String(link));
  }
});

test('a repository becomes the folder of a new project', async (t) => {
  const app = await start(t);
  const home = join(app.root, 'home');
  const source = join(app.root, 'source');
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: source, env: { PATH: process.env.PATH, HOME: home } });
  mkdirSync(join(source, 'src'), { recursive: true });
  writeFileSync(join(source, 'src', 'a.txt'), 'code');
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'first');
  // The user's own Git settings count, which is also how a test can stand in for GitHub.
  mkdirSync(join(app.root, 'hooks'));
  writeFileSync(join(app.root, 'hooks', 'post-checkout'), `#!/bin/sh\ntouch "${app.root}/hook-ran"\n`, { mode: 0o755 });
  writeFileSync(join(home, '.gitconfig'), `[core]\n\thooksPath = ${app.root}/hooks\n[url "file://${source}"]\n\tinsteadOf = https://github.com/me/real.git\n[url "file://${app.root}/none"]\n\tinsteadOf = https://github.com/me/none.git\n[protocol "file"]\n\tallow = always\n`);
  const copy = async (body: object) => {
    const { status, body: { cloneId } } = await app.request('POST', 'projects', { name: 'p', ...body });
    assert.equal(status, 202);
    for (;;) {
      const { body: clone } = await app.request('GET', `clones/${cloneId}`);
      if (clone.state !== 'copying') return clone;
      await sleep(20);
    }
  };

  const { state, project } = await copy({ repository: 'https://github.com/me/real', instructions: 'i', agent: 'codex' });
  assert.deepEqual([state, project.instructions, project.agent], ['done', 'i', 'codex']);
  assert.equal(readFileSync(join(project.workspace, 'src', 'a.txt'), 'utf8'), 'code');
  assert.ok(!existsSync(join(app.root, 'hook-ran')));
  assert.equal((await app.createChat({ projectId: project.id })).workspace, project.workspace);

  const failed = await copy({ repository: 'https://github.com/me/none' });
  assert.equal(failed.state, 'failed');
  assert.ok(failed.message);
  assert.equal(readdirSync(app.options.workspacesDir).length, 1);
  assert.equal((await app.request('GET', 'projects')).body.projects.length, 1);

  const both = await app.request('POST', 'projects', { name: 'p', repository: 'https://github.com/me/real', workspace: source });
  assert.equal(both.status, 400);
  assert.equal((await app.request('GET', 'clones/none')).status, 404);
});

test('cancelling a copy, or closing Protheon, leaves nothing behind', async (t) => {
  const bin = join((await start(t)).root, 'bin'); // A git that never ends.
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  t.after(() => { process.env.PATH = path; });
  const app = await start(t);
  const begin = async () => (await app.request('POST', 'projects', { name: 'p', repository: 'github.com/a/b' })).body.cloneId;
  const { body } = await app.request('DELETE', `clones/${await begin()}`);
  assert.deepEqual([body.state, body.message], ['failed', 'The copy was cancelled']);
  assert.deepEqual(readdirSync(app.options.workspacesDir), []);
  await begin();
  await app.server.stop();
  assert.deepEqual(readdirSync(app.options.workspacesDir), []);
});
