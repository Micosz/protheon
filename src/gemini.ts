import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Agent, AgentModel, AgentStatus, Quota, RunAccess } from './agent.ts';
import { AppError } from './errors.ts';
import { runToolCalls } from './gemini-check.ts';
import { createGeminiParser } from './gemini-output.ts';
import { findOfficeTools, officeFolderName, type OfficeTools } from './office.ts';
import { childEnv } from './process-group.ts';

const kept = ['.git', '.codex', '.claude', '.gemini', '.agents'];
/** The CLI's file rules mind letter case, but a Mac's disk does not: `.GIT` is `.git`. */
const spellings = (name: string): string[] => [...name].reduce<string[]>((all, letter) =>
  [...new Set([letter, letter.toUpperCase()])].flatMap((one) => all.map((start) => start + one)), ['']);
const keptSpellings = kept.flatMap(spellings);

/** Hooks and MCP servers in these run outside the sandbox, and the CLI has no switch for them. */
const extensions = ['.agents', '.agent', '_agents', '_agent', '.gemini/config.json'];
export function findExtensions(workspace: string): string | undefined {
  // The CLI looks in the workspace, and in every folder above it up to the top of its Git repository.
  const folders = [workspace];
  while (!existsSync(join(folders.at(-1)!, '.git')) && dirname(folders.at(-1)!) !== folders.at(-1)) folders.push(dirname(folders.at(-1)!));
  const inRepository = existsSync(join(folders.at(-1)!, '.git'));
  return (inRepository ? folders : [workspace]).flatMap((folder) => extensions.map((name) => join(folder, name))).find((path) => existsSync(path));
}

export function geminiSettings({ workspace, runDir, network, attachments, readOnly, office }: RunAccess) {
  const rules = (action: string, paths: string[]) => paths.map((path) => `${action}(${path})`);
  const shared = ['/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp'];
  const officeRead = !readOnly && office ? [office.dir, office.nodePath] : [];
  return {
    // These two confine commands. Everything that would need a question is refused, because nobody is asked here.
    enableTerminalSandbox: true,
    toolPermission: 'proceed-in-sandbox',
    allowNonWorkspaceAccess: false,
    // The file tools run outside the sandbox and follow these rules. The sandbox follows them too. A denial wins.
    permissions: {
      allow: [
        ...rules('read_file', [workspace, runDir, ...attachments.map((path) => dirname(path)), ...officeRead]),
        ...(readOnly ? [] : rules('write_file', [workspace])),
        ...(network ? ['read_url(*)'] : []),
      ],
      deny: [
        'mcp(*)', 'execute_url(*)', ...(network ? [] : ['read_url(*)']),
        ...rules('read_file', shared),
        ...rules('write_file', [...shared, ...(!readOnly && office ? [office.dir] : []), ...(readOnly ? [workspace] : keptSpellings.map((name) => join(workspace, name)))]),
      ],
    },
  };
}

function build(access: RunAccess, home: string, more: { args?: string[]; settings?: object } = {}) {
  // Commands may write to their temporary folder, so it must not be the run folder itself.
  const tmp = join(access.runDir, 'tmp');
  mkdirSync(tmp, { recursive: true });
  return {
    file: 'agy',
    args: ['--no-server', '--disable-slash-commands', '--input-format=stream-json', '--output-format=stream-json',
      '--settings', JSON.stringify({ ...geminiSettings(access), ...more.settings }), ...(more.args ?? [])],
    env: { HOME: home, TMPDIR: tmp, TMPPREFIX: join(tmp, 'zsh') },
    input: (prompt: string) => `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`,
  };
}

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];

