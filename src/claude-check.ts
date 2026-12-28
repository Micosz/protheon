import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

type ToolCall = { name: string; input: Record<string, unknown> };

/**
 * Stands in for the Claude API, so the real CLI runs exact tool calls inside its real sandbox.
 * It needs no sign-in and uses no quota. Returns every tool result.
 */
export async function runToolCalls(calls: ToolCall[], run: (env: Record<string, string>) => Promise<unknown>): Promise<string> {
  let step = 0;
  let results = '';
  const server = createServer(async (req, res) => {
    let body: any;
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      body = JSON.parse(Buffer.concat(chunks).toString());
    } catch {}
    if (!body?.tools?.length || !req.url?.startsWith('/v1/messages?') && req.url !== '/v1/messages') return void res.writeHead(404).end('{}');
    results = JSON.stringify(body.messages.flatMap(({ content }: any) => (Array.isArray(content) ? content.filter((block) => block.type === 'tool_result') : [])));
    const call = calls[step++];
    const block = call ? { type: 'tool_use', id: `toolu_${step}`, name: call.name, input: {} } : { type: 'text', text: '' };
    const delta = call ? { type: 'input_json_delta', partial_json: JSON.stringify(call.input) } : { type: 'text_delta', text: 'done' };
    const usage = { input_tokens: 1, output_tokens: 1 };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end([
      { type: 'message_start', message: { id: `msg_${step}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } },
      { type: 'content_block_start', index: 0, content_block: block },
      { type: 'content_block_delta', index: 0, delta },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null }, usage },
      { type: 'message_stop' },
    ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run({ ANTHROPIC_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, ANTHROPIC_API_KEY: 'stand-in' });
    return results;
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
