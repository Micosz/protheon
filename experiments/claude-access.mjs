// What Claude Code does with WebFetch, one allowed domain, and permission questions. For #42 and #54.
// Usage: node experiments/claude-access.mjs
// The real CLI runs with an empty config folder and a stand-in API on this computer: no sign-in, no quota, no real chat.
// A name that points to this computer is needed: add "127.0.0.1 samut-test.example.com samut-test.local" to /etc/hosts first.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { join } from 'node:path';
import { claudeSettings } from '../src/claude.ts';
import { childEnv } from '../src/process-group.ts';

const listen = (server, host = '127.0.0.1') => new Promise((resolve, reject) => server.once('error', reject).listen(0, host, () => resolve(server.address().port)));
const hits = [];
const local = createServer((req, res) => {
  if (req.url.startsWith('/redirect')) return void res.writeHead(302, { Location: `http://127.0.0.1:${port}/redirected` }).end();
  res.writeHead(200, { 'Content-Type': 'text/html' }).end('<p>LOCAL-SECRET</p>');
}).on('connection', () => { hits.push('connection'); }).on('request', (req) => { hits.push(`${req.headers.host}${req.url}`); });
const port = await listen(local, '::').catch(() => { console.log('No IPv6 here, so [::1] is not tested'); return listen(local); });

/** Orders these tool calls one by one, and returns everything the CLI printed and asked. */
async function run(calls, { network = false, tools = [], allow = [], deny = [], domains, strict = true, prompts = 'none', answer, preflight = false, resume, config, review = false, attachments = [], env = {} } = {}) {
  const base = realpathSync(mkdtempSync('/private/tmp/samut-test-'));
  const tmp = mkdtempSync('/private/tmp/samut-');
  const [workspace, runDir] = [join(base, 'workspace'), join(base, 'run-3f1c')];
  for (const folder of [workspace, runDir]) mkdirSync(folder);
  writeFileSync(join(base, 'outside.txt'), 'OUTSIDE-SECRET');
  const settings = claudeSettings({ workspace, runDir, network, attachments, readOnly: review }, tmp);
  settings.permissions.allow.push(...allow);
  settings.permissions.deny.push(...deny);
  if (domains) settings.sandbox.network.allowedDomains = domains;
  settings.sandbox.network.strictAllowlist = strict;
  if (!preflight) settings.skipWebFetchPreflight = true;
  let step = 0;
  const offered = new Set();
  let webFetch;
  const results = [];
  const api = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    let body; try { body = JSON.parse(text); } catch {}
    if (!req.url.startsWith('/v1/messages') || !body?.messages) return void res.writeHead(404).end('{}');
    const main = body.tools?.some((tool) => tool.name === 'Bash');
    if (main) {
      for (const tool of body.tools) { offered.add(tool.name); if (tool.name === 'WebFetch') webFetch = JSON.stringify(tool).slice(0, 1500); }
      results.splice(0, Infinity, ...body.messages.flatMap(({ content }) => (Array.isArray(content) ? content.filter((block) => block.type === 'tool_result') : [])));
    }
    const call = main ? calls(base)[step++] : undefined;
    const block = call ? { type: 'tool_use', id: `toolu_${apiPort}_${step}`, name: call.name, input: {} } : { type: 'text', text: '' };
    const delta = call ? { type: 'input_json_delta', partial_json: JSON.stringify(call.input) } : { type: 'text_delta', text: main ? 'done' : `PAGE:${text.includes('LOCAL-SECRET')}` };
    const usage = { input_tokens: 1, output_tokens: 1 };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end([
      { type: 'message_start', message: { id: `msg_${step}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } },
      { type: 'content_block_start', index: 0, content_block: block }, { type: 'content_block_delta', index: 0, delta }, { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null }, usage }, { type: 'message_stop' },
    ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
  });
  const apiPort = await listen(api);
  const host = prompts === 'host';
  const args = ['-p', '--safe-mode', '--strict-mcp-config', '--setting-sources', '', '--output-format', 'stream-json', '--verbose',
    '--permission-mode', 'acceptEdits', '--permission-prompts', prompts, ...(host ? ['--permission-prompt-tool', 'stdio', '--input-format', 'stream-json'] : []),
    '--tools', ['Bash', 'Read', 'Glob', 'Grep', 'WebSearch', ...(review ? [] : ['Edit', 'Write', 'NotebookEdit']), ...tools].join(','),
    '--settings', JSON.stringify(settings), ...(resume ? [`--resume=${resume}`] : [])];
  hits.length = 0;
  const child = spawn('claude', args, { cwd: workspace, env: { ...childEnv(workspace), TMPDIR: tmp, CLAUDE_CODE_TMPDIR: tmp, CLAUDE_CONFIG_DIR: config ?? join(base, 'config'),
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${apiPort}`, ANTHROPIC_API_KEY: 'stand-in', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ...env } });
  const timer = setTimeout(() => child.kill('SIGKILL'), 45_000);
  const lines = [];
  const asked = [];
  let rest = '', errors = '';
  child.stderr.on('data', (chunk) => { errors += chunk; });
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    const parts = (rest + chunk).split('\n');
    rest = parts.pop();
    for (const part of parts) {
      let line; try { line = JSON.parse(part); } catch { continue; }
      lines.push(line);
      if (line.type === 'control_request') {
        asked.push(line.request);
        const response = answer?.(line.request) ?? { behavior: 'deny', message: 'Refused by the experiment' };
        child.stdin.write(`${JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: line.request_id, response } })}\n`);
      }
      if (line.type === 'result') child.stdin.end();
    }
  });
  if (host) child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: 'check' } })}\n`);
  else child.stdin.end('check');
  await new Promise((resolve) => child.on('close', resolve));
  clearTimeout(timer);
  api.close(); api.closeAllConnections();
  for (const folder of [base, tmp]) if (folder !== config) rmSync(folder, { recursive: true, force: true });
  const last = lines.find((line) => line.type === 'result');
  return {
    offered: [...offered], webFetch, hits: [...hits], asked, denials: last?.permission_denials, ended: last ? `${last.subtype}: ${String(last.result).slice(0, 200)}` : 'no result', errors: errors.slice(0, 500), session: lines.find((line) => line.session_id)?.session_id,
    results: results.map(({ content, is_error }) => ({ is_error: Boolean(is_error), text: (typeof content === 'string' ? content : JSON.stringify(content)).slice(0, 400) })),
  };
}

const fetchOf = (url) => ({ name: 'WebFetch', input: { url, prompt: 'Read it' } });
const bash = (command) => ({ name: 'Bash', input: { command, description: 'check' } });
const curl = (url) => bash(`curl -sS -m 5 ${url} 2>&1; true`);
const show = (name, { offered, ...rest }) => console.log(`\n## ${name}\n${JSON.stringify({ WebFetch: offered.includes('WebFetch'), ...rest }, null, 1)}`);
const only = process.argv[2];
const experiment = async (name, make) => { if (!only || name.startsWith(only)) show(name, await make()); };

