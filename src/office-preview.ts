import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { AppError } from './errors.ts';

export const MAX_OFFICE_PREVIEW = 20 * 1024 * 1024;
export const OFFICE_PREVIEW_EXTENSIONS = new Set(['.docx', '.xlsx', '.pptx']);
export const officePreviewPolicy =
  "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

export type OfficePreviewConverter = (
  inputPath: string,
  outDir: string,
  signal?: AbortSignal,
) => Promise<void>;

const IMAGE_MIMES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

const TIMEOUT_MS = 10_000;

/** Default converter: macOS Quick Look (`qlmanage -p`), no shell, 10s timeout then SIGKILL. */
export const defaultOfficeConverter: OfficePreviewConverter = (inputPath, outDir, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(new AppError(499, 'aborted', 'Preview cancelled'));
  const child = spawn('/usr/bin/qlmanage', ['-p', '-o', outDir, inputPath], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let settled = false;
  let stderr = '';
  child.stderr?.on('data', (chunk) => { stderr += String(chunk); });

  const done = (err?: Error) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    if (err) reject(err);
    else resolve();
  };

  const killHard = (err: Error) => {
    try { child.kill('SIGKILL'); } catch {}
    done(err);
  };

  const timer = setTimeout(() => killHard(new AppError(504, 'preview_timeout', "This kind of file can't be shown here. Open it in Finder.")), TIMEOUT_MS);
  const onAbort = () => killHard(new AppError(499, 'aborted', 'Preview cancelled'));
  signal?.addEventListener('abort', onAbort, { once: true });

  child.on('error', (error) => done(new AppError(422, 'preview_failed', error.message)));
  child.on('close', (code) => {
    if (code === 0) done();
    else done(new AppError(422, 'preview_failed', stderr.trim() || `qlmanage exited with ${code}`));
  });
});

