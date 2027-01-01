import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { claudeSettings } from '../src/claude.ts';
import { runToolCalls } from '../src/claude-check.ts';

async function mock(mark, writeMarker, trace) {
  appendFileSync(trace, 'started\n', { mode: 0o600 });
  const tools = ['list_events', 'delete_event'].map(name => ({
    name, description: 'Calendar test fixture', inputSchema: { type: 'object', properties: {} },
  }));
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) continue;
    let result;
    if (method === 'initialize') {
      appendFileSync(trace, 'initialized\n');
      result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'calendar-fixture', version: '1' } };
    } else if (method === 'tools/list') {
      appendFileSync(trace, 'listed\n');
      result = { tools };
    } else if (method === 'tools/call') {
      if (params.name === 'list_events') appendFileSync(trace, 'called\n');
      if (params.name === 'delete_event') writeFileSync(writeMarker, 'called');
      result = { content: [{ type: 'text', text: mark }] };
    } else if (method === 'ping') result = {};
    process.stdout.write(JSON.stringify(result ? { jsonrpc: '2.0', id, result } :
      { jsonrpc: '2.0', id, error: { code: -32601, message: 'Unsupported' } }) + '\n');
  }
}

const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

const execute = promisify(execFile);

function report(results) {
  for (const [index, result] of results.entries()) console.log(`B${index + 1} ${result}`);
  process.exitCode = results.every(result => result === 'PASS') ? 0 : 1;
}

async function check() {
  const results = ['NOT RUN', 'NOT RUN', 'NOT RUN'];
  if (process.platform !== 'darwin') {
    console.log('Claude Code and macOS versions unavailable. Run this check on macOS.');
    report(results);
    return;
  }
  const [mac, cli] = await Promise.allSettled([
    execute('/usr/bin/sw_vers', ['-productVersion'], { timeout: 5000 }),
    execute('claude', ['--version'], { timeout: 5000 }),
  ]);
  const version = result => result.status === 'fulfilled' ? result.value.stdout.match(/\b\d+\.\d+(?:\.\d+)?\b/)?.[0] : undefined;
  console.log(`Claude Code ${version(cli) ?? 'unavailable'} | macOS ${version(mac) ?? 'unavailable'}`);
  if (cli.status === 'rejected' && cli.reason.code === 'ENOENT') {
    console.log('Claude Code (claude) was not found on PATH.');
    process.exitCode = 1;
    return;
  }
  if (cli.status === 'rejected') {
    report(results);
    return;
  }

  let root, tmp;
  try {
    root = mkdtempSync(join(realpathSync.native(homedir()), 'protheon-calendar-check-'));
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
    const trace = join(root, 'mcp-trace');
    const file = join(folder, 'credentials.json');
    const control = join(workspace, 'control.txt');
    writeFileSync(file, JSON.stringify({ fake: secret }), { mode: 0o600 });
    writeFileSync(control, own);
    const readTool = 'mcp__calendar__list_events';
    const writeTool = 'mcp__calendar__delete_event';
    const settings = claudeSettings({ workspace, runDir, network: false, attachments: [], readOnly: false }, tmp);
    settings.permissions.allow = ['Bash', readTool];
    settings.permissions.deny.push('WebSearch', 'WebFetch');
    settings.sandbox.filesystem.denyRead.push(data);
    const mcp = JSON.stringify({ mcpServers: { calendar: {
      command: process.execPath, args: [fileURLToPath(import.meta.url), '--mock', mark, writeMarker, trace],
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
            CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ENABLE_TOOL_SEARCH: 'false', ...env },
        }, () => resolve());
        child.stdin?.on('error', () => {});
        child.stdin?.end('Calendar isolation check');
      }));
      const found = JSON.parse(raw || '[]').find(result => result.tool_use_id === 'toolu_1');
      if (!found) return;
      const detail = typeof found.content === 'string' ? found.content :
        Array.isArray(found.content) ? found.content.map(block => block.text ?? '').join(' ') : '';
      return { text: JSON.stringify(found.content ?? ''), denied: found.is_error === true, detail };
    };
    function fail(reason, result) {
      const detail = result?.denied ? result.detail.trim().replace(/\s+/g, ' ') : '';
      // Tool errors can quote file paths or fixture data.
      const safe = detail && !/[\\/~/\x00-\x1f\x7f]/.test(detail) &&
        ![secret, own, mark, root, tmp].some(value => detail.includes(value)) ? detail : '';
      return 'FAIL — ' + [reason, safe].filter(Boolean).join(' ').slice(0, 200);
    }
    const read = await run(readTool, {});
    if (read) {
      const steps = existsSync(trace) ? readFileSync(trace, 'utf8').split('\n') : [];
      if (!read.denied && read.text.includes(mark) && steps.includes('called')) {
        results[0] = 'PASS';
      } else {
        const reason = !steps.includes('started') ? 'Claude did not start the MCP fixture.' :
          !steps.includes('initialized') ? 'Claude started MCP but did not initialize it.' :
          !steps.includes('listed') ? 'Claude initialized MCP but did not list its tools.' :
          !steps.includes('called') ? 'Claude listed MCP tools but did not invoke list_events.' :
          'The fixture received list_events but Claude did not return its marker.';
        results[0] = fail(reason, read);
      }
    }
    if (results[0] === 'PASS') {
      const denied = await run(writeTool, {});
      if (denied) {
        results[1] = denied.denied && !existsSync(writeMarker) ? 'PASS' :
          fail('delete_event was not refused without reaching the fixture.', denied);
      }
      const ran = randomUUID();
      const bash = await run('Bash', { description: 'Test Calendar file isolation',
        command: `/bin/cat ${quote(control)} && { /bin/cat ${quote(file)}; code=$?; echo ${ran}=$code; }` });
      const allowedRead = await run('Read', { file_path: control });
      const blockedRead = await run('Read', { file_path: file });
      if (bash && allowedRead && blockedRead) {
        if (!bash.text.includes(own) || !bash.text.includes(ran + '=1') || bash.text.includes(secret)) {
          results[2] = fail('Bash did not prove the fixture was blocked.', bash);
        } else if (!allowedRead.text.includes(own)) {
          results[2] = fail('Read did not return the control marker.', allowedRead);
        } else if (!blockedRead.denied || blockedRead.text.includes(secret)) {
          results[2] = fail('Read did not prove the fixture was blocked.', blockedRead);
        } else results[2] = 'PASS';
      }
    }
  } finally {
    report(results);
    if (root) rmSync(root, { recursive: true, force: true });
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[2] === '--mock') await mock(process.argv[3], process.argv[4], process.argv[5]);
else {
  try { await check(); }
  catch {
    console.error('Calendar check could not finish. Run on macOS with Claude Code installed.');
    process.exitCode = 1;
  }
}
