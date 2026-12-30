import type { Quota } from './agent.ts';
import type { AgentOutput } from './codex-output.ts';

/** True when an agent event signals Claude has switched to paid extra usage credits. */
export function isExtraUsageNotice(output: AgentOutput): boolean {
  return output.type === 'notice' && (output.payload as { code?: unknown } | null)?.code === 'extra_usage';
}

/**
 * Returns a plain-English reason when an agent's quota meets or exceeds `thresholdPercent`
 * (or is already exhausted), or null when starting work is allowed (including when quota is unknown).
 */
export function quotaLimitReason(quota: Quota | null, thresholdPercent: number, now = Date.now()): string | null {
  if (!quota) return null;
  if (quota.exhausted) return 'This agent has reached its quota limit';
  const hit = quota.windows
    .filter((w) => !w.resetsAt || w.resetsAt > now)
    .find((w) => w.usedPercent >= thresholdPercent);
  if (!hit) return null;
  return `This agent has used ${Math.round(hit.usedPercent)}% of its quota (limit for automatic start is ${thresholdPercent}%)`;
}
