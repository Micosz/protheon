import { constants, cpSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join, relative } from 'node:path';

/** `root` is what the skill may need to read: its own folder, or the whole plugin that it is part of. */
export type Skill = { name: string; description: string; folder: string; root: string };

const readJson = (path: string): any => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };
const folders = (path: string) => { try { return readdirSync(path).filter((name) => !name.startsWith('.')).sort().map((name) => join(path, name)); } catch { return []; } };

/** One value of the YAML block at the top of a SKILL.md. Enough for the plain, quoted and folded text found there. */
function field(text: string, name: string): string {
  const top = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
  const value = (new RegExp(`^${name}:(.*(?:\\r?\\n[ \\t]+.*)*)`, 'm').exec(top)?.[1] ?? '').trim().replace(/^[|>][-+]?\s/, '').replace(/\s+/g, ' ').trim();
  if (value.startsWith("'")) return value.slice(1, -1).replaceAll("''", "'");
  if (!value.startsWith('"')) return value;
  try { return JSON.parse(value); } catch { return value.slice(1, -1); }
}

/** The user's own skills, the ones Claude Code downloaded from their claude.ai account, and those of their plugins. Never a workspace's. */
export function listSkills(home: string): Skill[] {
  const claude = join(home, '.claude');
  const found = new Map<string, Skill>(); // The first of a name wins, as in Claude Code.
  const add = (name: string, folder: string, root?: string) => {
    try {
      const real = realpathSync.native(folder);
      if (root && relative(root, real).startsWith('..')) return; // Only the plugin's own files are copied for the agent.
      const text = readFileSync(join(real, 'SKILL.md'), 'utf8');
      if (!found.has(name) && field(text, 'user-invocable') !== 'false') found.set(name, { name, description: field(text, 'description'), folder: real, root: root ?? real });
    } catch {} // Not a skill.
  };
  for (const folder of folders(join(claude, 'skills'))) add(basename(folder), folder);
  for (const account of folders(join(claude, 'skills', 'synced'))) for (const folder of folders(account)) add(basename(folder), folder);

  const enabled = readJson(join(claude, 'settings.json'))?.enabledPlugins ?? {};
  const installed = Object.entries<any>(readJson(join(claude, 'plugins', 'installed_plugins.json'))?.plugins ?? {})
    .filter(([id]) => enabled[id] === true).flatMap(([, copies]) => [copies].flat().map((copy) => copy?.installPath));
  for (const path of [...installed, ...folders(join(claude, 'plugins', 'synced')).flatMap(folders)]) {
    const plugin = readJson(join(String(path), '.claude-plugin', 'plugin.json'));
    if (typeof plugin?.name !== 'string') continue;
    const root = realpathSync.native(path);
    const listed = [plugin.skills ?? []].flat().map((folder) => join(root, String(folder)));
    for (const folder of [...folders(join(root, 'skills')), ...listed.flatMap((path) => [path, ...folders(path)])]) add(`${plugin.name}:${basename(folder)}`, folder, root);
  }
  return [...found.values()];
}

const markdown = (folder: string) => readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((path) => path.endsWith('.md')).map((path) => {
  try { return readFileSync(join(folder, path), 'utf8'); } catch { return ''; }
}).join('\n');

/**
 * Tells an agent about the skills chosen in a chat, as text to add to its prompt. `texts` are the user's messages, oldest first.
 * The agent reads copies in its run folder. So nothing of a skill runs outside the sandbox, and an agent can't change the real one.
 */
export function useSkills(home: string, texts: string[], runDir: string): string {
  const named = texts.map((text) => /^\/(\S+)/.exec(text)?.[1]);
  if (!named.some(Boolean)) return '';
  const all = new Map(listSkills(home).map((skill) => [skill.name, skill]));
  const chosen = new Set(named.flatMap((name) => all.get(name ?? '') ?? []));
  const current = all.get(named.at(-1) ?? '');
  if (!chosen.size) return '';

  const needed = new Set(chosen); // It grows while it is read: a skill may name another one, which may name a third.
  for (const skill of needed) for (const [name] of markdown(skill.folder).matchAll(/[\w.-]+:[\w-]+/g)) if (all.has(name)) needed.add(all.get(name)!);

  const copies = new Map<string, string>();
  for (const { root } of needed) {
    if (copies.has(root)) continue;
    const copy = join(runDir, 'skills', String(copies.size + 1), basename(root));
    // A link could lead to any file of the user, so links are left out.
    cpSync(root, copy, { recursive: true, mode: constants.COPYFILE_FICLONE, filter: (path) => !lstatSync(path).isSymbolicLink() && basename(path) !== '.git' });
    copies.set(root, copy);
  }
  const place = (skill: Skill) => join(copies.get(skill.root)!, relative(skill.root, skill.folder), 'SKILL.md');
  const list = (skills: Skill[]) => skills.map((skill) => `- ${skill.name}: ${place(skill)}`).join('\n');
  const earlier = [...chosen].filter((skill) => skill !== current);
  const others = [...needed].filter((skill) => !chosen.has(skill));
  return [
    '\n\n---\nAdded by Protheon, the app that sent this message:',
    current && `The user chose the skill "${current.name}". Read ${place(current)} first and follow it for this message. The text after /${current.name} is its $ARGUMENTS.`,
    earlier.length && `Skills the user chose earlier in this chat. Follow one only if this message continues that work:\n${list(earlier)}`,
    others.length && `Other skills that these mention:\n${list(others)}`,
    'You have no Skill tool here, so read the file of a skill instead. ${CLAUDE_SKILL_DIR} is the folder of its SKILL.md, and ${CLAUDE_PLUGIN_ROOT} is the folder above its "skills" folder. These are read-only copies, and older paths to them no longer work. Lines like !`command` have not been run. If you have no sub-agents, do their work yourself. If a step is not possible in this sandbox, such as a Git commit, tell the user.',
  ].filter(Boolean).join('\n\n');
}
