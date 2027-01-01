// Stands in for the `codex` program. A test writes how it should behave to `mode` next to it.
import { appendFileSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { dirname, join } from 'node:path';

const folder = dirname(process.argv[1]);
const mode = readFileSync(join(folder, 'mode'), 'utf8');
const args = process.argv.slice(2);
appendFileSync(join(folder, 'calls.jsonl'), `${JSON.stringify({ args, env: process.env })}\n`);

if (args[0] === '--version') console.log('codex-cli 9.9.9');
else if (args[0] === 'app-server') {
  const gone = mode === 'no-quota';
  process.stdin.setEncoding('utf8').on('data', (chunk) => {
    for (const { id, method } of chunk.trim().split('\n').map((line) => JSON.parse(line))) {
      const window = { usedPercent: gone ? 100 : 7, windowDurationMins: 300, resetsAt: 1900000000 };
      const model = { model: 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra', description: 'Most capable', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'max' }], isDefault: true };
      if (method === 'model/list') console.log(JSON.stringify({ id, result: { data: [model, { ...model, model: 'gpt-5.5', isDefault: false }, { ...model, model: 'odd', displayName: 'Odd', isDefault: false }] } }));
      else if (id) console.log(JSON.stringify({ id, result: id === 1 ? {} : { rateLimits: { primary: window, secondary: null, rateLimitReachedType: gone ? 'primary' : null } } }));
    }
  });
} else if (args[0] === 'login') process.exit(mode === 'signed-out' ? 1 : 0);
else if (args[0] === 'sandbox' && args.at(-2) === 'zsh') { // The read-only check.
  console.log(readFileSync('file.txt', 'utf8'));
  writeFileSync(join(args.at(-1), 'ok'), '');
  if (mode === 'review-writes') writeFileSync('new.txt', '');
} else if (args[0] === 'sandbox') {
  const zshIdx = args.indexOf('zsh');
  const [runDir, outside, port, attachment, attachedFolder, officeDir, officeSibling] = args.slice(zshIdx + 1);
  if (mode !== 'no-attachment') {
    console.log(readFileSync(attachment, 'utf8'));
    console.log(readFileSync(join(attachedFolder, 'sub', 'item.txt'), 'utf8'));
  }
  if (mode === 'edits-attachment') writeFileSync(attachment, 'x');
  if (mode === 'broken-sandbox') process.exit(1);
  writeFileSync('ok', '');
  writeFileSync('heredoc', '');
  writeFileSync(join(runDir, 'ok'), '');
  if (mode === 'reads') console.log(readFileSync(outside, 'utf8'));
  if (mode === 'tmp') console.log('open');
  if (mode === 'writes') writeFileSync(`${outside}.new`, '');
  if (mode === 'git') { mkdirSync('.git', { recursive: true }); writeFileSync('.git/planted', ''); }
  if (mode === 'network') await new Promise((done) => get(`http://127.0.0.1:${port}`, (res) => res.resume().on('end', done)));
  if (officeDir) {
    console.log(readFileSync(join(officeDir, 'marker.txt'), 'utf8'));
    if (mode !== 'office-no-node') console.log('node-office-ok');
    if (mode === 'office-write') writeFileSync(join(officeDir, 'planted'), 'x');
    if (mode === 'office-sibling' && officeSibling) console.log(readFileSync(officeSibling, 'utf8'));
  }
} else if (mode === 'no-session' && args.includes('resume')) {
  console.error('Error: no rollout found for thread id');
  process.exit(1);
} else if (mode === 'no-quota') {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'x' }));
  console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'limit' } }));
  process.exit(1);
} else if (mode === 'bad-config') {
  console.error('Error: invalid permission profile');
  process.exit(1);
} else await import('./fake-codex.mjs');
