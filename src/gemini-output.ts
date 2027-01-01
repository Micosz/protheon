import { MAX_OUTPUT, type AgentOutput } from './codex-output.ts';

const tools: Record<string, string> = { read_file: 'Read', write_file: 'Write', edit_file: 'Edit', search_web: 'WebSearch', read_url: 'WebFetch' };
const refused: Record<string, string> = { read_file: "read a file outside this chat's folder", write_file: "change a file outside this chat's folder" };

export function createGeminiParser() {
  const open = new Map<string, string>(); // Steps that have started, with the text they have written so far.

  /** Turns one parsed line of `agy --output-format stream-json` into Protheon events. Unknown lines give none. */
  return function parse(line: any): AgentOutput[] {
    if (line?.event === 'init') return [{ type: 'session', sessionId: String(line.conversation_id) }];
    if (line?.event === 'result') {
      const { status, error, denied_actions: denied } = line.result;
      if (status === 'ERROR' && /^conversation ".*" not found$/.test(error)) return []; // Saying nothing means a missing session.
      if (status !== 'SUCCESS') return [{ type: 'failed', message: String(error ?? '').split('\n')[0]! }];
      // It cannot ask here, so it gives up in the middle of its work and still calls that a success.
      if (denied?.length) {
        const [{ action, display_name: name }] = denied;
        return [{ type: 'failed', message: `Gemini stopped because it is not allowed to ${refused[action] ?? `use ${name ?? action} here`}` }];
      }
      return [{ type: 'completed' }];
    }
    if (line?.event !== 'step_update') return [];

    const step = line.step_update;
    const id = `${step.conversation_id}/${step.step_index}`;
    const first = !open.has(id);
    const ended = step.state !== 'ACTIVE';
    if (step.step_type === 'agent_response') {
      const text = (open.get(id) ?? '') + (step.text_delta ?? '');
      open.set(id, text);
      if (ended) open.delete(id);
      return [
        ...(step.text_delta ? [{ type: 'delta' as const, text: String(step.text_delta) }] : []),
        ...(ended && text.trim() ? [{ type: 'text' as const, payload: { text: text.trim() } }] : []),
      ];
    }
    if (step.step_type !== 'tool') return [];
    if (ended) open.delete(id); else open.set(id, '');
    const { parameters, output, error } = step.tool_info ?? {};
    if (step.tool_name !== 'run_command') {
      return first ? [{ type: 'tool', payload: { id, name: tools[step.tool_name] ?? String(step.tool_name), target: String(parameters?.url ?? parameters?.Url ?? parameters?.URL ?? parameters?.Path ?? parameters?.query ?? '').slice(0, 1000) } }] : [];
    }
    const payload = { id, command: String(parameters?.CommandLine) };
    if (!ended) return first ? [{ type: 'command', payload }] : [];
    const text = String(error?.message ?? output ?? '').replaceAll('\r\n', '\n');
    const [, code, printed] = /^Command exited with code (\d+)\.(?:[^]*?\nCommand output:\n([^]*))?/.exec(text) ?? [];
    return [{ type: 'command', payload: { ...payload, exitCode: error ? 1 : Number(code ?? 0), output: (code ? printed ?? '' : text).slice(0, MAX_OUTPUT) } }];
  };
}
