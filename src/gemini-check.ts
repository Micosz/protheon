import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

type ToolCall = { name: string; args: Record<string, unknown> };

/**
 * Stands in for the Gemini API, so the real CLI runs exact tool calls inside its real sandbox.
 * It needs no sign-in and uses no quota. Returns every tool result, and whether every call was asked for.
 */
export async function runToolCalls(calls: ToolCall[], run: (env: Record<string, string>) => Promise<unknown>): Promise<{ results: string; complete: boolean }> {
  let step = 0;
  let results = '';
  const server = createServer(async (req, res) => {
    let body: any;
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      body = JSON.parse(Buffer.concat(chunks).toString());
    } catch {}
    if (!body?.tools?.length || !req.url?.includes(':streamGenerateContent')) return void res.writeHead(404).end('{}');
    results = JSON.stringify(body.contents.flatMap(({ parts }: any) => (parts ?? []).filter((part: any) => part.functionResponse)));
    const call = calls[step++];
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(`data: ${JSON.stringify({
      candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts: [call ? { functionCall: call } : { text: 'done' }] } }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
    })}\n\n`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run({ GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, GEMINI_API_KEY: 'stand-in' });
    return { results, complete: step >= calls.length };
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
