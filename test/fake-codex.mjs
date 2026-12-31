// Speaks the `codex exec --json` format. See experiments/codex-exec.jsonl.
// Words in the prompt choose what it does.
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const say = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const text = (message) => say({ type: 'item.completed', item: { id: randomUUID(), type: 'agent_message', text: message } });

if (process.argv[2] === 'heartbeat') {
  process.on('SIGINT', () => {}).on('SIGTERM', () => {});
  setInterval(() => appendFileSync('heartbeat.txt', '.'), 20);
} else {
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  const request = prompt.split('\nCurrent user message:\n').at(-1);
  const at = process.argv.indexOf('resume');
  say({ type: 'thread.started', thread_id: at > 0 ? process.argv.at(-2) : randomUUID() });
  say({ type: 'turn.started' });

  if (request.includes('[inspect]')) text(JSON.stringify({ args: process.argv.slice(2), env: process.env, cwd: process.cwd(), prompt }));
  else if (request.includes('[propose-bad]')) {
    text('Here are the tasks:\n\n```protheon-tasks\n{not valid json\n```');
  } else if (request.includes('[propose-4]')) {
    text('Four tasks:\n\n```protheon-tasks\n' + JSON.stringify([
      { title: 'Task 1', prompt: 'Do task 1 [propose-on-report]' },
      { title: 'Task 2', prompt: 'Do task 2' },
      { title: 'Task 3', prompt: 'Do task 3' },
      { title: 'Task 4', prompt: 'Do task 4' },
    ]) + '\n```');
  } else if (request.includes('[Sub-task report]') && request.includes('[propose-on-report]')) {
    text('Summary with follow-up proposal:\n\n```protheon-tasks\n' + JSON.stringify([
      { title: 'Loop task', prompt: 'Must never auto-start' },
    ]) + '\n```');
  } else if (request.includes('[propose-extra]')) {
    text('Two tasks:\n\n```protheon-tasks\n' + JSON.stringify([
      { title: 'Paid task 1', prompt: '[extra-usage] first', agent: 'claude' },
      { title: 'Paid task 2', prompt: '[slow] second', agent: 'claude' },
    ]) + '\n```');
  } else if (request.includes('[propose-slow]')) {
    text('Slow tasks:\n\n```protheon-tasks\n' + JSON.stringify([
      { title: 'Slow task 1', prompt: '[slow] work 1' },
      { title: 'Slow task 2', prompt: '[slow] work 2' },
    ]) + '\n```');
  } else if (request.includes('[propose-parallel-3]')) {
    text('Three independent tasks:\n\n```protheon-tasks\n' + JSON.stringify([
      { title: 'Parallel 1', prompt: '[slow] [run] echo p1 > p1.txt', independent: true },
      { title: 'Parallel 2', prompt: '[slow] [run] echo p2 > p2.txt', independent: true },
      { title: 'Parallel 3', prompt: '[run] echo p3 > p3.txt', independent: true },
    ]) + '\n```');
  } else if (request.includes('[propose-dep]')) {
    text('Independent then dependent:\n\n```protheon-tasks\n' + JSON.stringify([
      { title: 'Base task', prompt: '[run] echo base > base.txt', independent: true },
      { title: 'Dependent task', prompt: '[run] echo dep > dep.txt', independent: 'yes' },
    ]) + '\n```');
  } else if (request.includes('[propose-parallel-extra]')) {
    text('Two parallel paid tasks:\n\n```protheon-tasks\n' + JSON.stringify([
      { title: 'Paid copy 1', prompt: '[extra-usage] first copy', agent: 'claude', independent: true },
      { title: 'Paid copy 2', prompt: '[slow] second copy', agent: 'claude', independent: true },
    ]) + '\n```');
  } else if (request.includes('[extra-usage]')) {
    say({ type: 'item.completed', item: { id: 'extra_1', type: 'extra_usage', message: 'using extra usage' } });
    await sleep(300);
    text('finished despite extra usage');
  } else if (request.includes('[propose-memory]')) {
    text('Noted that convention.\n\n```protheon-memory\n["Use English in the UI","Keep buttons plain"]\n```');
  } else if (request.includes('[propose]')) {
    text('I broke this into two tasks.\n\n```protheon-tasks\n' + JSON.stringify([
      { title: 'Fix export button', prompt: 'Update the export button in app.js' },
      { title: 'Rewrite README', prompt: 'Write a clearer README.md', agent: 'codex' },
    ]) + '\n```');
  } else if (request.includes('[ask]')) {
    text('Which color do you want for the button?');
  } else if (/\[forward-extra:([^\]]+)\]/.test(request)) {
    const taskChatId = /\[forward-extra:([^\]]+)\]/.exec(request)[1];
    text('Forwarding paid follow-up.\n\n```protheon-tasks\n' + JSON.stringify([
      { taskChatId, prompt: '[extra-usage] follow-up instructions', agent: 'claude' },
    ]) + '\n```');
  } else if (/\[forward:([^\]]+)\]/.test(request)) {
    const taskChatId = /\[forward:([^\]]+)\]/.exec(request)[1];
    text('Forwarding that to the existing task.\n\n```protheon-tasks\n' + JSON.stringify([
      { taskChatId, prompt: 'follow-up instructions', agent: 'codex' },
    ]) + '\n```');
  } else if (request.includes('[edit]')) {
    appendFileSync('notes.txt', 'แก้โดย AI จำลอง\n');
    text('แก้ notes.txt แล้ว');
  } else if (request.includes('[run]')) {
    execFileSync('/bin/sh', ['-c', request.split('[run]')[1]]);
    text('done');
  } else if (request.includes('[fail]')) {
    say({ type: 'error', message: 'fake failure' });
    say({ type: 'turn.failed', error: { message: 'fake failure' } });
    process.exit(1);
  } else if (request.includes('[silent]')) process.exit(0);
  else if (request.includes('[stubborn]')) {
    process.on('SIGINT', () => {}).on('SIGTERM', () => {});
    spawn(process.execPath, [process.argv[1], 'heartbeat'], { stdio: 'inherit' });
    text('partial answer');
    await sleep(60_000);
  } else {
    const command = { id: 'item_1', type: 'command_execution', command: "/bin/zsh -lc 'ls'" };
    text(`รับข้อความแล้ว: ${prompt}`);
    say({ type: 'item.started', item: { ...command, aggregated_output: '', exit_code: null, status: 'in_progress' } });
    if (request.includes('[slow]')) await sleep(5000);
    process.stdout.write('this line is not JSON\n');
    say({ type: 'something.new' });
    say({ type: 'item.completed', item: { ...command, aggregated_output: 'notes.txt\n', exit_code: 0, status: 'completed' } });
    say({ type: 'item.completed', item: { id: 'item_2', type: 'error', message: 'ข้อความแจ้งเตือนจำลอง' } });
    text('เสร็จแล้ว\n\n```js\nconsole.log("สวัสดี");\n```');
  }
  say({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 5, output_tokens: 3 } });
}