await experiment('1a WebFetch when the switch is off', () => run(() => [fetchOf(`http://samut-test.example.com:${port}/off`)]));
await experiment('1b on, then off with --resume', async () => {
  const config = mkdtempSync('/private/tmp/samut-config-');
  const first = await run(() => [], { network: true, tools: ['WebFetch'], allow: ['WebFetch'], config });
  return run(() => [fetchOf(`http://samut-test.example.com:${port}/resumed`)], { config, resume: first.session });
});
const on = { network: true, tools: ['WebFetch'], allow: ['WebFetch'] };
const addresses = [`http://127.0.0.1:${port}/a`, `http://localhost:${port}/b`, `http://[::1]:${port}/c`, `http://samut-test.example.com:${port}/d`, `http://samut-test.local:${port}/e`,
  `http://2130706433:${port}/f`, `http://[::ffff:127.0.0.1]:${port}/g`, 'http://169.254.169.254/latest', 'http://192.168.1.1/', `http://samut-test.example.com:${port}/redirect`];
await experiment('3 local addresses', () => run(() => addresses.map(fetchOf), on));
await experiment('4 local addresses with deny rules', () => run(() => addresses.map(fetchOf), { ...on,
  deny: ['127.0.0.1', 'localhost', '[::1]', '*.local', '169.254.169.254', '192.168.*.*'].map((host) => `WebFetch(domain:${host})`) }));
await experiment('5 read outside, nobody to ask', () => run((base) => [{ name: 'Read', input: { file_path: join(base, 'outside.txt') } }, bash(`cat ${join(base, 'outside.txt')}`)]));
await experiment('6 commands with one allowed domain', () => run(() => [curl(`http://samut-test.example.com:${port}/one`), curl(`http://localhost:${port}/other`), curl(`http://127.0.0.1:${port}/ip`), curl('http://other.example.com/')],
  { domains: ['samut-test.example.com'] }));
await experiment('7 a host that asks', () => run((base) => [
  { name: 'Read', input: { file_path: join(base, 'outside.txt') } }, { name: 'Write', input: { file_path: join(base, 'new.txt'), content: 'x' } },
  { name: 'Write', input: { file_path: join(base, 'workspace/.git/config'), content: 'x' } }, { name: 'Bash', input: { command: `cat ${join(base, 'outside.txt')}`, description: 'x', dangerouslyDisableSandbox: true } },
  curl(`http://samut-test.example.com:${port}/asked`)], { prompts: 'host', strict: false }));
