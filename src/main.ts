import { homedir } from 'node:os';
import { join } from 'node:path';
import { createClaude } from './claude.ts';
import { readPort, runCli } from './cli.ts';
import { createCodex } from './codex.ts';
import { createGemini } from './gemini.ts';

const dataDir = process.env.SAMUT_DATA_DIR ?? join(homedir(), 'Library/Application Support/Samut');

await runCli(() => ({
  home: homedir(),
  dataDir,
  workspacesDir: process.env.SAMUT_WORKSPACES_DIR ?? join(homedir(), 'Samut'),
  port: readPort(),
  agents: { claude: createClaude(dataDir), codex: createCodex(dataDir), gemini: createGemini(dataDir) },
}));
