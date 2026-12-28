import type { AgentOutput } from './codex-output.ts';

export type AgentName = 'claude' | 'codex';
export type AgentProblem = {
  code: 'agent_missing' | 'agent_signed_out' | 'sandbox_failed';
  message: string;
  command?: string;
};
export type AgentStatus = { version: string | null; problem?: AgentProblem };
/** Window lengths differ by plan, so they are shown as the CLI reports them. */
export type Quota = { exhausted: boolean; windows: { minutes: number; usedPercent: number; resetsAt: number | null }[] };
/** What one run may touch. */
export type RunAccess = { workspace: string; runDir: string; network: boolean; attachments: string[]; readOnly: boolean };
export type Agent = {
  /** Installed, sandboxed and signed in? Runs before every run, so a CLI update cannot weaken the sandbox unnoticed. */
  check(): Promise<AgentStatus>;
  /** Null when it cannot be read. */
  quota(): Promise<Quota | null>;
  command(run: RunAccess & { sessionId: string | null; model: string | null; effort: string | null }): { file: string; args: string[]; env?: Record<string, string>; cleanUp?: () => void };
  parse(line: unknown): AgentOutput[];
};
export type Agents = Partial<Record<AgentName, Agent>>;
