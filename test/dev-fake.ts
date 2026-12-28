import { mkdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { readPort, runCli } from '../src/cli.ts';
import { defaultForbidden } from '../src/workspace.ts';
import { fakeCodex } from './fake-agent.ts';

const { SAMUT_DATA_DIR: dataDir, SAMUT_WORKSPACES_DIR: workspacesDir } = process.env;
const root = dataDir ?? join(tmpdir(), 'samut-dev-fake');
mkdirSync(root, { recursive: true });
console.log(`โหมด AI จำลอง ข้อมูลอยู่ที่ ${root}`);
await runCli(() => ({
  home: homedir(),
  dataDir: dataDir ?? join(root, 'data'),
  workspacesDir: workspacesDir ?? join(root, 'workspaces'),
  port: readPort(),
  agents: { claude: { ...fakeCodex, models: async () => ([{"id":"claude-opus-5-6","family":"Opus","version":"5.6","about":"For complex work and everyday tasks","efforts":["low","medium","high","xhigh","max"],"standard":true},{"id":"claude-opus-5-5","family":"Opus","version":"5.5","about":"For complex work and everyday tasks","efforts":["low","medium","high","xhigh","max"],"standard":false},{"id":"claude-opus-5","family":"Opus","version":"5","about":"For complex work and everyday tasks","efforts":["low","medium","high","xhigh","max"],"standard":false},{"id":"claude-opus-4-8","family":"Opus","version":"4.8","about":"For complex work and everyday tasks","efforts":["low","medium","high","xhigh","max"],"standard":false},{"id":"claude-opus-4-7","family":"Opus","version":"4.7","about":"For complex work and everyday tasks","efforts":["low","medium","high","xhigh","max"],"standard":false},{"id":"claude-fable-5-2","family":"Fable","version":"5.2","about":"For your toughest challenges · Requires usage credits","efforts":["low","medium","high","xhigh","max"],"standard":false},{"id":"claude-fable-5-1","family":"Fable","version":"5.1","about":"For your toughest challenges · Requires usage credits","efforts":["low","medium","high","xhigh","max"],"standard":false},{"id":"claude-fable-5","family":"Fable","version":"5","about":"For your toughest challenges · Requires usage credits","efforts":["low","medium","high","xhigh","max"],"standard":false},{"id":"claude-sonnet-5-6","family":"Sonnet","version":"5.6","about":"Most efficient for simpler tasks","efforts":["low","medium","high","xhigh","max"],"standard":false},{"id":"claude-sonnet-5-5","family":"Sonnet","version":"5.5","about":"Most efficient for simpler tasks","efforts":["low","medium","high","xhigh","max"],"standard":false},{"id":"claude-sonnet-5","family":"Sonnet","version":"5","about":"Most efficient for simpler tasks","efforts":["low","medium","high","xhigh","max"],"standard":false},{"id":"claude-haiku-5-5","family":"Haiku","version":"5.5","about":"Fastest for quick answers","efforts":["low","medium","high","xhigh","max"],"standard":false},{"id":"claude-haiku-4-5","family":"Haiku","version":"4.5","about":"Fastest for quick answers","efforts":[],"standard":false}]) }, codex: fakeCodex },
  forbidden: defaultForbidden(homedir()).filter((path) => path !== '/private'), // The temporary folder is inside it.
}));
