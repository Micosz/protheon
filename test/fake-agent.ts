import { fileURLToPath } from 'node:url';
import { parseCodex } from '../src/codex-output.ts';
import type { Agent } from '../src/agent.ts';

const script = fileURLToPath(new URL('./fake-codex.mjs', import.meta.url));

export const fakeCodex: Agent = {
  check: async () => ({ version: 'fake' }),
  quota: async () => null,
  models: async () => ([{"id":"claude-opus-5-6","family":"Opus","version":"5.6","about":"For complex work and everyday tasks","efforts":["low","medium","high","xhigh","max"],"standard":true},{"id":"claude-opus-5-5","family":"Opus","version":"5.5","about":"For complex work and everyday tasks","efforts":["low","medium","high","xhigh","max"],"standard":false},{"id":"claude-opus-5","family":"Opus","version":"5","about":"For complex work and everyday tasks","efforts":["low","medium","high","xhigh","max"],"standard":false},{"id":"claude-opus-4-8","family":"Opus","version":"4.8","about":"For complex work and everyday tasks","efforts":["low","medium","high","xhigh","max"],"standard":false},{"id":"claude-opus-4-7","family":"Opus","version":"4.7","about":"For complex work and everyday tasks","efforts":["low","medium","high","xhigh","max"],"standard":false},{"id":"claude-fable-5-2","family":"Fable","version":"5.2","about":"For your toughest challenges · Requires usage credits","efforts":["low","medium","high","xhigh","max"],"standard":false},{"id":"claude-fable-5-1","family":"Fable","version":"5.1","about":"For your toughest challenges · Requires usage credits","efforts":["low","medium","high","xhigh","max"],"standard":false},{"id":"claude-fable-5","family":"Fable","version":"5","about":"For your toughest challenges · Requires usage credits","efforts":["low","medium","high","xhigh","max"],"standard":false},{"id":"claude-sonnet-5-6","family":"Sonnet","version":"5.6","about":"Most efficient for simpler tasks","efforts":["low","medium","high","xhigh","max"],"standard":false},{"id":"claude-sonnet-5-5","family":"Sonnet","version":"5.5","about":"Most efficient for simpler tasks","efforts":["low","medium","high","xhigh","max"],"standard":false},{"id":"claude-sonnet-5","family":"Sonnet","version":"5","about":"Most efficient for simpler tasks","efforts":["low","medium","high","xhigh","max"],"standard":false},{"id":"claude-haiku-5-5","family":"Haiku","version":"5.5","about":"Fastest for quick answers","efforts":["low","medium","high","xhigh","max"],"standard":false},{"id":"claude-haiku-4-5","family":"Haiku","version":"4.5","about":"Fastest for quick answers","efforts":[],"standard":false}]),
  command: ({ sessionId }) => ({
    file: process.execPath,
    args: [script, 'exec', ...(sessionId ? ['resume', '--json', sessionId] : ['--json']), '-'],
  }),
  parse: parseCodex,
};
