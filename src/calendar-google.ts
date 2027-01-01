import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CalendarSetupRequired, Reconnect, type ReadPage } from './calendar-reader.ts';

const scope = 'https://www.googleapis.com/auth/calendar.events.readonly';
export type Client = { id: string; secret: string };
export type Grant = { access: string; refresh: string; expires: number };
export type CalendarStore = {
  load(): Promise<Grant | undefined>;
  save(grant: Grant): Promise<void>;
  clear(): Promise<void>;
};

async function json(response: Response, limit: number) {
  if (!response.body) throw new Error();
  const chunks: Uint8Array[] = [];
  for await (const chunk of response.body) {
    limit -= chunk.length;
    if (limit < 0) throw new Error();
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

async function authorize(clientId: string, open: (url: URL) => Promise<void>) {
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const server = createServer();
  const code = Promise.withResolvers<string>();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const host = '127.0.0.1:' + (server.address() as AddressInfo).port;
  const redirect = 'http://' + host + '/callback';
  let used = false;
  server.on('request', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (used || req.method !== 'GET' || req.headers.host !== host || !req.url?.startsWith('/callback?')) {
      return void res.writeHead(400).end();
    }
    used = true;
    const params = new URLSearchParams(req.url.slice('/callback?'.length));
    const value = params.get('code');
    if (params.getAll('state').length !== 1 || params.get('state') !== state ||
        params.has('error') || params.getAll('code').length !== 1 || !value) {
      res.writeHead(400).end('Sign-in failed.');
      code.reject(new Reconnect());
      return;
    }
    res.end('Return to the terminal.');
    code.resolve(value);
  });
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({
    client_id: clientId, redirect_uri: redirect, response_type: 'code', scope, state,
    access_type: 'offline', prompt: 'consent', code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  }).toString();
  const timer = setTimeout(() => code.reject(new Reconnect()), 120000);
  try {
    open(url).catch(() => code.reject(new Reconnect()));
    return { code: await code.promise, redirect_uri: redirect, code_verifier: verifier, grant_type: 'authorization_code' };
  } finally {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
  }
}

export function calendarGoogle(client: Client, store: CalendarStore, request: typeof fetch) {
  function send(url: string, options: RequestInit) {
    return request(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(10000) });
  }

  async function exchange(fields: Record<string, string>) {
    const body = new URLSearchParams({ ...fields, client_id: client.id, client_secret: client.secret });
    const response = await send('https://oauth2.googleapis.com/token', { method: 'POST', body });
    const token = await json(response, 16384);
    if (!response.ok) {
      if (token.error === 'invalid_grant' || response.status === 401) {
        if (fields.refresh_token) await store.clear();
        throw new Reconnect();
      }
      throw new Error();
    }
    const refresh = token.refresh_token ?? fields.refresh_token;
    if ((token.scope ?? (fields.refresh_token ? scope : undefined)) !== scope ||
        typeof token.access_token !== 'string' || !token.access_token ||
        typeof refresh !== 'string' || !refresh || !Number.isSafeInteger(token.expires_in) || token.expires_in <= 0) {
      throw new Reconnect();
    }
    const grant = { access: token.access_token, refresh, expires: Date.now() + token.expires_in * 1000 };
    await store.save(grant);
    return grant;
  }

  const read: ReadPage = async params => {
    let grant = await store.load();
    if (!grant) throw new Reconnect();
    const url = 'https://www.googleapis.com/calendar/v3/calendars/primary/events?' + params;
    for (let attempt = grant.expires <= Date.now() ? 1 : 0; attempt <= 1; attempt++) {
      if (attempt === 1) {
        grant = await exchange({ grant_type: 'refresh_token', refresh_token: grant.refresh });
      }
      const response = await send(url, { headers: { Authorization: 'Bearer ' + grant.access } });
      if (response.ok) return await json(response, 512 * 1024);
      await response.body?.cancel();
      if (response.status === 403) throw new CalendarSetupRequired();
      if (response.status !== 401) throw new Error();
    }
    await store.clear();
    throw new Reconnect();
  };

  return {
    read,
    async connect(open: (url: URL) => Promise<void>) {
      try {
        await exchange(await authorize(client.id, open));
      } catch {
        throw new Reconnect();
      }
    },
    async disconnect() {
      const grant = await store.load();
      if (!grant) return;
      try {
        const body = new URLSearchParams({ token: grant.refresh });
        const response = await send('https://oauth2.googleapis.com/revoke', { method: 'POST', body });
        await response.body?.cancel();
        if (!response.ok) throw new Error();
      } catch {
        throw new Error('Check access in your Google Account.');
      } finally {
        await store.clear();
      }
    },
  };
}
