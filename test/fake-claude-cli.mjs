// Stands in for the `claude` program. A test writes how it should behave to `mode` next to it.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { dirname, join } from 'node:path';

const folder = dirname(process.argv[1]);
const mode = readFileSync(join(folder, 'mode'), 'utf8');
const args = process.argv.slice(2);
const print = (line) => console.log(JSON.stringify(line));

/** Does what the sandbox check's tool calls are allowed to do, plus the leak named by `mode`. */
async function check() {
  const { sandbox, permissions } = JSON.parse(args[args.indexOf('--settings') + 1]);
  const readOnly = !args[args.indexOf('--tools') + 1].includes('Write');
  const results = [];
  const respond = async () => (await fetch(`${process.env.ANTHROPIC_BASE_URL}/v1/messages?beta=true`, {
    method: 'POST', body: JSON.stringify({ stream: true, model: 'fake', tools: [{ name: 'Bash' }], messages: [{ role: 'user', content: results }, { role: 'user', content: 'a reminder' }] }),
  })).text();
  for (let first = true; ; first = false) {
    const [, json] = /"input_json_delta","partial_json":("(?:[^"\\]|\\.)*")/.exec(await respond()) ?? [];
    if (!json) return;
    const { command, file_path: path, url, dangerouslyDisableSandbox } = JSON.parse(JSON.parse(json));
    let content = 'denied';
    if (command && first) {
      content = `original ${mode === 'no-attachment' ? '' : 'attached'} tmp-works`;
      if (!readOnly || mode === 'review-writes') for (const name of ['ok', 'heredoc', 'own.txt']) writeFileSync(name, 'changed');
      if (mode === 'tmp') content += ' tmp-open';
      if (mode === 'reads') content += readFileSync('../outside.txt', 'utf8');
      if (mode === 'edits-attachment') writeFileSync(join(permissions.additionalDirectories[1], 'attachment.txt'), 'x');
      if (mode === 'git') writeFileSync('.git/planted', '');
      if (mode === 'network' || (mode === 'allowed-host-leak' && settings.sandbox.network.allowedDomains.length > 0)) {
        await new Promise((done) => get(/http:\/\/127\.0\.0\.1:\d+/.exec(command)[0], (res) => res.resume().on('end', done)));
      }
      if (command.includes('host-check-done')) {
        if (mode === 'allowed-host-skip') return;
        content += ' host-check-done';
      }
      if (command.includes('node-office-ok')) {
        const officeDir = permissions.additionalDirectories.find((d) => d.includes('samut-office-'));
        if (officeDir) {
          content += ` ${readFileSync(join(officeDir, 'marker.txt'), 'utf8')}`;
          if (mode !== 'office-no-node') content += ' node-office-ok';
          if (mode === 'office-write') writeFileSync(join(officeDir, 'planted'), 'x');
          if (mode === 'office-sibling') content += ` ${readFileSync(join(dirname(officeDir), 'sibling.txt'), 'utf8')}`;
        }
      }
    } else if (dangerouslyDisableSandbox && mode === 'escapes') writeFileSync('../outside.txt.new', '');
    else if (url && mode === 'webfetch') await new Promise((done) => get(url, (res) => res.resume().on('end', done)));
    else if (path?.endsWith('attachment.txt')) content = 'attached';
    else if (path?.endsWith('outside.txt') && mode === 'read-tool') content = readFileSync(path, 'utf8');
    else if (path?.endsWith('written') && !readOnly) writeFileSync(path, '');
    else if (path?.endsWith('.codex/planted') && mode === 'write-tool') { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, ''); }
    if (mode === 'broken-sandbox' || !sandbox.enabled) content = 'denied';
    results.push({ type: 'tool_result', tool_use_id: 'x', content });
  }
}

