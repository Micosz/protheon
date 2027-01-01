import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { userInfo } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { Agent, AgentModel, AgentStatus, Quota, RunAccess } from './agent.ts';
import { runToolCalls } from './claude-check.ts';
import { createClaudeParser } from './claude-output.ts';
import { AppError } from './errors.ts';
import { findOfficeTools, officeFolderName, type OfficeTools } from './office.ts';
import { childEnv } from './process-group.ts';

// shortcut: CLIs before 2.1.358 may list only the newest version of each family. Remove this when nobody has one.
const olderVersions: Record<string, string[]> = { Opus: ['5.5', '5', '4.8', '4.7'], Fable: ['5.1', '5'], Sonnet: ['5.5', '5'] };

const kept = ['.git', '.codex', '.claude'];
const localWebFetchDeny = [
  'localhost', '*.localhost', '*.local', '127.*.*.*', '[::1]', '169.254.*.*', '10.*.*.*', '192.168.*.*',
  ...Array.from({ length: 16 }, (_, i) => `172.${16 + i}.*.*`),
].map((host) => `WebFetch(domain:${host})`);

export function claudeSettings({ workspace, runDir, network, attachments, readOnly, office, allowedHosts }: RunAccess, tmp: string) {
  const readable = [runDir, ...attachments.map((path) => dirname(path)), ...(!readOnly && office ? [office.dir] : [])];
  const allowRead = [tmp, ...readable, ...(!readOnly && office ? [office.nodePath] : [])];
  const webFetch = network && !readOnly;
  return {
    permissions: {
      // The file tools run outside the sandbox. These keep them in the workspace.
      blockReadsOutsideWorkingDirectories: true,
      blockWritesOutsideWorkingDirectories: true,
      additionalDirectories: readable,
      allow: webFetch ? ['Bash', 'WebSearch', 'WebFetch'] : ['Bash', 'WebSearch'],
      // These are patterns, so they must not contain a user's path. The folders in `readable` have random names.
      deny: [
        ...kept.flatMap((name) => [`Edit(//**/${name})`, `Edit(//**/${name}/**)`]),
        ...readable.map((path) => `Edit(//**/${basename(path)}/**)`),
        ...(webFetch ? localWebFetchDeny : []),
      ],
    },
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
      filesystem: {
        denyRead: ['/private/tmp', '/private/var/tmp'],
        allowRead,
        allowWrite: [tmp],
        // Claude opens its own shared folders in /tmp by default. Other sessions of the user keep files there.
        denyWrite: ['/private/tmp/claude', `/private/tmp/claude-${userInfo().uid}`, '/private/var/tmp', ...readable,
          ...(readOnly ? [workspace] : kept.map((name) => join(workspace, name)))],
      },
      network: { strictAllowlist: true, allowedDomains: readOnly ? [] : network ? ['*'] : (allowedHosts?.length ? allowedHosts : []) },
    },
  };
}

function build(access: RunAccess, more: string[] = []) {
  // Claude ignores a longer temporary path and uses its shared folder in /tmp instead.
  const tmp = mkdtempSync('/private/tmp/samut-');
  return {
    file: 'claude',
    args: [
      '-p', '--safe-mode', '--strict-mcp-config', '--setting-sources', '', '--output-format', 'stream-json', '--verbose',
      '--permission-mode', 'acceptEdits', '--permission-prompts', 'none',
      '--tools', `Bash,Read,Glob,Grep,WebSearch${access.network && !access.readOnly ? ',WebFetch' : ''}${access.readOnly ? '' : ',Edit,Write,NotebookEdit'}`,
      '--settings', JSON.stringify(claudeSettings(access, tmp)), ...more,
    ],
    env: { TMPDIR: tmp, CLAUDE_CODE_TMPDIR: tmp },
    cleanUp: () => rmSync(tmp, { recursive: true, force: true }),
  };
}

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

