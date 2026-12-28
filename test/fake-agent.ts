import { fileURLToPath } from 'node:url';
import { parseCodex } from '../src/codex-output.ts';
import type { Agent } from '../src/agent.ts';

const script = fileURLToPath(new URL('./fake-codex.mjs', import.meta.url));

export const fakeCodex: Agent = {
  check: async () => ({ version: 'fake' }),
  quota: async () => null,
  models: async () => null,
  command: ({ sessionId }) => ({
    file: process.execPath,
    args: [script, 'exec', ...(sessionId ? ['resume', '--json', sessionId] : ['--json']), '-'],
  }),
  parse: parseCodex,
};
