export type AgentOutput =
  | { type: 'session'; sessionId: string }
  | { type: 'text'; payload: { text: string } }
  | { type: 'command'; payload: { id: string; command: string; exitCode?: number; output?: string } }
  /** A part of the text that is being written. The whole text follows as `text`. */
  | { type: 'delta'; text: string }
  | { type: 'tool'; payload: { id: string; name: string; target: string } }
  | { type: 'notice'; payload: { code: string; message: string } }
  | { type: 'suggestion'; payload: { text: string } }
  | { type: 'usage'; payload: { inputTokens: number; cachedInputTokens: number; outputTokens: number } }
  | { type: 'denials'; denials: { toolName: string; filePath?: string }[] }
  | { type: 'completed' }
  | { type: 'failed'; message: string };

export const MAX_OUTPUT = 20_000;

/** Turns one parsed line of `codex exec --json` into Protheon events. Unknown lines give none. */
export function parseCodex(line: any): AgentOutput[] {
  const item = line?.item;
  switch (line?.type) {
    case 'thread.started':
      return [{ type: 'session', sessionId: String(line.thread_id) }];
    case 'item.started':
    case 'item.completed': {
      const done = line.type === 'item.completed';
      if (item?.type === 'command_execution') {
        const payload = { id: String(item.id), command: String(item.command) };
        return [{
          type: 'command',
          payload: done
            ? { ...payload, exitCode: Number(item.exit_code), output: String(item.aggregated_output ?? '').slice(0, MAX_OUTPUT) }
            : payload,
        }];
      }
      if (done && item?.type === 'agent_message') return [{ type: 'text', payload: { text: String(item.text) } }];
      if (done && item?.type === 'error') return [{ type: 'notice', payload: { code: 'agent_notice', message: String(item.message) } }];
      return [];
    }
    case 'turn.completed':
      return [
        {
          type: 'usage',
          payload: {
            inputTokens: Number(line.usage?.input_tokens ?? 0),
            cachedInputTokens: Number(line.usage?.cached_input_tokens ?? 0),
            outputTokens: Number(line.usage?.output_tokens ?? 0),
          },
        },
        { type: 'completed' },
      ];
    case 'turn.failed':
      return [{ type: 'failed', message: String(line.error?.message ?? '') }];
    default:
      return [];
  }
}
