import { mkdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { readPort, runCli } from '../src/cli.ts';
import { defaultForbidden } from '../src/workspace.ts';
import { fakeCodex } from './fake-agent.ts';

const root = join(tmpdir(), 'samut-dev-fake');
mkdirSync(root, { recursive: true });
console.log(`โหมด AI จำลอง ข้อมูลอยู่ที่ ${root}`);
await runCli(() => ({
  home: homedir(),
  dataDir: join(root, 'data'),
  workspacesDir: join(root, 'workspaces'),
  port: readPort(),
  agents: { claude: fakeCodex, codex: fakeCodex },
  forbidden: defaultForbidden(homedir()).filter((path) => path !== '/private'), // The temporary folder is inside it.
}));