function readSafeBundleFile(bundleDir: string, name: string): Buffer | null {
  const clean = basename(name);
  if (!clean || clean !== name || clean.startsWith('.')) return null;
  const full = join(bundleDir, clean);
  try {
    const stat = lstatSync(full);
    if (!stat.isFile()) return null;
    return readFileSync(full);
  } catch {
    return null;
  }
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Strips scripts and inlines local CSS and image attachments from a `.qlpreview` bundle into one HTML document. */
function inlineBundleHtml(bundleDir: string, rawHtml: string): string {
  // Remove all <script> blocks and inline event handlers.
  let html = rawHtml.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  html = html.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');

  // Inline local <link rel="stylesheet" href="AttachmentN.css"> tags.
  html = html.replace(/<link\b[^>]*href=["']([^"']+)["'][^>]*>/gi, (tag, href: string) => {
    if (!/rel=["']?stylesheet/i.test(tag) || /^https?:|^\/\/|^data:/i.test(href)) return '';
    const css = readSafeBundleFile(bundleDir, href);
    if (!css) return '';
    return `<style>${css.toString('utf8').replace(/<\/style>/gi, '<\\/style>')}</style>`;
  });

  // Inline local <img src="AttachmentN.png"> tags as data: URIs.
  html = html.replace(/(<img\b[^>]*\bsrc=)(["'])([^"']+)\2/gi, (_m, prefix: string, quote: string, src: string) => {
    if (/^data:/i.test(src)) return `${prefix}${quote}${src}${quote}`;
    const mime = IMAGE_MIMES[extname(src).toLowerCase()];
    const bytes = mime ? readSafeBundleFile(bundleDir, src) : null;
    if (!mime || !bytes) return `${prefix}${quote}${quote}`;
    return `${prefix}${quote}data:${mime};base64,${bytes.toString('base64')}${quote}`;
  });

  return html;
}

/** Combines multi-sheet Excel Quick Look tabs (which rely on JS) into one script-free stacked HTML page. */
function assembleQlPreview(bundleDir: string): string {
  const mainBytes = readSafeBundleFile(bundleDir, 'Preview.html');
  if (!mainBytes) throw new AppError(422, 'preview_failed', "This kind of file can't be shown here. Open it in Finder.");
  const rawMain = mainBytes.toString('utf8');

  const sheetMatches = [...rawMain.matchAll(/<div class="TabHeader">([\s\S]*?)<\/div>\s*<a href="([^"]+\.html)"/gi)];
  if (sheetMatches.length > 0) {
    const sections: string[] = [];
    for (const [, rawTitle, file] of sheetMatches) {
      const sheetBytes = readSafeBundleFile(bundleDir, file);
      if (!sheetBytes) continue;
      const inlined = inlineBundleHtml(bundleDir, sheetBytes.toString('utf8'));
      const styles = [...inlined.matchAll(/<style\b[^>]*>[\s\S]*?<\/style>/gi)].map((m) => m[0]).join('\n');
      const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(inlined);
      const body = bodyMatch ? bodyMatch[1] : inlined;
      sections.push(`<section class="protheon-sheet">${styles}<h2>${escapeHtml(rawTitle.trim())}</h2>${body}</section>`);
    }
    if (sections.length > 0) {
      return `<!doctype html><html><head><meta charset="utf-8"><style>
body{font:13px/1.4 -apple-system,BlinkMacSystemFont,sans-serif;margin:16px;color:#111;background:#fff}
.protheon-sheet{margin-bottom:28px;overflow-x:auto}
.protheon-sheet h2{font-size:15px;margin:0 0 8px;padding-bottom:4px;border-bottom:1px solid #ddd}
table{border-collapse:collapse}
td,th{border:1px solid #e2e2e2;padding:4px 8px}
</style></head><body>${sections.join('\n')}</body></html>`;
    }
  }

  return inlineBundleHtml(bundleDir, rawMain);
}

/** Validates that a buffer starts with a ZIP local file header (`PK\x03\x04` or `PK\x05\x06`). */
export function isOfficeZip(data: Buffer): boolean {
  return data.length >= 4 && data[0] === 0x50 && data[1] === 0x4b && (data[2] === 0x03 || data[2] === 0x05) && (data[3] === 0x04 || data[3] === 0x06);
}

/** Serialized, isolated Office-to-HTML previewer with a tiny short-lived cache for HEAD -> iframe GET handoff. */
export function createOfficePreviewer(converter: OfficePreviewConverter = defaultOfficeConverter) {
  let tail: Promise<unknown> = Promise.resolve();
  const cache = new Map<string, { html: string; expiresAt: number }>();

  const runExclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = tail.then(fn, fn);
    tail = next.then(() => {}, () => {});
    return next;
  };

  async function convert(ext: string, data: Buffer, cacheKey: string, signal?: AbortSignal): Promise<string> {
    if (!OFFICE_PREVIEW_EXTENSIONS.has(ext) || !isOfficeZip(data)) {
      throw new AppError(415, 'unsupported_file', "This kind of file can't be shown here. Open it in Finder.");
    }
    if (signal?.aborted) throw new AppError(499, 'aborted', 'Preview cancelled');
    const now = Date.now();
    const cached = cache.get(cacheKey);
    if (cached && cached.expiresAt > now) return cached.html;

    return runExclusive(async () => {
      if (signal?.aborted) throw new AppError(499, 'aborted', 'Preview cancelled');
      const again = cache.get(cacheKey);
      if (again && again.expiresAt > Date.now()) return again.html;

      const workDir = mkdtempSync(join(tmpdir(), 'protheon-office-preview-'));
      // Private 0700 temp directory; copy uses our own filename, never the workspace path or original name.
      const privateDir = join(workDir, 'box');
      const outDir = join(privateDir, 'out');
      const inputPath = join(privateDir, `input${ext}`);
      try {
        mkdirSync(privateDir, { recursive: true, mode: 0o700 });
        mkdirSync(outDir, { recursive: true, mode: 0o700 });
        writeFileSync(inputPath, data, { mode: 0o600 });

        await converter(inputPath, outDir, signal);
        if (signal?.aborted) throw new AppError(499, 'aborted', 'Preview cancelled');

        const entry = readdirSync(outDir).find((name) => name.endsWith('.qlpreview'));
        if (!entry) throw new AppError(422, 'preview_failed', "This kind of file can't be shown here. Open it in Finder.");
        const bundleDir = join(outDir, entry);
        if (!existsSync(bundleDir) || !lstatSync(bundleDir).isDirectory()) {
          throw new AppError(422, 'preview_failed', "This kind of file can't be shown here. Open it in Finder.");
        }
        const html = assembleQlPreview(bundleDir);
        cache.set(cacheKey, { html, expiresAt: Date.now() + 15_000 });
        if (cache.size > 4) {
          const oldest = cache.keys().next().value;
          if (oldest) cache.delete(oldest);
        }
        return html;
      } catch (error) {
        if (error instanceof AppError) throw error;
        throw new AppError(422, 'preview_failed', "This kind of file can't be shown here. Open it in Finder.");
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    });
  }

  return {
    convert,
    clear() { cache.clear(); },
  };
}
