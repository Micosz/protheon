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

/**
 * The "@path" being typed at the caret, or null: where it starts and ends, its folder and the start of a name in it.
 * `entered` is a folder chosen from the list, whose name may have spaces.
 */
export function fileWord(text, caret, entered = '') {
  const before = text.slice(0, caret);
  let start = entered ? before.lastIndexOf(`@${entered}`) : -1;
  if (start < 0 || /\s/.test(before.slice(start + 1 + entered.length))) {
    // Thai has no spaces between words, so only an English letter or a digit in front means an e-mail address. A later @ can belong to a name, as in icon@2x.png.
    const match = /(?:^|[^A-Za-z0-9])(@(?:[^\s@]|(?<=[A-Za-z0-9/@])@)*)$/.exec(before);
    if (!match) return null;
    start = caret - match[1].length;
  }
  const typed = before.slice(start + 1);
  const cut = typed.lastIndexOf('/');
  // What follows the caret counts only while it looks like a path, because a Thai sentence may go on right there.
  const end = caret + /^[\w./-]*/.exec(text.slice(caret))[0].length;
  return { start, end, folder: typed.slice(0, Math.max(0, cut)), name: typed.slice(cut + 1) };
}

/** Names with the typed part in them. The ones that start with it come first, and otherwise the order stays. */
export function matching(items, typed) {
  const at = ({ name }) => name.toLowerCase().indexOf(typed.toLowerCase());
  return items.filter((item) => at(item) >= 0).sort((a, b) => Number(at(a) > 0) - Number(at(b) > 0));
}

export const quoted = (path) => (path.includes('`') ? `\`\`${path}\`\`` : `\`${path}\``);
