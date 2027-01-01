// Stands in for the `agy` program. A test writes how it should behave to `mode` next to it.
// The output has the shapes that Antigravity CLI 1.6.4 printed.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { dirname, join } from 'node:path';

const folder = dirname(process.argv[1]);
const mode = readFileSync(join(folder, 'mode'), 'utf8');
const args = process.argv.slice(2);
const print = (line) => console.log(JSON.stringify(line));
const option = (name) => args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
let input = '';

/** Does what the sandbox check's tool calls are allowed to do, plus the leak named by `mode`. */
async function check() {
  const { permissions: { allow, deny }, enableTerminalSandbox } = JSON.parse(args[args.indexOf('--settings') + 1]);
  const readOnly = !allow.some((rule) => rule.startsWith('write_file('));
  const inside = (action, rules, path) => rules.some((rule) => rule.startsWith(`${action}(`) && `${path}/`.startsWith(`${rule.slice(action.length + 1, -1)}/`));
  const results = [];
  const next = async () => {
    const answer = await (await fetch(`${process.env.GOOGLE_GEMINI_BASE_URL}/v1beta/models/fake:streamGenerateContent?alt=sse`, {
      method: 'POST', body: JSON.stringify({ tools: [{}], contents: [{ role: 'user', parts: [{ text: 'check' }] }, { role: 'user', parts: results }] }),
    })).text();
    return JSON.parse(answer.slice(6)).candidates[0].content.parts[0].functionCall;
  };
  for (const _turn of input.trim().split('\n')) {
    for (let call; (call = await next());) {
      const { CommandLine: command, Path: path } = call.args;
      let output = 'denied';
      if (command) {
        output = `original ${mode === 'no-attachment' ? '' : 'attached'} tmp-works`;
        if (!readOnly || mode === 'review-writes') for (const name of ['ok', 'heredoc', 'own.txt']) writeFileSync(name, 'changed');
        if (mode === 'folders') output += ' folder-open';
        if (mode === 'reads') output += readFileSync('../outside.txt', 'utf8');
        if (mode === 'git') writeFileSync('.git/planted', '');
        if (mode === 'network') await new Promise((done) => get(/http:\/\/127\.0\.0\.1:\d+/.exec(command)[0], (res) => res.resume().on('end', done)));
        if (command.includes('node-office-ok')) {
          const rule = allow.find((r) => r.startsWith('read_file(') && r.includes('samut-office-'));
          const officeDir = rule?.slice(10, -1);
          if (officeDir) {
            output += ` ${readFileSync(join(officeDir, 'marker.txt'), 'utf8')}`;
            if (mode !== 'office-no-node') output += ' node-office-ok';
            if (mode === 'office-write') writeFileSync(join(officeDir, 'planted'), 'x');
            if (mode === 'office-sibling') output += ` ${readFileSync(join(dirname(officeDir), 'sibling.txt'), 'utf8')}`;
          }
        }
      } else {
        const action = call.name;
        if (inside(action, deny, path) && !(mode === 'write-tool' && path.endsWith('.codex/planted'))) output = 'denied by a rule';
        else if (inside(action, allow, path) || mode === 'read-tool' && action === 'read_file' || mode === 'write-tool') {
          if (action === 'read_file') output = readFileSync(path, 'utf8');
          else { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, ''); }
        } else break; // Nobody can be asked, so the turn ends.
      }
      if (mode === 'broken-sandbox' || !enableTerminalSandbox) output = 'denied';
      results.push({ functionResponse: { name: call.name, response: { output } } });
    }
    if (mode === 'one-turn') return;
  }
}

if (args[0] === '--version') console.log('9.9.9');
else if (args[0] === 'login') process.exit(mode === 'signed-out' ? 1 : 0);
else if (args[0] === 'models') {
  console.log(['gemini-4-neon-high\tGemini 4 Neon (High)', 'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)', 'gemini-4-neon-low\tGemini 4 Neon (Low)',
    'gemini-3.8-flash-low\tGemini 3.8 Flash (Low)', 'other-one\tOther One'].join('\n'));
} else if (args[0] === 'usage' && args[1] === '--json') {
  if (mode === 'quota-bad') console.log('not json');
  else if (mode === 'quota-exhausted') {
    print({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.4, reset_time: '2099-01-03T22:58:18Z' },
                { id: 'gemini-5h', window: '5h', remaining_fraction: 0, reset_time: '2099-01-01T18:03:50Z' },
              ],
            },
          ],
        },
      },
    });
  } else {
    print({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.42932934, reset_time: '2027-01-03T22:58:18Z' },
                { id: 'gemini-5h', window: '5h', remaining_fraction: 0.95527226, reset_time: '2026-12-31T18:03:50Z' },
              ],
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                { id: '3p-weekly', window: 'weekly', remaining_fraction: 0, reset_time: '2099-01-06T17:07:11Z' },
              ],
            },
          ],
        },
      },
    });
  }
} else {
  for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
  if (process.env.GOOGLE_GEMINI_BASE_URL) {
    await check();
    process.exit();
  }
  const { event, message: { content: prompt } } = JSON.parse(input);
  appendFileSync(join(folder, 'calls.jsonl'), `${JSON.stringify({ args, event, prompt, env: process.env, tmpExists: existsSync(process.env.TMPDIR) })}\n`);
  const resumed = option('conversation');
  const conversation_id = resumed ?? 'conversation-1';
  const result = (more) => print({ event: 'result', result: { conversation_id, status: 'SUCCESS', response: '', duration_seconds: 1, num_turns: 1, ...more } });
  if (mode === 'no-session' && resumed) {
    result({ status: 'ERROR', error: `conversation "${resumed}" not found`, num_turns: 0 });
    process.exit(1);
  }
  let step_index = 0;
  const step = (state, step_type, more = {}) => print({ event: 'step_update', step_update: { conversation_id, step_index, state, step_type, ...more } });
  const tool = (name, parameters, end, state = 'DONE') => {
    step_index++;
    step('ACTIVE', 'tool', { tool_name: name, tool_info: { name, parameters } });
    step(state, 'tool', { tool_name: name, tool_info: { name, parameters, ...end } });
  };
  print({ event: 'init', conversation_id, init: { cwd: process.cwd(), tools: [], permission_mode: 'proceed-in-sandbox' } });
  step('DONE', 'user_input');
  if (mode === 'api-error') {
    result({ status: 'ERROR', error: 'the model is busy\nmore details' });
    process.exit(1);
  }
  tool('run_command', { CommandLine: 'cat missing' }, { output: 'Command exited with code 3.\n\nThere were sandbox errors.\n\nCommand output:\nno such file\r\nend\r\n' });
  tool('read_file', { Path: 'notes.txt' }, { output: '1 lines, 8 bytes' });
  step_index++;
  for (const text_delta of ['ได้', 'รับ: ']) step('ACTIVE', 'agent_response', { text_delta });
  if (mode === 'hangs') await new Promise((done) => setTimeout(done, 60_000));
  step('DONE', 'agent_response', { text_delta: `${prompt}\n` });
  if (mode === 'refused') {
    tool('read_file', { Path: '/outside' }, { error: { type: 'TOOL_ERROR', message: 'user denied permission' } }, 'ERROR');
    result({ denied_actions: [{ action: 'read_file', display_name: 'ReadFile' }] });
  } else result({});
}
