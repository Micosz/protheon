import type { AgentOutput } from './codex-output.ts';
import type { OfficeTools } from './office.ts';

export const agentNames = ['claude', 'codex', 'gemini'] as const;
export type AgentName = typeof agentNames[number];
export type AgentProblem = {
  code: 'agent_missing' | 'agent_signed_out' | 'sandbox_failed';
  message: string;
  command?: string;
};
export type AgentStatus = { version: string | null; problem?: AgentProblem; officeOk?: boolean };
/** Window lengths differ by plan, so they are shown as the CLI reports them. */
export type Quota = { exhausted: boolean; windows: { minutes: number; usedPercent: number; resetsAt: number | null }[] };
/** `family` and `version` are for people, `id` is for the CLI. `standard` is the one it uses when none is chosen. A `locked` one is not in the plan. */
export type AgentModel = { id: string; family: string; version: string; about: string; efforts: string[]; standard: boolean; locked?: boolean };
/** What one run may touch. */
export type RunAccess = { workspace: string; runDir: string; network: boolean; attachments: string[]; readOnly: boolean; office?: OfficeTools | null; allowedHosts?: string[] };
export type Agent = {
  /** Installed, sandboxed and signed in? Runs before every run, so a CLI update cannot weaken the sandbox unnoticed. */
  check(): Promise<AgentStatus>;
  /** Null when it cannot be read. */
  quota(): Promise<Quota | null>;
  /** The models this account can choose, newest first in each family. Null when they cannot be read. */
  models(): Promise<AgentModel[] | null>;
  command(run: RunAccess & { sessionId: string | null; model: string | null; effort: string | null }): { file: string; args: string[]; env?: Record<string, string>; cleanUp?: () => void; /** What goes to stdin. The prompt itself when absent. */ input?: (prompt: string) => string };
  parse(line: unknown): AgentOutput[];
};
export type Agents = Partial<Record<AgentName, Agent>>;
