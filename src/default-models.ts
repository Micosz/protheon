import { agentNames, type AgentModel, type AgentName } from './agent.ts';
import type { Db } from './db.ts';
import { AppError } from './errors.ts';

export const defaultModelScopes = ['chat', 'coordinator', 'schedule'] as const;
export type DefaultModelScope = typeof defaultModelScopes[number];
export type DefaultModels = Record<DefaultModelScope, Record<AgentName, string | null>>;

const keyOf = (scope: DefaultModelScope, agent: AgentName) => `defaultModel.${scope}.${agent}`;
const MODEL_RE = /^[A-Za-z0-9._\[\]-]{1,64}$/;

export function readDefaultModels(db: Db): DefaultModels {
  const rows = db.all<{ key: string; value: string }>("SELECT key, value FROM settings WHERE key LIKE 'defaultModel.%'");
  const map = new Map(rows.map((row) => [row.key, row.value]));
  const out = {} as DefaultModels;
  for (const scope of defaultModelScopes) {
    const perAgent = {} as Record<AgentName, string | null>;
    for (const agent of agentNames) {
      const value = map.get(keyOf(scope, agent));
      perAgent[agent] = value && MODEL_RE.test(value) ? value : null;
    }
    out[scope] = perAgent;
  }
  return out;
}

/** Validates and saves partial updates to `defaultModel.<scope>.<agent>` rows in `settings`. */
export function saveDefaultModels(db: Db, raw: unknown): void {
  const bad = () => new AppError(400, 'invalid_input', 'That default model setting is not valid');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad();
  const entries: [string, string | null][] = [];
  for (const [scope, agentsObj] of Object.entries(raw as Record<string, unknown>)) {
    if (!defaultModelScopes.includes(scope as DefaultModelScope)) throw bad();
    if (!agentsObj || typeof agentsObj !== 'object' || Array.isArray(agentsObj)) throw bad();
    for (const [agent, model] of Object.entries(agentsObj as Record<string, unknown>)) {
      if (!agentNames.includes(agent as AgentName)) throw bad();
      if (model === null || model === '') {
        entries.push([keyOf(scope as DefaultModelScope, agent as AgentName), null]);
      } else if (typeof model === 'string' && MODEL_RE.test(model)) {
        entries.push([keyOf(scope as DefaultModelScope, agent as AgentName), model]);
      } else {
        throw bad();
      }
    }
  }
  if (!entries.length) throw bad();
  db.transaction(() => {
    for (const [key, value] of entries) {
      if (value === null) db.run('DELETE FROM settings WHERE key = ?', key);
      else db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT DO UPDATE SET value = excluded.value', key, value);
    }
  });
}

/** Resolves the effective default model for `(scope, agent)`, falling back to `null` if missing or locked in a non-empty CLI model list. */
export function pickDefaultModel(
  defaults: DefaultModels,
  scope: DefaultModelScope,
  agent: AgentName,
  offered?: AgentModel[] | null,
): string | null {
  const saved = defaults[scope][agent];
  if (!saved) return null;
  if (offered && offered.length > 0) {
    return offered.some((model) => model.id === saved && !model.locked) ? saved : null;
  }
  return saved;
}
