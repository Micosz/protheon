import { homedir } from 'node:os';
import { join } from 'node:path';
import { readPort, runCli } from './cli.ts';

await runCli(() => ({
  home: homedir(),
  dataDir: process.env.SAMUT_DATA_DIR ?? join(homedir(), 'Library/Application Support/Samut'),
  workspacesDir: process.env.SAMUT_WORKSPACES_DIR ?? join(homedir(), 'Samut'),
  port: readPort(),
  agents: {}, // Real agents arrive with their sandbox: Codex in #11, Claude in #4.
}));
