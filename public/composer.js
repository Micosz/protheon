/** What the page works out for the message box, apart from the page itself so that it can be tested. */

const NEAR = 80; // Percent of a limit.

/** A window that has reset since the quota was read says nothing any more. */
function usage(quota, now) {
  const windows = (quota?.windows ?? []).filter(({ resetsAt }) => !resetsAt || resetsAt > now);
  const [most] = windows.sort((a, b) => b.usedPercent - a.usedPercent || (b.resetsAt ?? 0) - (a.resetsAt ?? 0));
  const over = quota?.windows.some(({ usedPercent }) => usedPercent >= 100);
  return { most, full: most?.usedPercent >= 100 || Boolean(quota?.exhausted && !over) };
}

/**
 * The warning for the chosen agent, or null. `window` is missing when the agent does not say which limit it reached.
 * `closed` is what the user closed before: `{ until, full }` of that warning.
 */
export function quotaWarning({ quotas, agents, agent, closed, now }) {
  const { most, full } = usage(quotas[agent], now);
  const window = most?.usedPercent >= NEAR ? most : undefined;
  if (!window && !full) return null;
  if (closed && !(closed.until && closed.until <= now) && (closed.full || !full)) return null;
  const others = agents.filter(({ name, available }) => available && name !== agent)
    .map(({ name }) => ({ name, ...usage(quotas[name], now) }))
    .filter((other) => !other.full && !(other.most?.usedPercent >= NEAR))
    .sort((a, b) => (a.most?.usedPercent ?? NEAR) - (b.most?.usedPercent ?? NEAR));
  return { full, window, instead: others[0] && { name: others[0].name, known: Boolean(others[0].most) } };
}
