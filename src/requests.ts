import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { isIP } from 'node:net';
import type { Db } from './db.ts';
import { NOFOLLOW_ANY } from './snapshot.ts';
import { checkLink, overlaps, type WorkspaceRules } from './workspace.ts';

export const MAX_REQUEST_FILE = 25 * 1024 * 1024;
export const MAX_REQUESTS_PER_RUN = 5;
export const REQUEST_TTL_MS = 24 * 60 * 60 * 1000;

export type RawDenial = { toolName: string; filePath?: string };
export type FileRequestDetail = { dev: string; ino: string; size: number; mtimeMs: number };
export type RequestCandidate =
  | { kind: 'file'; target: string; detail: FileRequestDetail }
  | { kind: 'site'; target: string; detail: Record<string, never> };

export type PublicRequest = {
  id: string;
  runId: string;
  kind: 'file' | 'site';
  target: string;
  size: number | null;
  status: 'pending' | 'allowed' | 'denied' | 'expired';
  createdAt: number;
  answeredAt: number | null;
};

const NETWORK_DENY_RE = /deny network-outbound\s+([^\s:]+):(\d+)\s+\(host is not on the allow list\)/gi;

/** Validates a file path for a permission card. Returns null for any path under "Never offered". */
export function validateFileRequest(filePath: string, workspace: string, rules: WorkspaceRules): RequestCandidate | null {
  if (!filePath || typeof filePath !== 'string') return null;
  let linkStat;
  try {
    linkStat = lstatSync(filePath);
  } catch {
    return null;
  }
  // Never offer symlinks or directories (only regular files).
  if (!linkStat.isFile()) return null;

  let real: string;
  try {
    real = checkLink(filePath, rules);
  } catch {
    return null;
  }
  // Already inside the chat workspace (or overlaps it): no card needed.
  if (overlaps(real, workspace)) return null;

  let fd: number | null = null;
  try {
    fd = openSync(real, constants.O_RDONLY | constants.O_NONBLOCK | NOFOLLOW_ANY);
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile()) return null;
    const size = Number(stat.size);
    if (size > MAX_REQUEST_FILE) return null;
    return {
      kind: 'file',
      target: real,
      detail: {
        dev: String(stat.dev),
        ino: String(stat.ino),
        size,
        mtimeMs: Math.trunc(Number(stat.mtimeMs)),
      },
    };
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** Validates and ASCII-normalizes a hostname for a permission card. Returns null for IPs, local names, wildcards, or single labels. */
export function validateSiteRequest(rawHost: string): RequestCandidate | null {
  if (!rawHost || typeof rawHost !== 'string') return null;
  const trimmed = rawHost.trim().replace(/\.$/, '');
  if (!trimmed || trimmed.includes('*') || trimmed.includes('/') || trimmed.includes('@') || trimmed.includes('[') || trimmed.includes(':')) {
    return null;
  }
  let ascii: string;
  try {
    ascii = new URL(`http://${trimmed}`).hostname.replace(/\.$/, '').toLowerCase();
  } catch {
    return null;
  }
  if (!ascii || !ascii.includes('.')) return null;
  if (ascii === 'localhost' || ascii.endsWith('.localhost') || ascii.endsWith('.local')) return null;
  if (isIP(ascii) !== 0) return null;
  if (!/^[a-z0-9.-]+$/.test(ascii)) return null;
  const labels = ascii.split('.');
  if (labels.some((label) => !label || label.startsWith('-') || label.endsWith('-'))) return null;
  // Reject all-numeric TLDs (catches obfuscated numeric IPv4 like 2130706433 or 127.1).
  if (/^\d+$/.test(labels.at(-1)!)) return null;
  return { kind: 'site', target: ascii, detail: {} };
}

/** Extracts, validates, deduplicates and caps (5) permission request candidates from a finished Claude run. */
export function extractRequests(input: {
  denials: RawDenial[];
  commandOutputs: string[];
  workspace: string;
  network: boolean;
  rules: WorkspaceRules;
  previouslyDenied: Set<string>;
}): RequestCandidate[] {
  const seen = new Set<string>();
  const results: RequestCandidate[] = [];

  const push = (candidate: RequestCandidate | null) => {
    if (!candidate || results.length >= MAX_REQUESTS_PER_RUN) return;
    const key = `${candidate.kind}:${candidate.target}`;
    if (seen.has(key) || input.previouslyDenied.has(key)) return;
    seen.add(key);
    results.push(candidate);
  };

  for (const denial of input.denials) {
    if (denial.toolName !== 'Read' || !denial.filePath) continue;
    push(validateFileRequest(denial.filePath, input.workspace, input.rules));
  }

  // With the Internet switch on, no site card is needed.
  if (!input.network) {
    for (const output of input.commandOutputs) {
      NETWORK_DENY_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = NETWORK_DENY_RE.exec(output)) !== null) {
        push(validateSiteRequest(match[1]!));
      }
    }
  }

  return results;
}

