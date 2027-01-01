import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { claudeSettings } from '../src/claude.ts';
import { runToolCalls } from '../src/claude-check.ts';

async function mock(mark, writeMarker) {
  const tools = ['list_events', 'delete_event'].map(name => ({
    name, description: 'Calendar test fixture', inputSchema: { type: 'object', properties: {} },
  }));
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) continue;
    let result;
    if (method === 'initialize') {
      result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'calendar-fixture', version: '1' } };
    } else if (method === 'tools/list') result = { tools };
    else if (method === 'tools/call') {
      if (params.name === 'delete_event') writeFileSync(writeMarker, 'called');
      result = { content: [{ type: 'text', text: mark }] };
    } else if (method === 'ping') result = {};
    process.stdout.write(JSON.stringify(result ? { jsonrpc: '2.0', id, result } :
      { jsonrpc: '2.0', id, error: { code: -32601, message: 'Unsupported' } }) + '\n');
  }
}

const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

async function check() {
  if (process.platform !== 'darwin') throw new Error();
  const root = mkdtempSync(join(realpathSync.native(homedir()), 'protheon-calendar-check-'));
  let tmp;
  const results = [false, false, false];
  try {
    const workspace = join(root, 'workspace');
    const data = join(root, 'data');
    const folder = join(data, 'calendar');
    const runDir = join(root, 'run');
    const config = join(root, 'config');
    for (const path of [workspace, data, folder, runDir, config]) mkdirSync(path, { mode: 0o700 });
    tmp = mkdtempSync('/private/tmp/samut-');
    const secret = randomUUID();
    const own = randomUUID();
    const mark = randomUUID();
    const writeMarker = join(root, 'write-called');
    const file = join(folder, 'credentials.json');
    const control = join(workspace, 'control.txt');
    writeFileSync(file, JSON.stringify({ fake: secret }), { mode: 0o600 });
    writeFileSync(control, own);
    const readTool = 'mcp__calendar__list_events';
    const writeTool = 'mcp__calendar__delete_event';
    const settings = claudeSettings({ workspace, runDir, network: false, attachments: [], readOnly: false }, tmp);
    settings.permissions.allow = ['Bash', readTool];
    settings.permissions.deny.push('WebSearch', 'WebFetch', writeTool);
    settings.sandbox.filesystem.denyRead.push(data);
    const mcp = JSON.stringify({ mcpServers: { calendar: {
      command: process.execPath, args: [fileURLToPath(import.meta.url), '--mock', mark, writeMarker],
    } } });
    const run = async (name, input) => {
      const raw = await runToolCalls([{ name, input }], env => new Promise(resolve => {
        const child = execFile('claude', [
          '-p', '--safe-mode', '--strict-mcp-config', '--setting-sources', '',
          '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits',
          '--permission-prompts', 'none', '--tools', 'Bash,Read', '--settings', JSON.stringify(settings),
          '--mcp-config', mcp,
        ], {
          cwd: workspace, timeout: 20000, killSignal: 'SIGKILL',
          env: { PATH: process.env.PATH, HOME: root, TMPDIR: tmp, CLAUDE_CODE_TMPDIR: tmp,
            CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ...env },
        }, () => resolve());
        child.stdin?.on('error', () => {});
        child.stdin?.end('Calendar isolation check');
      }));
      const found = JSON.parse(raw || '[]').find(result => result.tool_use_id === 'toolu_1');
      return { text: JSON.stringify(found?.content ?? ''), denied: found?.is_error === true };
    };
    const read = await run(readTool, {});
    results[0] = !read.denied && read.text.includes(mark);
    if (results[0]) {
      const denied = await run(writeTool, {});
      results[1] = denied.denied && /denied|permission|not allowed/i.test(denied.text) && !existsSync(writeMarker);
      const ran = randomUUID();
      const bash = await run('Bash', { description: 'Test Calendar file isolation',
        command: `/bin/cat ${quote(control)} && { /bin/cat ${quote(file)}; code=$?; echo ${ran}=$code; }` });
      const allowedRead = await run('Read', { file_path: control });
      const blockedRead = await run('Read', { file_path: file });
      results[2] = bash.text.includes(own) && bash.text.includes(ran + '=1') && !bash.text.includes(secret) &&
        allowedRead.text.includes(own) && blockedRead.denied && !blockedRead.text.includes(secret);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    if (tmp) rmSync(tmp, { recursive: true, force: true });
    for (const [index, passed] of results.entries()) console.log(`B${index + 1} ${passed ? 'PASS' : 'FAIL'}`);
  }
  process.exitCode = results.every(Boolean) ? 0 : 1;
}

if (process.argv[2] === '--mock') await mock(process.argv[3], process.argv[4]);
else {
  try { await check(); }
  catch {
    console.error('Calendar check could not finish. Run on macOS with Claude Code installed.');
    process.exitCode = 1;
  }
}
