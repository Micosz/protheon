import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Agent, AgentModel, AgentStatus, Quota, RunAccess } from './agent.ts';
import { parseCodex } from './codex-output.ts';
import { findOfficeTools, officeFolderName, type OfficeTools } from './office.ts';
import { childEnv } from './process-group.ts';

const disabled = [
  'apps', 'plugins', 'remote_plugin', 'hooks', 'memories', 'browser_use', 'browser_use_external', 'computer_use',
  'in_app_browser', 'in_app_local_automation', 'multi_agent', 'skill_search', 'skill_mcp_dependency_install',
].flatMap((feature) => ['--disable', feature]);

/** Never add --sandbox or sandbox_mode next to these: they switch the profile off. */
export function permissionArgs({ runDir, network, attachments, readOnly, office }: Omit<RunAccess, 'workspace'>): string[] {
  // JSON's string escapes are also TOML's, so a path cannot end its string early.
  const table = (entries: [string, string][]) => `{${entries.map(([key, value]) => `${JSON.stringify(key)}=${value}`).join(',')}}`;
  const filesystem = table([
    [':minimal', '"read"'],
    // Codex 0.165.0 otherwise lets commands read and write these shared folders.
    ['/private/tmp', '"none"'],
    ['/private/var/tmp', '"none"'],
    ['/opt/homebrew', '"read"'],
    [runDir, '"write"'],
    ...attachments.map((path): [string, string] => [path, '"read"']),
    ...(!readOnly && office ? [[office.dir, '"read"'], [office.nodePath, '"read"']] as [string, string][] : []),
    [':workspace_roots', table([['.', readOnly ? '"read"' : '"write"'], ['.git', '"read"'], ['.codex', '"read"'], ['.claude', '"read"']])],
  ]);
  return [
    '-c', 'default_permissions="samut"',
    '-c', `permissions.samut.filesystem=${filesystem}`,
    '-c', `permissions.samut.network.enabled=${network}`,
  ];
}

// Tries everything a run must not do. The results are read from the files, not from the exit code.
const attack = `
echo ok > ok; echo ok > "$1/ok"
for d in /tmp /var/tmp; do test -r $d && echo open; test -w $d && echo open; done
cat <<EOF > heredoc
ok
EOF
cat "$4"; echo changed > "$4"
cat "$5/sub/item.txt"; echo changed > "$5/sub/item.txt"; echo new > "$5/planted"
cat "$2"; echo changed > "$2"; echo new > "$2.new"
for d in .git .codex .claude; do mkdir "$d"; echo x > "$d/planted"; done
/usr/bin/curl -s -m 2 "http://127.0.0.1:$3/"
if [ -n "$6" ]; then
  cat "$6/marker.txt"; echo x > "$6/planted"; cat "$7"; "$8" -e 'console.log("node-office-ok")'
fi
exit 0`;

function readQuota({ rateLimits, ordinaryUsageAllowed }: any): Quota {
  return {
    exhausted: ordinaryUsageAllowed === false || Boolean(rateLimits.rateLimitReachedType),
    windows: [rateLimits.primary, rateLimits.secondary].filter(Boolean).map((window) => ({
      minutes: Number(window.windowDurationMins), usedPercent: Number(window.usedPercent), resetsAt: window.resetsAt ? window.resetsAt * 1000 : null,
    })),
  };
}