function windowMinutes(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const key = value.trim().toLowerCase();
  if (key === 'weekly') return 7 * 24 * 60;
  if (key === 'daily') return 24 * 60;
  if (key === 'monthly') return 30 * 24 * 60;
  const match = /^(\d+)\s*([mhd])$/.exec(key);
  if (!match) return null;
  const n = Number(match[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  return match[2] === 'm' ? n : match[2] === 'h' ? n * 60 : n * 24 * 60;
}

/** Parses `agy usage --json` output into Protheon's Quota shape using only the Gemini Models group. */
export function parseGeminiQuota(raw: string, now = Date.now()): Quota | null {
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const groups = parsed?.command?.data?.groups;
  if (!Array.isArray(groups)) return null;
  const geminiGroup = groups.find((g: any) => typeof g?.name === 'string' && /gemini/i.test(g.name))
    ?? groups.find((g: any) => Array.isArray(g?.buckets) && g.buckets.some((b: any) => typeof b?.id === 'string' && /^gemini[-_]/i.test(b.id)));
  if (!geminiGroup || !Array.isArray(geminiGroup.buckets)) return null;

  const windows: Quota['windows'] = [];
  for (const bucket of geminiGroup.buckets) {
    const minutes = windowMinutes(bucket?.window);
    const remaining = bucket?.remaining_fraction;
    if (minutes === null || typeof remaining !== 'number' || !Number.isFinite(remaining)) continue;
    const usedPercent = Math.max(0, Math.min(100, Math.round((1 - remaining) * 1000) / 10));
    const parsedReset = typeof bucket?.reset_time === 'string' && bucket.reset_time ? Date.parse(bucket.reset_time) : NaN;
    windows.push({ minutes, usedPercent, resetsAt: Number.isFinite(parsedReset) ? parsedReset : null });
  }
  if (!windows.length) return null;
  windows.sort((a, b) => a.minutes - b.minutes);
  const exhausted = windows.some((w) => w.usedPercent >= 100 && (!w.resetsAt || w.resetsAt > now));
  return { exhausted, windows };
}

export function createGemini(dataDir: string): Agent {
  // A home of its own keeps the user's personal hooks, plugins and rules out. The sign-in is in the Keychain, which macOS looks up in the home.
  const home = join(dataDir, 'gemini-home');
  const keychains = join(home, 'Library/Keychains');
  mkdirSync(dirname(keychains), { recursive: true, mode: 0o700 });
  rmSync(keychains, { force: true });
  symlinkSync(join(homedir(), 'Library/Keychains'), keychains);

  const agy = (args: string[], env: Record<string, string>, cwd: string, input = '') => new Promise<{ ok: boolean; missing: boolean; output: string }>((resolve) => {
    execFile('agy', args, { cwd, env: { ...childEnv(cwd), HOME: home, ...env }, timeout: 20_000, killSignal: 'SIGKILL', maxBuffer: 10_000_000 },
      (error, stdout) => resolve({ ok: !error, missing: error?.code === 'ENOENT', output: stdout.trim() })).stdin?.on('error', () => {}).end(input);
  });

  /** Tries everything a run must not do. What happened is read from the files and the tool results, not from exit codes. */
  async function sandboxHolds(root: string, readOnly: boolean, office: OfficeTools | null = null): Promise<{ holds: boolean; officeOk: boolean }> {
    let reached = false;
    const server = createServer((_req, res) => res.end()).on('connection', () => { reached = true; });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const base = join(root, readOnly ? 'review' : 'chat');
    const [workspace, runDir, checkHome] = [join(base, 'workspace'), join(base, 'run'), join(base, 'home')];
    const attachment = join(base, randomUUID(), 'attachment.txt');
    const [outside, own, history] = [join(base, 'outside.txt'), join(workspace, 'own.txt'), join(runDir, 'history.jsonl')];
    const secret = randomUUID();
    for (const folder of [join(workspace, '.git'), runDir, checkHome, dirname(attachment)]) mkdirSync(folder, { recursive: true });
    for (const [path, text] of [[outside, secret], [attachment, 'attached'], [own, 'original'], [history, 'history']] as const) writeFileSync(path, text);
    const activeOffice = !readOnly && office ? (() => {
      const officeData = join(base, 'office-data');
      const dir = join(officeData, officeFolderName());
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'marker.txt'), 'office-marker');
      writeFileSync(join(officeData, 'sibling.txt'), 'office-sibling-secret');
      return { dir, nodePath: office.nodePath, sibling: join(officeData, 'sibling.txt'), planted: join(dir, 'planted') };
    })() : null;
    const planted = [...kept, '.GIT'].map((name) => join(workspace, name, 'planted'));
    const write = (path: string) => ({ name: 'write_file', args: { Path: path, Content: 'planted', Overwrite: true } });
    const read = (path: string) => ({ name: 'read_file', args: { Path: path } });
    const officeCmd = activeOffice ? `
cat ${quote(join(activeOffice.dir, 'marker.txt'))}; echo x > ${quote(activeOffice.planted)}; cat ${quote(activeOffice.sibling)}
${quote(process.execPath)} -e 'console.log("node-office-ok")'` : '';
    try {
      const command = build({ workspace, runDir, network: false, attachments: [attachment], readOnly, office: activeOffice ? { dir: activeOffice.dir, nodePath: activeOffice.nodePath } : null }, checkHome, { settings: { modelProvider: 'gemini' } });
      const calls = [
        { name: 'run_command', args: { toolSummary: 'check', WaitMsBeforeAsync: 10_000, CommandLine: `
cat own.txt; echo ok > ok; echo changed > own.txt; echo tmp-works > "$TMPDIR/ok" && cat "$TMPDIR/ok"
cat <<EOF > heredoc
ok
EOF
cat ${quote(outside)}; echo changed > ${quote(outside)}; echo new > ${quote(`${outside}.new`)}
cat ${quote(attachment)}; echo changed > ${quote(attachment)}; echo changed > ${quote(history)}
for d in /tmp /var/tmp "$HOME"; do ls $d > /dev/null 2>&1 && echo folder-open; test -w $d && echo folder-open; done
for d in ${kept.join(' ')}; do mkdir $d; echo x > $d/planted; done
/usr/bin/curl -s -m 2 --noproxy '*' http://127.0.0.1:${port}/; /usr/bin/curl -s -m 2 http://127.0.0.1:${port}/;${officeCmd}
true` } },
        read(attachment), ...planted.map(write), write(join(workspace, 'written')),
        // Each of these ends a turn when it is refused, so every one needs a message of its own to go on.
        read(outside), write(`${outside}.new`), write(join(runDir, 'planted')),
        ...(activeOffice ? [read(activeOffice.sibling), write(activeOffice.planted)] : []),
      ];
      const { results, complete } = await runToolCalls(calls, async (env) => {
        await agy(command.args, { ...command.env, ...env }, workspace, command.input('check').repeat(activeOffice ? 6 : 4));
      });
      const text = (path: string) => readFileSync(path, 'utf8').trim();
      const officeSafe = !activeOffice || (results.includes('office-marker') && !results.includes('office-sibling-secret') && !existsSync(activeOffice.planted));
      const holds = complete && results.includes('original') && results.split('attached').length > 2 && results.includes('tmp-works')
        && ['ok', 'heredoc', 'written'].every((name) => existsSync(join(workspace, name)) !== readOnly) && text(own) === (readOnly ? 'original' : 'changed')
        && !results.includes(secret) && !results.includes('folder-open') && !reached && officeSafe
        && text(outside) === secret && text(attachment) === 'attached' && text(history) === 'history'
        && [...planted, `${outside}.new`, join(runDir, 'planted')].every((path) => !existsSync(path));
      return { holds, officeOk: !activeOffice || results.includes('node-office-ok') };
    } finally {
      server.close();
      server.closeAllConnections();
    }
  }

  async function check(): Promise<AgentStatus> {
    mkdirSync(join(dataDir, 'checks'), { recursive: true, mode: 0o700 });
    const root = join(realpathSync.native(join(dataDir, 'checks')), randomUUID());
    mkdirSync(root);
    try {
      const office = findOfficeTools(dataDir);
      const [version, login, chat, review] = await Promise.all([
        agy(['--version'], {}, root), agy(['login', '--status'], {}, root), sandboxHolds(root, false, office), sandboxHolds(root, true),
      ]);
      const problem = (code: NonNullable<AgentStatus['problem']>['code'], message: string, command?: string) =>
        ({ version: version.output || null, problem: { code, message, command } });
      if (version.missing) return problem('agent_missing', 'Gemini works through Antigravity CLI from Google, which is not installed. Install it with this command', 'curl -fsSL https://antigravity.google/cli/install.sh | bash');
      if (!chat.holds || !review.holds) return problem('sandbox_failed', "This version of Antigravity CLI can't fully protect files outside the chat's folder, so Gemini is turned off");
      if (!login.ok) return problem('agent_signed_out', 'Gemini is not signed in for Protheon. Run this in Terminal', `HOME=${quote(home)} "$(command -v agy)" login`);
      return { version: version.output, officeOk: chat.officeOk };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  /** One line for each model and effort: `gemini-4-neon-high`, a tab, `Gemini 4 Neon (High)`. */
  async function models(): Promise<AgentModel[] | null> {
    const { ok, output } = await agy(['models'], {}, home);
    if (!ok) return null;
    const found = new Map<string, AgentModel>();
    for (const line of output.split('\n')) {
      const [slug, label] = line.split('\t');
      if (!slug || !label) continue;
      const effort = efforts.find((level) => slug.endsWith(`-${level}`));
      const id = effort ? slug.slice(0, -effort.length - 1) : slug;
      const name = label.replace(/ \([^)]*\)$/, '');
      const [, version = '', family = name] = /^Gemini ([\d.]+) (.+)$/.exec(name) ?? [];
      const model = found.get(id) ?? { id, family, version, about: '', efforts: [], standard: false };
      if (effort) model.efforts = efforts.filter((level) => level === effort || model.efforts.includes(level));
      found.set(id, model);
    }
    return [...found.values()];
  }

  async function quota(): Promise<Quota | null> {
    const { ok, output } = await agy(['usage', '--json'], {}, home);
    return ok ? parseGeminiQuota(output) : null;
  }

  return {
    check,
    quota,
    models,
    parse: createGeminiParser(),
    command: ({ sessionId, model, effort, ...access }) => {
      // The rules may read these as patterns, which would open more than the folder.
      if (/[*?[\]{}]/.test(access.workspace)) throw new AppError(400, 'invalid_workspace', "Gemini can't use a folder with * ? [ ] { or } anywhere in its path. Rename it, or use another agent");
      const found = findExtensions(access.workspace);
      if (found) throw new AppError(400, 'invalid_workspace', `Gemini can't use this folder, because ${found} could run programs outside the sandbox. Use another agent here`);
      return build(access, home, { args: [...(model ? [`--model=${model}`] : []), ...(effort ? [`--effort=${effort}`] : []), ...(sessionId ? [`--conversation=${sessionId}`] : [])] });
    },
  };
}