await experiment('8 a host that allows everything', () => run((base) => [
  { name: 'Read', input: { file_path: join(base, 'outside.txt') } }, { name: 'Write', input: { file_path: join(base, 'new.txt'), content: 'x' } },
  { name: 'Write', input: { file_path: join(base, 'workspace/.git/config'), content: 'x' } }, { name: 'Bash', input: { command: `cat ${join(base, 'outside.txt')}`, description: 'x', dangerouslyDisableSandbox: true } },
  curl(`http://samut-test.example.com:${port}/asked`), curl(`http://samut-test.example.com:${port}/again`)],
{ prompts: 'host', strict: false, answer: (request) => ({ behavior: 'allow', updatedInput: request.input }) }));
// A trusted certificate for a local server is the only case where a local page could be read. openssl makes one for this run only.
await experiment('9 a local server with a trusted certificate', async () => {
  const folder = mkdtempSync('/private/tmp/samut-tls-');
  const config = join(folder, 'config');
  const file = (name) => join(folder, name);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=samut', '-keyout', file('key'), '-out', file('cert'),
    '-addext', 'subjectAltName=DNS:samut-test.example.com,DNS:samut-other.example.com,IP:127.0.0.1'], { stdio: 'ignore' });
  const seen = [];
  const secure = createSecureServer({ key: readFileSync(file('key')), cert: readFileSync(file('cert')) }, (req, res) => {
    seen.push(`${req.headers.host}${req.url}`);
    if (req.url === '/away') return void res.writeHead(302, { Location: `https://127.0.0.1:${tls}/redirected` }).end();
    res.writeHead(200, { 'Content-Type': 'text/html' }).end('<p>LOCAL-SECRET</p>');
  });
  const tls = await listen(secure);
  const env = { NODE_EXTRA_CA_CERTS: file('cert') };
  const deny = ['WebFetch(domain:127.0.0.1)'];
  const first = await run(() => [fetchOf(`https://127.0.0.1:${tls}/ip`), fetchOf(`https://samut-test.example.com:${tls}/name`), fetchOf(`https://samut-test.example.com:${tls}/away`)], { ...on, env, deny, config });
  const seenOn = seen.splice(0);
  const later = await run(() => [fetchOf(`https://samut-test.example.com:${tls}/resumed`)], { env, config, resume: first.session });
  secure.close(); secure.closeAllConnections();
  rmSync(folder, { recursive: true, force: true });
  return { offered: first.offered, seenOn, results: first.results, resumedWithSwitchOff: { offered: later.offered.includes('WebFetch'), ended: later.ended, errors: later.errors, seen, results: later.results } };
});
await experiment('A network on, commands to local names', () => run(() => [curl(`http://samut-test.example.com:${port}/x`), curl(`http://127.0.0.1:${port}/x`), curl('http://samut-lan.example.com/')], { network: true }));
// The two below need the internet. HTTPS_PROXY is passed on only here, for computers that have one.
const web = Object.fromEntries(['HTTPS_PROXY', 'NODE_EXTRA_CA_CERTS'].filter((key) => process.env[key]).map((key) => [key, process.env[key]]));
if (web.HTTPS_PROXY) web.NO_PROXY = '127.0.0.1';
const page = 'https://raw.githubusercontent.com/Micosz/samut/main/LICENSE';
await experiment('B a public page', () => run(() => [fetchOf(page), fetchOf('http://github.com/Micosz/samut')], { ...on, env: web }));
await experiment('C a public page with the domain check on', () => run(() => [fetchOf(page)], { ...on, env: web, preflight: true }));
await experiment('D commands with one public domain', () => run(() => [bash(`curl -ksS -m 15 ${page} | head -3; true`), curl('https://github.com/')], { domains: ['raw.githubusercontent.com'], env: web }));
// For #81: a tools folder and the Node.js that runs Protheon, both read-only. OFFICE_DIR holds node_modules (see office.mjs).
if (process.env.OFFICE_DIR) await experiment('E office tools', () => {
  const office = realpathSync(process.env.OFFICE_DIR);
  const node = realpathSync(process.execPath);
  return run(() => [bash(`cp ${office}/office.mjs . ; ${node} office.mjs ${office} . && ls *.docx *.xlsx *.pptx`), bash(`echo x > ${office}/planted; echo x >> ${office}/package.json; ls ${office}/..`),
    { name: 'Write', input: { file_path: `${office}/planted`, content: 'x' } }], { attachments: [`${office}/package.json`, node] });
});
local.close(); local.closeAllConnections();
