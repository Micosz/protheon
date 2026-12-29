const parts = ['inputTokens', 'cachedInputTokens', 'outputTokens'];
const add = (a, b, sign = 1) => Object.fromEntries(parts.map((part) => [part, Math.max(0, a[part] + sign * b[part])]));
const none = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };

/** The tokens of each finished run that reported them, by run ID. */
export function usageOfRuns(runs, events) {
  const reported = new Map();
  for (const { type, runId, payload } of events) if (type === 'usage') reported.set(runId, add(reported.get(runId) ?? none, payload));
  const used = new Map();
  let before; // What the open Codex session had used before this run.
  let replaced = null; // When the run before this one was replaced.
  for (const { id, agent, kind, status, replacedAt } of runs) {
    // An edited message comes right after what it replaced, and starts new sessions.
    if (replaced && (!replacedAt || replacedAt > replaced)) before = undefined;
    replaced = replacedAt;
    if (status === 'queued' || status === 'running') continue;
    const total = reported.get(id);
    // Codex reports the total of its session, not of the run. A lower number means that a new session began.
    // shortcut: a new session that starts with more tokens than the old total is taken for the old one, until runs keep their session.
    const goesOn = agent === 'codex' && kind === 'chat' && before && total?.inputTokens > before.inputTokens;
    if (total) used.set(id, goesOn ? add(total, before, -1) : total);
    if (agent === 'codex' && kind === 'chat') before = status === 'succeeded' ? total : undefined; // Any other end closes the session.
  }
  return used;
}

/** The use of one chat: each agent that finished a run (`used` is null when it reported nothing), all together, and how many runs are missing. */
export function sumUsage(runs, used) {
  const finished = runs.filter(({ status }) => status !== 'queued' && status !== 'running');
  const sum = (some) => some.map(({ id }) => used.get(id)).filter(Boolean).reduce((all, one) => add(all ?? none, one), null);
  const names = [...new Set(finished.map(({ agent }) => agent))];
  return {
    agents: names.map((agent) => ({ agent, used: sum(finished.filter((run) => run.agent === agent)) })),
    total: sum(finished),
    missing: finished.filter(({ id }) => !used.has(id)).length,
  };
}
