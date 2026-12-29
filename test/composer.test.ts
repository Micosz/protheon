import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-ignore: a plain browser module
import { quotaWarning } from '../public/composer.js';

const now = 1_000_000;
const window = (usedPercent: number, resetsAt: number | null = now + 1, minutes = 300) => ({ minutes, usedPercent, resetsAt });
const quota = (...windows: ReturnType<typeof window>[]) => ({ exhausted: false, windows });
const agents = ['claude', 'codex', 'gemini'].map((name) => ({ name, available: true }));
const warn = (quotas: object, more = {}) => quotaWarning({ quotas, agents, agent: 'claude', closed: undefined, now, ...more });

test('the warning starts at 80% and changes when the limit is reached', () => {
  assert.equal(warn({}), null);
  assert.equal(warn({ claude: null }), null);
  assert.equal(warn({ claude: quota() }), null);
  assert.equal(warn({ claude: quota(window(79)) }), null);
  assert.equal(warn({ claude: quota(window(79.9)) }), null); // Shown as 80%, but not there yet.
  assert.deepEqual([...[80, 99.9, 100].map((percent) => warn({ claude: quota(window(percent)) })?.full)], [false, false, true]);
  assert.equal(warn({ claude: { exhausted: true, windows: [window(96)] } })?.full, true);
  const unnamed = warn({ claude: { exhausted: true, windows: [window(20)] } }); // Something else ran out, so no window is blamed.
  assert.deepEqual([unnamed?.full, unnamed?.window], [true, undefined]);
});

test('the warning names the fullest window that has not reset', () => {
  const minutes = (...windows: ReturnType<typeof window>[]) => warn({ claude: quota(...windows) })?.window.minutes;
  assert.equal(minutes(window(85), window(90, now + 1, 10_080)), 10_080);
  assert.equal(minutes(window(85, now + 5), window(85, now + 9, 10_080)), 10_080);
  assert.equal(minutes(window(85, now), window(82, null, 10_080)), 10_080);
  assert.equal(minutes(window(100, now)), undefined);
  assert.equal(warn({ claude: { exhausted: true, windows: [window(100, now), window(30)] } }), null); // Exhausted by a window that has reset.
});

test('the button offers only an agent that can take the message', () => {
  const instead = (codex: object | null, gemini: object | null, more = {}) => warn({ claude: quota(window(90)), codex, gemini }, more)?.instead;
  assert.deepEqual(instead(quota(window(50)), quota(window(20), window(40))), { name: 'gemini', known: true });
  assert.deepEqual(instead(quota(window(79)), null), { name: 'codex', known: true });
  assert.deepEqual(instead(quota(window(80)), null), { name: 'gemini', known: false });
  assert.deepEqual(instead({ exhausted: true, windows: [] }, null), { name: 'gemini', known: false });
  assert.equal(instead(quota(window(80)), { exhausted: true, windows: [window(10)] }), undefined);
  assert.equal(instead(quota(window(10)), null, { agents: agents.map((item) => ({ ...item, available: item.name === 'claude' })) }), undefined);
});

test('a closed warning stays away until the window resets or the limit is reached', () => {
  const again = (percent: number, closed: object) => Boolean(warn({ claude: quota(window(percent, now + 50)) }, { closed }));
  assert.equal(again(95, { until: now + 1, full: false }), false);
  assert.equal(again(95, { until: null, full: false }), false);
  assert.equal(again(95, { until: now, full: false }), true);
  assert.equal(again(100, { until: now + 1, full: false }), true);
  assert.equal(again(100, { until: now + 1, full: true }), false);
});
