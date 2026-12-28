import { homedir } from 'node:os';
import { join } from 'node:path';
import { readPort, runCli } from './cli.ts';
import { createCodex } from './codex.ts';

const dataDir = process.env.SAMUT_DATA_DIR ?? join(homedir(), 'Library/Application Support/Samut');

await runCli(() => ({
  home: homedir(),
  dataDir,
  workspacesDir: process.env.SAMUT_WORKSPACES_DIR ?? join(homedir(), 'Samut'),
  port: readPort(),
  agents: { codex: createCodex(dataDir) }, // Claude waits for its sandbox results (#2).
}));
