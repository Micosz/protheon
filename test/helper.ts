import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { startServer, type ServerOptions } from '../src/server.ts';
import { fakeCodex } from './fake-agent.ts';

export function tempFolder(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'samut-test-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'home'));
  return root;
}

export const testOptions = (root: string): ServerOptions => ({
  home: join(root, 'home'),
  dataDir: join(root, 'data'),
  workspacesDir: join(root, 'workspaces'),
  port: 0,
  agents: { claude: fakeCodex, codex: fakeCodex },
  forbidden: [],
  stopDelayMs: 50,
});

export async function client(port: number, loginUrl: string) {
  const origin = `http://127.0.0.1:${port}`;
  const login = await fetch(loginUrl, { redirect: 'manual' });
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  const request = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${origin}/api/${path}`, {
      method, headers: { cookie, origin, ...headers }, body: body === undefined ? undefined : Buffer.isBuffer(body) ? new Uint8Array(body) : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as any };
  };
  const createChat = async (body: object = {}) => {
    const { status, body: result } = await request('POST', 'chats', body);
    assert.equal(status, 201, JSON.stringify(result));
    return result.chat as { id: string; workspace: string };
  };
  const send = (chatId: string, text: string, more = {}) => request('POST', `chats/${chatId}/messages`, { agent: 'codex', text, ...more });
  const until = async (chatId: string, done: (data: any) => boolean) => {
    for (let i = 0; i < 400; i++) {
      const { body } = await request('GET', `chats/${chatId}`);
      if (done(body)) return body;
      await sleep(25);
    }
    throw new Error('Timed out waiting for the chat');
  };
  const finished = (chatId: string) => until(chatId, (data) => data.runs.length > 0 && !['queued', 'running'].includes(data.runs.at(-1).status));
  return { origin, cookie, request, createChat, send, until, finished };
}

export async function start(t: TestContext, change: Partial<ServerOptions> = {}) {
  const root = tempFolder(t);
  const options = { ...testOptions(root), ...change };
  const server = await startServer(options);
  t.after(() => server.stop());
  return { root, options, server, ...await client(server.port, server.loginUrl()) };
}