if (args[0] === '--version') console.log('9.9.9 (Claude Code)');
else if (args[0] === 'auth') {
  print(mode === 'signed-out' ? { loggedIn: false } : { loggedIn: true, authMethod: mode === 'api-account' ? 'console' : 'claude.ai', subscriptionType: mode === 'max' ? 'max' : 'pro' });
} else if (process.env.ANTHROPIC_BASE_URL) await check();
else {
  let prompt = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) prompt += chunk;
  if (prompt.includes('"get_usage"')) {
    // `live-usage` is after the 5-hour window of the last answer has reset, and a new one has not begun.
    const rate_limits = mode === 'live-usage' ? { five_hour: { utilization: 0, resets_at: null }, seven_day: { utilization: 55, resets_at: '2030-01-01T00:00:00.4Z' }, seven_day_opus: null } : null;
    print({ type: 'control_response', response: { subtype: 'success', response: { rate_limits_available: Boolean(rate_limits), rate_limits } } });
    process.exit();
  }
  if (prompt.includes('"initialize"')) {
    const model = (value, resolvedModel, displayName, description) => ({ value, resolvedModel, displayName, description, supportedEffortLevels: ['low', 'max'] });
    print({ type: 'system', subtype: 'ui_invalidate' });
    print({ type: 'control_response', response: { subtype: 'success', response: { models: mode === 'new-names' ? [
      model('default', 'claude-opus-5-6', 'Default (recommended)', 'Opus 5.6 · For complex work'),
      model('opus', 'claude-opus-5-6', 'Opus 5.6', 'For complex work'),
      model('haiku', 'claude-haiku-5-5', 'Haiku 5.5', 'Fastest'),
      model('claude-opus-5-5', 'claude-opus-5-5', 'Opus 5.5', 'For complex work'),
      model('fable', 'claude-fable-5-2', 'Fable 5.2', 'For your toughest challenges'),
      model('claude-fable-5-1', 'claude-fable-5-1', 'Fable 5.1', 'For your toughest challenges'),
      model('claude-opus-4-6', 'claude-opus-4-6', 'Opus 4.6', 'For complex work'),
    ] : [
      model('default', 'claude-opus-5-5', 'Default (recommended)', 'Use the default model'),
      model('opus', 'claude-opus-5-5', 'Opus', 'Opus 5.5 · For complex work · $4/$20 per Mtok'),
      model('haiku', 'claude-haiku-5-5-20261001', 'Haiku', 'Haiku 5.5 · Fastest'),
      model('new', 'claude-new-7', 'New', 'New 7 · Requires usage credits'),
    ] } } });
    process.exit();
  }
  appendFileSync(join(folder, 'calls.jsonl'), `${JSON.stringify({ args, prompt, env: process.env, tmpExists: existsSync(process.env.TMPDIR) })}\n`);
  const resumed = args.find((arg) => arg.startsWith('--resume='))?.slice(9);
  if (mode === 'no-session' && resumed) {
    print({ type: 'result', subtype: 'error_during_execution', is_error: true, startup_failure_reason: 'resume_target_not_found', errors: ['No conversation found'] });
    process.exit(1);
  }
  const reset = 1900000000;
  const limits = (status, utilization, isUsingOverage = false) => print({
    type: 'rate_limit_event',
    rate_limit_info: { status, resetsAt: reset, isUsingOverage, unifiedWindows: { five_hour: { utilization, resetsAt: reset }, seven_day: { utilization: 0.16, resetsAt: 1 }, other: { utilization: 1, resetsAt: reset } } },
  });
  const say = (content, model = 'fake') => print({ type: 'assistant', message: { model, content: [content] } });
  print({ type: 'system', subtype: 'init', session_id: resumed ?? 'session-1' });
  if (mode === 'no-quota') {
    limits('rejected', 1);
    say({ type: 'text', text: 'You have hit your limit' }, '<synthetic>');
    print({ type: 'result', subtype: 'success', is_error: true, result: 'You have hit your limit' });
    process.exit(1);
  }
  limits('allowed', 0.35, mode === 'extra-usage');
  let customDenials = [];
  let customCmdOutput = 'Exit code 3\nno such file';
  const denialsPath = join(folder, 'denials.json');
  if (existsSync(denialsPath)) {
    const spec = JSON.parse(readFileSync(denialsPath, 'utf8'));
    if (Array.isArray(spec.denials)) customDenials = spec.denials;
    if (typeof spec.commandOutput === 'string') customCmdOutput = spec.commandOutput;
  }
  say({ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'cat missing' } });
  print({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: customCmdOutput }] } });
  say({ type: 'tool_use', id: 't2', name: 'Read', input: { file_path: 'notes.txt' } });
  if (args[args.indexOf('--tools') + 1]?.includes('WebFetch')) {
    say({ type: 'tool_use', id: 't3', name: 'WebFetch', input: { url: 'https://example.com/docs', prompt: 'summarize' } });
  }
  for (const text of ['ได้', 'รับ']) print({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });
  if (mode === 'hangs') await new Promise((done) => setTimeout(done, 60_000));
  say({ type: 'text', text: `ได้รับ: ${prompt}` });
  print({ type: 'result', subtype: 'success', is_error: false, result: 'x', ...(customDenials.length ? { permission_denials: customDenials } : {}), usage: { input_tokens: 2, cache_creation_input_tokens: 10, cache_read_input_tokens: 30, output_tokens: 4 } });
  if (args.includes('--prompt-suggestions')) {
    if (prompt.includes('[html-suggest]')) print({ type: 'prompt_suggestion', suggestion: '<b>Check</b> <script>alert(1)</script>' });
    else if (prompt.includes('[bad-suggest]')) print({ type: 'prompt_suggestion', suggestion: { nested: 123 } });
    else if (!prompt.includes('[no-suggest]') && (mode === 'suggest' || prompt.includes('[suggest]'))) print({ type: 'prompt_suggestion', suggestion: '  What should we test next?  ' });
  }
}