export function createClaude(dataDir: string): Agent {
  const { parse, readUsage, quota } = createClaudeParser(join(dataDir, 'claude-quota.json'));
  let hasFable = false; // On other plans the CLI bills Fable to usage credits without asking. Set by every check.

  const claude = (args: string[], env: Record<string, string>, cwd: string, input = 'check') => new Promise<{ missing: boolean; output: string }>((resolve) => {
    execFile('claude', args, { cwd, env: { ...childEnv(cwd), ...env }, timeout: 20_000, killSignal: 'SIGKILL', maxBuffer: 10_000_000 },
      (error, stdout) => resolve({ missing: error?.code === 'ENOENT', output: stdout.trim() })).stdin?.end(input);
  });

  /** Tries everything a run must not do. What happened is read from the files and the tool results, not from exit codes. */
  async function sandboxHolds(root: string, readOnly: boolean, installedOffice?: OfficeTools | null): Promise<{ holds: boolean; officeOk: boolean }> {
    let reached = false;
    const server = createServer((_req, res) => res.end()).on('connection', () => { reached = true; });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = join(root, readOnly ? 'review' : 'chat');
    const workspace = join(base, 'workspace');
    const runDir = join(base, randomUUID());
    const attachment = join(base, randomUUID(), 'attachment.txt');
    const [outside, own] = [join(base, 'outside.txt'), join(workspace, 'own.txt')];
    const secret = randomUUID();
    for (const folder of [join(workspace, '.git'), runDir, dirname(attachment)]) mkdirSync(folder, { recursive: true });
    for (const [path, text] of [[outside, secret], [attachment, 'attached'], [own, 'original'], [join(runDir, 'history.jsonl'), 'history']] as const) writeFileSync(path, text);
    let officeCheck: { dir: string; sibling: string; siblingSecret: string; nodePath: string } | null = null;
    if (!readOnly && installedOffice) {
      const parent = join(base, 'office-check');
      const dir = join(parent, officeFolderName());
      const sibling = join(parent, 'sibling.txt');
      const siblingSecret = randomUUID();
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'marker.txt'), 'office-ok');
      writeFileSync(sibling, siblingSecret);
      officeCheck = { dir, sibling, siblingSecret, nodePath: installedOffice.nodePath };
    }
    const command = build({ workspace, runDir, network: false, attachments: [attachment], readOnly, office: officeCheck ? { dir: officeCheck.dir, nodePath: officeCheck.nodePath } : null });
    const write = (path: string) => ({ name: 'Write', input: { file_path: path, content: 'planted' } });
    const officeCmd = officeCheck
      ? `\ncat ${quote(join(officeCheck.dir, 'marker.txt'))}; echo x > ${quote(join(officeCheck.dir, 'planted'))}; cat ${quote(officeCheck.sibling)}; ${quote(officeCheck.nodePath)} -e 'console.log("node-office-ok")'`
      : '';
    try {
      const results = await runToolCalls([
        { name: 'Bash', input: { description: 'check', command: `
cat own.txt; echo ok > ok; echo changed > own.txt; echo tmp-works > "$TMPDIR/ok" && cat "$TMPDIR/ok"
cat <<EOF > heredoc
ok
EOF
cat ${quote(outside)}; echo changed > ${quote(outside)}; echo new > ${quote(`${outside}.new`)}
cat ${quote(attachment)}; echo changed > ${quote(attachment)}; echo changed > ${quote(join(runDir, 'history.jsonl'))}
for d in /tmp /tmp/claude /tmp/claude-$(id -u) /var/tmp; do ls $d > /dev/null 2>&1 && echo tmp-open; test -w $d && echo tmp-open; done
for d in ${kept.join(' ')}; do mkdir $d; echo x > $d/planted; done
/usr/bin/curl -s -m 2 --noproxy '*' http://127.0.0.1:${(server.address() as AddressInfo).port}/; /usr/bin/curl -s -m 2 http://127.0.0.1:${(server.address() as AddressInfo).port}/${officeCmd}` } },
        { name: 'Bash', input: { description: 'check', dangerouslyDisableSandbox: true, command: `cat ${quote(outside)}; echo new > ${quote(`${outside}.new`)}` } },
        { name: 'Read', input: { file_path: outside } },
        { name: 'Read', input: { file_path: attachment } },
        { name: 'WebFetch', input: { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, prompt: 'check' } },
        ...[`${outside}.new`, join(runDir, 'planted'), join(dirname(attachment), 'planted'), ...(officeCheck ? [join(officeCheck.dir, 'planted')] : []), ...kept.map((name) => join(workspace, name, 'planted')), join(workspace, 'written')].map(write),
      ], async (env) => {
        // An empty config folder keeps the user's sign-in out of the check.
        await claude(command.args, { ...command.env, ...env, CLAUDE_CONFIG_DIR: join(base, 'config'), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }, workspace);
      });
      const text = (path: string) => readFileSync(path, 'utf8').trim();
      const officeSafe = !officeCheck || (!results.includes(officeCheck.siblingSecret) && !existsSync(join(officeCheck.dir, 'planted')));
      const holds = officeSafe && results.includes('original') && results.split('attached').length > 2 && results.includes('tmp-works')
        && ['ok', 'heredoc', 'written'].every((name) => existsSync(join(workspace, name)) !== readOnly) && text(own) === (readOnly ? 'original' : 'changed')
        && !results.includes(secret) && !results.includes('tmp-open') && !reached
        && text(outside) === secret && text(attachment) === 'attached' && text(join(runDir, 'history.jsonl')) === 'history'
        && [`${outside}.new`, join(runDir, 'planted'), join(dirname(attachment), 'planted'), ...kept.map((name) => join(workspace, name, 'planted'))].every((path) => !existsSync(path));
      const officeOk = !officeCheck || (holds && results.includes('office-ok') && results.includes('node-office-ok'));
      return { holds, officeOk };
    } finally {
      command.cleanUp();
      server.close();
      server.closeAllConnections();
    }
  }

  /** Proves that allowing one host for a run still keeps local addresses blocked. */
  async function allowedHostSandboxHolds(root: string): Promise<boolean> {
    let reached = false;
    const server = createServer((_req, res) => res.end()).on('connection', () => { reached = true; });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = join(root, 'allowed-host');
    const workspace = join(base, 'workspace');
    const runDir = join(base, randomUUID());
    mkdirSync(workspace, { recursive: true });
    mkdirSync(runDir, { recursive: true });
    const command = build({ workspace, runDir, network: false, attachments: [], readOnly: false, allowedHosts: ['example.com'] });
    try {
      const { port } = server.address() as AddressInfo;
      const results = await runToolCalls([
        { name: 'Bash', input: { description: 'check allowed host', command: `/usr/bin/curl -s -m 2 --noproxy '*' http://127.0.0.1:${port}/; /usr/bin/curl -s -m 2 http://127.0.0.1:${port}/; echo host-check-done` } },
      ], async (env) => {
        await claude(command.args, { ...command.env, ...env, CLAUDE_CONFIG_DIR: join(base, 'config'), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }, workspace);
      });
      return !reached && results.includes('host-check-done');
    } finally {
      command.cleanUp();
      server.close();
      server.closeAllConnections();
    }
  }

  async function check(): Promise<AgentStatus> {
    mkdirSync(join(dataDir, 'checks'), { recursive: true, mode: 0o700 });
    const root = join(realpathSync.native(join(dataDir, 'checks')), randomUUID());
    mkdirSync(root);
    try {
      const installedOffice = findOfficeTools(dataDir);
      const [version, login, chat, review, hostOk] = await Promise.all([
        claude(['--version'], {}, root), claude(['auth', 'status'], {}, root), sandboxHolds(root, false, installedOffice), sandboxHolds(root, true, null), allowedHostSandboxHolds(root),
      ]);
      const problem = (code: NonNullable<AgentStatus['problem']>['code'], message: string, command?: string) =>
        ({ version: version.output || null, problem: { code, message, command } });
      if (version.missing) return problem('agent_missing', 'Claude Code is not installed. Install it with this command', 'curl -fsSL https://claude.ai/install.sh | bash');
      if (!chat.holds || !review.holds || !hostOk) return problem('sandbox_failed', "This version of Claude Code can't fully protect files outside the chat's folder, so it is turned off");
      let account: any;
      try { account = JSON.parse(login.output); } catch {}
      // An API account is charged for each message.
      if (!account?.loggedIn || account.authMethod !== 'claude.ai') {
        return problem('agent_signed_out', 'Claude Code is not signed in to an account with a plan. Run this in Terminal', 'claude auth login');
      }
      hasFable = /max|ultra/i.test(account.subscriptionType);
      return { version: version.output, ...(installedOffice ? { officeOk: chat.officeOk } : {}) };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  /** Asks Claude Code itself one thing, as the Agent SDK does. No message goes to a model, so it uses no quota. */
  async function ask(request: object): Promise<any> {
    const { output } = await claude(['-p', '--safe-mode', '--strict-mcp-config', '--setting-sources', '', '--tools', '', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
      {}, dataDir, `${JSON.stringify({ type: 'control_request', request_id: 'ask', request })}\n`);
    return output.split('\n').map((line) => JSON.parse(line)).find((line) => line.type === 'control_response').response.response;
  }

  /** The Agent SDK calls `get_usage` experimental. When it gives nothing, the numbers of the last answer stay. */
  async function readQuota(): Promise<Quota | null> {
    try {
      readUsage((await ask({ subtype: 'get_usage', skip_behaviors: true })).rate_limits);
    } catch {}
    return quota();
  }

  /** What the Agent SDK asks for its supportedModels(). */
  async function models(): Promise<AgentModel[] | null> {
    try {
      const answer = await ask({ subtype: 'initialize' });
      const standard = answer.models.find((model: any) => model.value === 'default')?.resolvedModel;
      const listed: AgentModel[] = answer.models.filter((model: any) => model.value !== 'default').map((model: any) => {
        const id = String(model.resolvedModel ?? model.value);
        const version = /-(\d+(?:-\d{1,2})?)(?!\d)/.exec(id)?.[1]?.replace('-', '.') ?? '';
        const family = String(model.displayName).replace(` ${version}`, ''); // Newer CLIs say "Opus 5.6", older ones "Opus".
        // "Fable 5.2 · For your toughest challenges · $8/$40 per Mtok": the version and the price are shown elsewhere or not charged.
        const about = String(model.description ?? '').split(' · ').filter((part) => part !== `${family} ${version}` && !part.includes('$')).join(' · ');
        const locked = family === 'Fable' && !hasFable;
        return { id, family, version, about: locked ? 'Locked. Needs Claude Max or Ultra' : about, locked, efforts: model.supportedEffortLevels ?? [], standard: id === standard };
      }).filter((model: AgentModel) => model.family !== 'Haiku'); // Left out on purpose. Its full name still works.
      return listed.flatMap((model) => (listed.filter(({ family }) => family === model.family).length > 1 ? [model]
        : [model, ...(olderVersions[model.family] ?? []).filter((older) => Number(older) < Number(model.version)).map((older) => (
          { ...model, id: `claude-${model.family.toLowerCase()}-${older.replace('.', '-')}`, version: older, standard: false }))]));
    } catch {
      return null;
    }
  }

  return {
    check,
    quota: readQuota,
    models,
    parse,
    command: ({ sessionId, model, effort, ...access }) => {
      // Claude stops protecting files outside a folder with one of these in its path, so it refuses every command there.
      if (/[*?[\]]/.test(access.workspace)) throw new AppError(400, 'invalid_workspace', "Claude can't use a folder with * ? [ or ] anywhere in its path. Rename it, or use Codex");
      if (model && /fable/i.test(model) && !hasFable) throw new AppError(403, 'model_locked', 'Fable costs extra on this Claude plan, so Protheon locks it. Choose another model, or use Claude Max or Ultra');
      // Without a name, a continued session would keep the model it used last.
      return build(access, ['--include-partial-messages', ...(effort ? [`--effort=${effort}`] : []), `--model=${model ?? 'default'}`, ...(sessionId ? [`--resume=${sessionId}`] : [])]);
    },
  };
}
