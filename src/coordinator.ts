import { agentNames, type AgentName } from './agent.ts';

export type ProposedTask = { title: string; prompt: string; agent: AgentName };

const MAX_PROPOSALS = 20;
const FENCE = /```protheon-tasks[^\S\n]*\n([\s\S]*?)\n[^\S\n]*```/; // Instructions can hold fences of their own, but never at the start of a line.

export function coordinatorPrompt(defaultAgent: AgentName): string {
  return `\n\nYou are the coordinator for this project. You have read-only access to the project folder and cannot edit files directly.
If the user asks a simple question, answer directly without proposing tasks.
If the user asks for changes or multi-part work, explain briefly and end your reply with a fenced block labeled \`\`\`protheon-tasks containing a JSON array of tasks:
[{"title": "Short task title", "prompt": "Complete instructions for the worker", "agent": "${defaultAgent}"}]
Use "${defaultAgent}" as the default agent unless the user named another agent (claude, codex or gemini).`;
}

/**
 * Extracts validated task proposals from a coordinator reply.
 * Returns the original text unchanged with zero tasks whenever the block is absent or malformed.
 */
export function parseCoordinatorTasks(text: string, defaultAgent: AgentName): { text: string; tasks: ProposedTask[] } {
  const match = FENCE.exec(text);
  if (!match) return { text, tasks: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[1]!);
  } catch {
    return { text, tasks: [] };
  }
  if (!Array.isArray(parsed) || !parsed.length || parsed.length > MAX_PROPOSALS) return { text, tasks: [] };
  const tasks: ProposedTask[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') return { text, tasks: [] };
    const record = item as Record<string, unknown>;
    if (typeof record.title !== 'string' || typeof record.prompt !== 'string') return { text, tasks: [] };
    const title = record.title.replace(/[\r\n]+/g, ' ').trim();
    const prompt = record.prompt.trim();
    if (!title || title.length > 200 || !prompt || prompt.length > 200_000) return { text, tasks: [] };
    let agent: AgentName = defaultAgent;
    if (record.agent !== undefined && record.agent !== null && record.agent !== '') {
      if (typeof record.agent !== 'string' || !agentNames.includes(record.agent as AgentName)) return { text, tasks: [] };
      agent = record.agent as AgentName;
    }
    tasks.push({ title, prompt, agent });
  }
  const prose = `${text.slice(0, match.index).trimEnd()}${text.slice(match.index + match[0].length)}`.trim();
  return { text: prose || 'Proposed tasks below.', tasks };
}
