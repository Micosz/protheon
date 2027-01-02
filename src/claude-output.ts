import { readFileSync, writeFileSync } from 'node:fs';
import type { Quota } from './agent.ts';
import { MAX_OUTPUT, type AgentOutput } from './codex-output.ts';

const minutes: Record<string, number> = { five_hour: 300, seven_day: 10_080 };

/** `file` keeps the last known quota windows, for when Claude Code can't be asked. */
export function createClaudeParser(file: string) {
  const commands = new Map<string, string>(); // Results name only the ID of their command.
  let limits: any;
  try {
    limits = { unifiedWindows: JSON.parse(readFileSync(file, 'utf8')) }; // Not the status: an old "rejected" must not fail a new run.
  } catch {}

  function save() {
    try {
      writeFileSync(file, JSON.stringify(limits.unifiedWindows), { mode: 0o600 });
    } catch (error) {
      console.error("Could not save Claude's usage", error);
    }
  }

  /** Takes `rate_limits` of a `get_usage` answer. It has percentages and dates where an event has fractions and seconds. */
  function readUsage(usage: any) {
    const windows = Object.keys(minutes).filter((name) => typeof usage?.[name]?.utilization === 'number').map((name) => {
      const { utilization, resets_at } = usage[name];
      // To the minute, because the time moves a little between reads and a closed warning goes by it.
      return [name, { utilization: utilization / 100, resetsAt: resets_at ? Math.round(Date.parse(resets_at) / 60_000) * 60 : null }];
    });
    if (!windows.length) return;
    limits = { ...limits, unifiedWindows: Object.fromEntries(windows) };
    save();
  }

  /** Turns one parsed line of `claude -p --output-format stream-json` into Protheon events. Unknown lines give none. */
  function parse(line: any): AgentOutput[] {
    switch (line?.type) {
      case 'system':
        return line.subtype === 'init' ? [{ type: 'session', sessionId: String(line.session_id) }] : [];
      case 'stream_event':
        return line.event?.delta?.type === 'text_delta' && !line.parent_tool_use_id ? [{ type: 'delta', text: String(line.event.delta.text) }] : [];
      case 'assistant':
        if (line.message.model === '<synthetic>') return []; // The CLI's own error text. The result line has it too.
        return line.message.content.flatMap((block: any): AgentOutput[] => {
          if (block.type === 'text' && block.text) return [{ type: 'text', payload: { text: block.text } }];
          if (block.type !== 'tool_use') return [];
          if (block.name !== 'Bash') {
            const { file_path, notebook_path, path, pattern, query, url } = block.input ?? {};
            return [{ type: 'tool', payload: { id: String(block.id), name: String(block.name), target: String(url ?? file_path ?? notebook_path ?? query ?? pattern ?? path ?? '').slice(0, 1000) } }];
          }
          commands.set(block.id, String(block.input.command));
          return [{ type: 'command', payload: { id: block.id, command: String(block.input.command) } }];
        });
      case 'user':
        if (!Array.isArray(line.message.content)) return [];
        return line.message.content.flatMap((block: any): AgentOutput[] => {
          const command = commands.get(block.tool_use_id);
          if (block.type !== 'tool_result' || command === undefined) return [];
          commands.delete(block.tool_use_id);
          const text = typeof block.content === 'string' ? block.content : (block.content ?? []).map((part: any) => part.text ?? '').join('\n');
          const [, code, output] = /^Exit code (\d+)\n?([^]*)$/.exec(text) ?? [];
          return [{
            type: 'command',
            payload: { id: block.tool_use_id, command, exitCode: block.is_error ? Number(code ?? 1) : 0, output: (block.is_error ? output ?? text : text).slice(0, MAX_OUTPUT) },
          }];
        });
      case 'rate_limit_event':
        limits = line.rate_limit_info;
        if (limits.unifiedWindows) save();
        return limits.isUsingOverage
          ? [{ type: 'notice', payload: { code: 'extra_usage', message: "Your plan's limit is used up. Claude is now using usage credits, which cost extra" } }]
          : [];
      case 'prompt_suggestion': {
        const text = typeof line.suggestion === 'string' ? line.suggestion.trim().slice(0, 500) : '';
        return text ? [{ type: 'suggestion', payload: { text } }] : [];
      }
      case 'result': {
        if (line.startup_failure_reason === 'resume_target_not_found') return []; // Saying nothing means a missing session.
        if (line.is_error || line.subtype !== 'success') return [{ type: 'failed', message: String(line.result || line.errors?.join('\n') || '') }];
        const { input_tokens = 0, cache_creation_input_tokens = 0, cache_read_input_tokens = 0, output_tokens = 0 } = line.usage ?? {};
        const denials = Array.isArray(line.permission_denials)
          ? line.permission_denials
            .filter((d: any) => typeof d?.tool_name === 'string')
            .map((d: any) => ({ toolName: String(d.tool_name), filePath: typeof d.tool_input?.file_path === 'string' ? d.tool_input.file_path : undefined }))
          : [];
        return [
          ...(denials.length ? [{ type: 'denials' as const, denials }] : []),
          { type: 'usage', payload: { inputTokens: input_tokens + cache_creation_input_tokens + cache_read_input_tokens, cachedInputTokens: cache_read_input_tokens, outputTokens: output_tokens } },
          { type: 'completed' },
        ];
      }
      default:
        return [];
    }
  }

  /** As last read. A window that has reset since then is left out. One that has not begun has no reset time. */
  function quota(): Quota | null {
    const windows = Object.entries<any>(limits?.unifiedWindows ?? {})
      .map(([name, { utilization, resetsAt }]) => ({ minutes: minutes[name]!, usedPercent: Math.round(utilization * 100), resetsAt: resetsAt ? resetsAt * 1000 : null }))
      .filter((window) => window.minutes && (!window.resetsAt || window.resetsAt > Date.now()));
    const exhausted = limits?.status === 'rejected' && !limits.isUsingOverage && !(limits.resetsAt * 1000 <= Date.now());
    return windows.length || exhausted ? { exhausted, windows } : null;
  }

  return { parse, readUsage, quota };
}