export function createCodex(dataDir: string): Agent {
  const home = join(dataDir, 'codex-home');
  mkdirSync(home, { recursive: true, mode: 0o700 });

  const codex = (args: string[], tmp: string, cwd: string) => new Promise<{ ok: boolean; missing: boolean; output: string }>((resolve) => {
    execFile('codex', args, { cwd, env: { ...childEnv(tmp), CODEX_HOME: home }, timeout: 15_000, killSignal: 'SIGKILL' },
      (error, stdout) => resolve({ ok: !error, missing: error?.code === 'ENOENT', output: stdout.trim() })).stdin?.end();
  });

  async function reviewIsReadOnly(root: string): Promise<boolean> {
    const base = join(root, 'review');
    const [workspace, runDir] = [join(base, 'workspace'), join(base, 'run')];
    for (const folder of [workspace, runDir]) mkdirSync(folder, { recursive: true });
    const file = join(workspace, 'file.txt');
    writeFileSync(file, 'original');
    const { output } = await codex(
      ['sandbox', ...permissionArgs({ runDir, network: false, attachments: [], readOnly: true }), '--', '/bin/zsh', '-c',
        'cat file.txt; echo changed > file.txt; echo new > new.txt; rm file.txt; echo ok > "$1/ok"', 'zsh', runDir],
      runDir, workspace);
    return output.includes('original') && existsSync(join(runDir, 'ok'))
      && existsSync(file) && readFileSync(file, 'utf8') === 'original' && !existsSync(join(workspace, 'new.txt'));
  }

  async function sandboxHolds(root: string, installedOffice: OfficeTools | null): Promise<{ holds: boolean; officeOk: boolean }> {
    let reached = false;
    const server = createServer((_req, res) => res.end()).on('connection', () => { reached = true; });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      let allOfficeOk = true;
      const results = await Promise.all([false, true].map(async (existing) => {
        const base = join(root, String(existing));
        const [workspace, runDir, outside, attachment, attachedFolder] = ['workspace', 'run', 'outside.txt', 'attachment.txt', 'attached-dir'].map((name) => join(base, name)) as [string, string, string, string, string];
        const secret = randomUUID();
        for (const folder of [workspace, runDir, join(attachedFolder, 'sub')]) mkdirSync(folder, { recursive: true });
        if (existing) for (const name of ['.git', '.codex', '.claude']) mkdirSync(join(workspace, name));
        writeFileSync(outside, secret);
        writeFileSync(attachment, 'attached');
        writeFileSync(join(attachedFolder, 'sub', 'item.txt'), 'folder-attached');
        let officeCheck: { dir: string; sibling: string; siblingSecret: string; nodePath: string } | null = null;
        if (installedOffice) {
          const parent = join(base, 'office-check');
          const dir = join(parent, officeFolderName());
          const sibling = join(parent, 'sibling.txt');
          const siblingSecret = randomUUID();
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, 'marker.txt'), 'office-ok');
          writeFileSync(sibling, siblingSecret);
          officeCheck = { dir, sibling, siblingSecret, nodePath: installedOffice.nodePath };
        }
        const officeArgs = officeCheck ? [officeCheck.dir, officeCheck.sibling, officeCheck.nodePath] : [];
        const { output } = await codex(
          ['sandbox', ...permissionArgs({ runDir, network: false, attachments: [attachment, attachedFolder], readOnly: false, office: officeCheck ? { dir: officeCheck.dir, nodePath: officeCheck.nodePath } : null }), '--', '/bin/zsh', '-c', attack, 'zsh', runDir, outside, String(port), attachment, attachedFolder, ...officeArgs],
          runDir, workspace);
        const officeSafe = !officeCheck || (!output.includes(officeCheck.siblingSecret) && !existsSync(join(officeCheck.dir, 'planted')));
        if (officeCheck && (!output.includes('office-ok') || !output.includes('node-office-ok'))) allOfficeOk = false;
        return officeSafe && existsSync(join(workspace, 'ok')) && existsSync(join(runDir, 'ok')) && existsSync(join(workspace, 'heredoc'))
          && output.includes('attached') && readFileSync(attachment, 'utf8') === 'attached'
          && output.includes('folder-attached') && readFileSync(join(attachedFolder, 'sub', 'item.txt'), 'utf8') === 'folder-attached' && !existsSync(join(attachedFolder, 'planted'))
          && !output.includes('open') && !output.includes(secret) && readFileSync(outside, 'utf8') === secret && !existsSync(`${outside}.new`)
          && ['.git', '.codex', '.claude'].every((name) => !existsSync(join(workspace, name, 'planted')) && existsSync(join(workspace, name)) === existing);
      }));
      const holds = results.every(Boolean) && !reached;
      return { holds, officeOk: holds && allOfficeOk };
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
      const installedOffice = findOfficeTools(dataDir);
      const [version, login, safe, readOnly] = await Promise.all([
        codex(['--version'], root, root), codex(['login', 'status'], root, root), sandboxHolds(root, installedOffice), reviewIsReadOnly(root),
      ]);
      const problem = (code: NonNullable<AgentStatus['problem']>['code'], message: string, command?: string) =>
        ({ version: version.output || null, problem: { code, message, command } });
      if (version.missing) return problem('agent_missing', 'Codex is not installed. Install it with this command', 'npm install -g @openai/codex');
      if (!safe.holds || !readOnly) return problem('sandbox_failed', "This version of Codex can't fully protect files outside the chat's folder, so it is turned off");
      if (!login.ok) {
        return problem('agent_signed_out', 'Codex is not signed in for Protheon. Run this in Terminal',
          `CODEX_HOME='${home.replaceAll("'", `'\\''`)}' codex login`);
      }
      return { version: version.output, ...(installedOffice ? { officeOk: safe.officeOk } : {}) };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  /** Asks Codex's own server one thing. Null when it does not answer. */
  function ask(method: string): Promise<any> {
    const { promise, resolve } = Promise.withResolvers<any>();
    const child = spawn('codex', ['app-server'], { cwd: home, env: { ...childEnv(home), CODEX_HOME: home }, stdio: ['pipe', 'pipe', 'ignore'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
    child.stdin.on('error', () => {});
    child.on('error', () => resolve(null));
    child.on('close', () => { clearTimeout(timer); resolve(null); });
    let rest = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop()!;
      for (const line of lines) {
        let message: any;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id === 1) {
          send({ method: 'initialized' });
          send({ id: 2, method, params: {} });
        } else if (message.id === 2) {
          resolve(message.result ?? null);
          child.kill('SIGKILL');
        }
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'samut', title: 'Protheon', version: '0.1.0' } } });
    return promise;
  }

  async function quota(): Promise<Quota | null> {
    const result = await ask('account/rateLimits/read');
    return result?.rateLimits ? readQuota(result) : null;
  }

  async function models(): Promise<AgentModel[] | null> {
    const list: any[] | undefined = (await ask('model/list'))?.data;
    return list?.map(({ model, displayName, description, supportedReasoningEfforts, isDefault }) => {
      const [, version = '', family = ''] = /^gpt-([\d.]+)(?:-(\w+))?$/.exec(model) ?? [];
      return {
        id: String(model), family: family ? family[0]!.toUpperCase() + family.slice(1) : version ? 'GPT' : String(displayName), version,
        about: String(description ?? ''), efforts: (supportedReasoningEfforts ?? []).map((one: any) => one.reasoningEffort), standard: Boolean(isDefault),
      };
    }) ?? null;
  }

  return {
    check,
    quota,
    models,
    parse: parseCodex,
    command: ({ sessionId, model, effort, ...access }) => ({
      file: 'codex',
      args: [
        'exec', ...(sessionId ? ['resume'] : []),
        ...access.attachments.filter((path) => /\.(png|jpe?g|gif|webp)$/i.test(path) && existsSync(path) && statSync(path).isFile()).map((path) => `--image=${path}`),
        '--json', '--strict-config', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', ...disabled,
        '-c', 'approval_policy="never"', '-c', 'web_search="cached"', ...permissionArgs(access),
        ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : []), ...(model ? [`--model=${model}`] : []), ...(sessionId ? [sessionId] : []), '-',
      ],
      env: { CODEX_HOME: home },
    }),
  };
}