/** Returns previously denied `(kind:target)` keys for a chat so refused items are never asked again. */
export function deniedRequestKeys(db: Db, chatId: string): Set<string> {
  const rows = db.all<{ kind: string; target: string }>(
    `SELECT req.kind, req.target FROM requests req
     JOIN runs r ON r.id = req.run_id
     WHERE r.chat_id = ? AND req.status = 'denied'`,
    chatId,
  );
  return new Set(rows.map((r) => `${r.kind}:${r.target}`));
}

/** Marks all pending permission cards in a chat as expired (e.g. when the user sends another message). */
export function expireChatRequests(db: Db, chatId: string, now = Date.now()) {
  db.run(
    `UPDATE requests SET status = 'expired', answered_at = ?
     WHERE status = 'pending' AND run_id IN (SELECT id FROM runs WHERE chat_id = ?)`,
    now, chatId,
  );
}

/** Expires any pending requests older than 24 hours. */
export function expireStaleRequests(db: Db, now = Date.now()) {
  db.run(
    "UPDATE requests SET status = 'expired', answered_at = ? WHERE status = 'pending' AND created_at <= ?",
    now, now - REQUEST_TTL_MS,
  );
}

/** Saves validated permission requests for a run inside the caller's transaction. */
export function saveRequests(db: Db, runId: string, items: RequestCandidate[], now = Date.now()) {
  for (const item of items) {
    db.run(
      "INSERT INTO requests (id, run_id, kind, target, detail, status, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)",
      randomUUID(), runId, item.kind, item.target, JSON.stringify(item.detail), now,
    );
  }
}

/** Lists permission requests for a chat, expiring stale ones first. */
export function listChatRequests(db: Db, chatId: string, now = Date.now()): PublicRequest[] {
  expireStaleRequests(db, now);
  const rows = db.all<{
    id: string;
    runId: string;
    kind: 'file' | 'site';
    target: string;
    detail: string;
    status: 'pending' | 'allowed' | 'denied' | 'expired';
    createdAt: number;
    answeredAt: number | null;
  }>(
    `SELECT req.id, req.run_id AS runId, req.kind, req.target, req.detail, req.status,
            req.created_at AS createdAt, req.answered_at AS answeredAt
     FROM requests req
     JOIN runs r ON r.id = req.run_id
     WHERE r.chat_id = ?
     ORDER BY req.created_at, req.rowid`,
    chatId,
  );
  return rows.map((row) => {
    let size: number | null = null;
    if (row.kind === 'file') {
      try {
        const parsed = JSON.parse(row.detail);
        if (typeof parsed?.size === 'number') size = parsed.size;
      } catch {}
    }
    return {
      id: row.id,
      runId: row.runId,
      kind: row.kind,
      target: row.target,
      size,
      status: row.status,
      createdAt: row.createdAt,
      answeredAt: row.answeredAt,
    };
  });
}

/** Re-opens an approved file without following symlinks, verifies identity against saved detail, and returns its bytes. */
export function readVerifiedApprovedFile(target: string, detail: FileRequestDetail, rules: WorkspaceRules): { name: string; data: Buffer } | null {
  try {
    if (checkLink(target, rules) !== target) return null;
  } catch {
    return null;
  }
  let fd: number | null = null;
  try {
    fd = openSync(target, constants.O_RDONLY | constants.O_NONBLOCK | NOFOLLOW_ANY);
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile()) return null;
    const size = Number(stat.size);
    if (size > MAX_REQUEST_FILE) return null;
    if (
      String(stat.dev) !== detail.dev
      || String(stat.ino) !== detail.ino
      || size !== detail.size
      || Math.trunc(Number(stat.mtimeMs)) !== detail.mtimeMs
    ) {
      return null;
    }
    const data = readFileSync(fd);
    if (data.length !== detail.size) return null;
    return { name: basename(target), data };
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}
