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
  agents: { claude: fakeCodex, codex: fakeCodex, gemini: fakeCodex },
  forbidden: defaultForbidden(homedir()).filter((path) => path !== '/private'), // The temporary folder is inside it.
}));
