import { lookup } from 'node:dns/promises';
import { addAbortListener } from 'node:events';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { AppError } from './errors.ts';

type Address = { address: string; family: number };
type Reply = { status: number; location?: string; type?: string; encoding?: string; body: AsyncIterable<Buffer>; close(): void };
type Transport = (url: URL, peer: Address, signal: AbortSignal) => Promise<Reply>;
export type ReadWebPage = (input: string, signal: AbortSignal) => Promise<{ url: string; text: string }>;

const blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) blocked.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
] as const) blocked.addSubnet(address, prefix, 'ipv6');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

function publicAddress({ address, family }: Address, local: BlockList) {
  if (isIP(address) !== family) return false;
  if (family === 4) return !blocked.check(address, 'ipv4') && !local.check(address, 'ipv4');
  return globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6') && !local.check(address, 'ipv6');
}

function rejected() {
  return new AppError(400, 'web_address', 'Use a public HTTPS page.');
}

function safeUrl(value: string, base?: URL) {
  if (value.length > 2048) throw rejected();
  let url: URL;
  try { url = new URL(value, base); } catch { throw rejected(); }
  url.hash = '';
  const host = url.hostname.replace(/\.$/, '');
  if (url.protocol !== 'https:' || url.port || url.username || url.password || !host.includes('.') ||
      isIP(host) || /(?:^|\.)(?:localhost|local|internal|home\.arpa)$/.test(host)) throw rejected();
  return url;
}

const connect: Transport = (url, peer, signal) => new Promise((resolve, reject) => {
  const req = request({
    hostname: peer.address, family: peer.family, servername: url.hostname.replace(/\.$/, ''),
    path: url.pathname + url.search, method: 'GET', agent: false, rejectUnauthorized: true, signal,
    headers: { Host: url.host, Accept: 'text/html, text/plain', 'Accept-Encoding': 'identity' },
  }, response => resolve({
    status: response.statusCode ?? 0, location: response.headers.location,
    type: response.headers['content-type'], encoding: response.headers['content-encoding'],
    body: response, close: () => response.destroy(),
  }));
  req.on('error', reject);
  req.end();
});

async function withAbort<T>(work: Promise<T>, signal: AbortSignal) {
  const cancelled = Promise.withResolvers<never>();
  using listener = addAbortListener(signal, () => cancelled.reject(signal.reason));
  return Promise.race([work, cancelled.promise]);
}

function plain(html: string) {
  return html.replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|template|noscript)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ')
    .replace(/<[^<>]*>/g, ' ')
    .replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_, key: string) => ({
      amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    })[key]!);
}

export function createWebPageReader(
  resolve: (hostname: string) => Promise<Address[]> = hostname => lookup(hostname, { all: true }),
  transport: Transport = connect,
): ReadWebPage {
  return async (input, cancellation) => {
    const signal = AbortSignal.any([cancellation, AbortSignal.timeout(10_000)]);
    const local = new BlockList();
    for (const list of Object.values(networkInterfaces())) {
      for (const item of list ?? []) if (isIP(item.address)) local.addAddress(item.address, item.family === 'IPv4' ? 'ipv4' : 'ipv6');
    }
    let url = safeUrl(input);
    try {
      for (let redirects = 0; ; redirects++) {
        signal.throwIfAborted();
        const peers = await withAbort(resolve(url.hostname), signal);
        const peer = peers[0];
        if (!peer || !peers.every(address => publicAddress(address, local))) throw rejected();
        const response = await transport(url, peer, signal);
        try {
          if ([301, 302, 303, 307, 308].includes(response.status)) {
            if (!response.location || redirects === 3) throw rejected();
            url = safeUrl(response.location, url);
            continue;
          }
          const type = response.type?.split(';')[0]?.trim().toLowerCase();
          if (response.status !== 200 || (type !== 'text/plain' && type !== 'text/html') ||
              (response.encoding && response.encoding !== 'identity')) {
            throw new AppError(422, 'web_unreadable', 'This page did not return readable text.');
          }
          const decoder = new TextDecoder('utf-8', { fatal: true });
          let size = 0;
          let text = '';
          for await (const chunk of response.body) {
            size += chunk.length;
            if (size > 512 * 1024) throw new AppError(422, 'web_too_large', 'This page is too large to read.');
            text += decoder.decode(chunk, { stream: true });
          }
          text += decoder.decode();
          if (type === 'text/html') text = plain(text);
          text = text.replace(/\s+/g, ' ').trim();
          if (!text) throw new AppError(422, 'web_unreadable', 'This page did not return readable text.');
          return { url: url.href, text: text.length > 24_000 ? text.slice(0, 24_000) + ' [excerpt ends]' : text };
        } finally {
          response.close();
        }
      }
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(502, 'web_unavailable', 'Could not read this page.');
    }
  };
}

export const readWebPage = createWebPageReader();

export function webRequest(text: string) {
  return /^Read URL:[ \t]*(\S*)/i.exec(text)?.[1];
}

/** Finds the first HTTPS link anywhere in a message so Claude chats with Internet on can read it automatically. */
export function autoWebRequest(text: string) {
  const match = /https:\/\/[^\s<>]+/i.exec(text);
  return match?.[0].replace(/[)\],.;:>"']+$/, '') || undefined;
}
