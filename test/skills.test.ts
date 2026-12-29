import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { listSkills, useSkills } from '../src/skills.ts';
import { start, tempFolder } from './helper.ts';

function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
const skill = (description: string, body = '') => `---\nname: any\ndescription: ${description}\n---\n${body}`;

function makeSkills(home: string) {
  const claude = join(home, '.claude');
  write(join(claude, 'skills', 'mine', 'SKILL.md'), skill('>\n  Folded\n  text', 'my own'));
  write(join(claude, 'skills', 'hidden', 'SKILL.md'), '---\nuser-invocable: false\n---\n');
  write(join(claude, 'skills', 'synced', 'account', 'wa-ui', 'SKILL.md'), skill('"หน้าตา: \\"เว็บ\\""', 'read modes/a.md'));
  write(join(claude, 'skills', 'synced', 'account', 'wa-ui', 'modes', 'a.md'), 'use design:page');
  write(join(claude, 'skills', 'synced', 'account', 'mine', 'SKILL.md'), skill('a second one of this name'));
  const plugin = join(claude, 'plugins', 'synced', 'account', 'id-1');
  write(join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'design', skills: ['./skills/more/extra', '../../../../../outside'] }));
  write(join(plugin, 'skills', 'page', 'SKILL.md'), skill("'it''s a page'", '${CLAUDE_PLUGIN_ROOT}/shared.md'));
  write(join(plugin, 'skills', 'more', 'extra', 'SKILL.md'), skill('extra'));
  write(join(plugin, 'shared.md'), 'shared');
  write(join(home, 'outside', 'SKILL.md'), skill('not part of the plugin'));
  symlinkSync(join(home, 'outside'), join(plugin, 'skills', 'linked'));
  for (const [name, on] of [['on', true], ['off', false]] as const) {
    write(join(claude, 'market', name, '.claude-plugin', 'plugin.json'), JSON.stringify({ name }));
    write(join(claude, 'market', name, 'skills', 'go', 'SKILL.md'), skill(`${on}`));
  }
  write(join(claude, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: Object.fromEntries(['on', 'off'].map((name) => [`${name}@m`, [{ installPath: join(claude, 'market', name) }]])) }));
  write(join(claude, 'settings.json'), JSON.stringify({ enabledPlugins: { 'on@m': true, 'off@m': false } }));
  return claude;
}

test('skills of the user, their account and their plugins are listed', (t) => {
  const home = join(tempFolder(t), 'home');
  assert.deepEqual(listSkills(home), []);
  makeSkills(home);
  assert.deepEqual(listSkills(home).map(({ name, description }) => [name, description]), [
    ['mine', 'Folded text'], ['wa-ui', 'หน้าตา: "เว็บ"'], ['on:go', 'true'], ['design:page', "it's a page"], ['design:extra', 'extra'],
  ]);
});

test('a chosen skill is copied with the skills it names, but never what a link leads to', (t) => {
  const root = tempFolder(t);
  const claude = makeSkills(join(root, 'home'));
  writeFileSync(join(root, 'secret.txt'), 'secret');
  symlinkSync(join(root, 'secret.txt'), join(claude, 'skills', 'synced', 'account', 'wa-ui', 'link.txt'));
  const text = useSkills(join(root, 'home'), ['/mine first', '/wa-ui make a page'], join(root, 'run'));
  const file = (name: string) => new RegExp(`(?:^- |")${name}(?:: |". Read )(\\S+SKILL\\.md)`, 'm').exec(text)?.[1] ?? '';
  assert.match(readFileSync(file('wa-ui'), 'utf8'), /modes\/a\.md/);
  assert.ok(existsSync(join(dirname(file('wa-ui')), 'modes', 'a.md')) && !existsSync(join(dirname(file('wa-ui')), 'link.txt')));
  assert.equal(readFileSync(join(dirname(file('design:page')), '..', '..', 'shared.md'), 'utf8'), 'shared');
  assert.match(text, /chose earlier[^]*- mine: /);
  assert.ok([file('wa-ui'), file('design:page'), file('mine')].every((path) => path.startsWith(join(root, 'run'))));
  assert.match(useSkills(join(root, 'home'), ['/wa-ui make a page', 'yes, the second one'], join(root, 'run2')), /chose earlier[^]*- wa-ui: /);
  for (const plain of ['/Users/me/file.txt is broken', 'about /wa-ui', '/']) assert.equal(useSkills(join(root, 'home'), [plain], join(root, 'run3')), '');
});

test('the page gets the list, and the agent gets the chosen skill while its run lasts', async (t) => {
  const app = await start(t);
  makeSkills(app.options.home);
  assert.deepEqual((await app.request('GET', 'skills')).body.skills[1], { name: 'wa-ui', description: 'หน้าตา: "เว็บ"' });
  const chat = await app.createChat();
  await app.send(chat.id, '/wa-ui [inspect]');
  const { messages } = await app.finished(chat.id);
  assert.equal(messages[0].text, '/wa-ui [inspect]');
  const { prompt } = JSON.parse(messages[1].text);
  assert.ok(prompt.startsWith('\n/wa-ui [inspect]')); // Claude must not run it as a command of its own.
  const path = /Read (\S+SKILL\.md) first/.exec(prompt)![1]!;
  assert.ok(path.startsWith(join(app.options.dataDir, 'runs')) && !existsSync(path));
});
