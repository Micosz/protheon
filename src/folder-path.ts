import { AppError } from './errors.ts';
import { SKIP } from './snapshot.ts';

export const MAX_FOLDER_FILES = 500;
export const MAX_FOLDER_BYTES = 100 * 1024 * 1024;
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_FOLDER_DEPTH = 20;
export const MAX_PATH_BYTES = 1000;
export const MAX_FOLDER_HEADER = 1024 * 1024;

export type ValidatedFolderEntry = { parts: string[]; path: string; size: number };
export type ValidatedFolderPlan = { name: string; totalBytes: number; entries: ValidatedFolderEntry[] };

/** True when a path segment should be skipped while attaching a folder or extracting a zip. */
export function isSkippedSegment(name: string): boolean {
  return !name || name === '.DS_Store' || name.startsWith('.') || SKIP.has(name.toLowerCase());
}

/** Sanitizes a single top-level file or folder name for storage under `attachments/<chat>/<id>/`. */
export function cleanAttachmentName(raw: string, fallback = 'file'): string {
  // The quote is replaced for the same reason as in workspace paths.
  const cleaned = raw.normalize('NFC').replace(/[/\\:"\p{Cc}\p{Cf}\p{Cs}]/gu, '_').replace(/^\.+/, '_').trim() || fallback;
  const extension = /\.[^.]{1,20}$/.exec(cleaned)?.[0] ?? '';
  let stem = cleaned.slice(0, cleaned.length - extension.length);
  while (Buffer.byteLength(stem + extension) > 200) stem = [...stem].slice(0, -1).join('');
  return stem + extension;
}

function cleanSegment(segment: string): string {
  if (!segment || segment === '.' || segment === '..') {
    throw new AppError(400, 'invalid_input', 'A file path in this folder is not valid');
  }
  if (/[\x00-\x1f\x7f\p{Cc}\p{Cf}\p{Cs}]/u.test(segment)) {
    throw new AppError(400, 'invalid_input', 'A file name in this folder contains unsupported characters');
  }
  const cleaned = segment.normalize('NFC').replace(/[:"]/g, '_').replace(/^\.+/, '_').trim();
  if (!cleaned) throw new AppError(400, 'invalid_input', 'A file name in this folder is not valid');
  const extension = /\.[^.]{1,20}$/.exec(cleaned)?.[0] ?? '';
  let stem = cleaned.slice(0, cleaned.length - extension.length);
  while (Buffer.byteLength(stem + extension) > 200) stem = [...stem].slice(0, -1).join('');
  const result = stem + extension;
  if (!result || result === '.' || result === '..') {
    throw new AppError(400, 'invalid_input', 'A file name in this folder is not valid');
  }
  return result;
}

/**
 * Validates every entry path, depth, size, total size and case/Unicode collision of a folder or zip attachment.
 * Throws AppError(400 | 413) on any violation.
 */
export function validateFolderPlan(rawName: unknown, rawFiles: unknown): ValidatedFolderPlan {
  if (typeof rawName !== 'string' || !rawName.trim()) {
    throw new AppError(400, 'invalid_input', 'Enter a folder name');
  }
  if (!Array.isArray(rawFiles) || !rawFiles.length) {
    throw new AppError(400, 'invalid_input', 'This folder has no files to attach');
  }
  if (rawFiles.length > MAX_FOLDER_FILES) {
    throw new AppError(413, 'too_large', `A folder can have up to ${MAX_FOLDER_FILES} files`);
  }
  const name = cleanAttachmentName(rawName, 'folder');
  const seenFiles = new Set<string>();
  const seenDirs = new Set<string>();
  const entries: ValidatedFolderEntry[] = [];
  let totalBytes = 0;

  for (const item of rawFiles) {
    if (!item || typeof item !== 'object') throw new AppError(400, 'invalid_input', 'Invalid file entry');
    const { path, size } = item as { path?: unknown; size?: unknown };
    if (typeof path !== 'string' || !path) throw new AppError(400, 'invalid_input', 'A file path in this folder is missing');
    if (typeof size !== 'number' || !Number.isInteger(size) || size < 0) {
      throw new AppError(400, 'invalid_input', 'A file size in this folder is not valid');
    }
    if (size > MAX_FILE_BYTES) {
      throw new AppError(413, 'too_large', 'A file in this folder is larger than 25 MB');
    }
    totalBytes += size;
    if (totalBytes > MAX_FOLDER_BYTES) {
      throw new AppError(413, 'too_large', 'This folder is larger than 100 MB');
    }
    if (Buffer.byteLength(path, 'utf8') > MAX_PATH_BYTES) {
      throw new AppError(413, 'too_large', 'A file path in this folder is longer than 1,000 bytes');
    }
    if (path.startsWith('/') || path.includes('\\') || /[\x00-\x1f\x7f\p{Cc}\p{Cf}\p{Cs}]/u.test(path)) {
      throw new AppError(400, 'invalid_input', 'A file path in this folder is not valid');
    }
    const rawParts = path.split('/');
    if (rawParts.length > MAX_FOLDER_DEPTH) {
      throw new AppError(413, 'too_large', `This folder is more than ${MAX_FOLDER_DEPTH} levels deep`);
    }
    const parts = rawParts.map(cleanSegment);
    const keyParts = parts.map((part) => part.normalize('NFC').toLowerCase());
    const fileKey = keyParts.join('/');
    if (seenFiles.has(fileKey) || seenDirs.has(fileKey)) {
      throw new AppError(400, 'invalid_input', 'Two files in this folder have the same name');
    }
    for (let i = 1; i < keyParts.length; i++) {
      const dirKey = keyParts.slice(0, i).join('/');
      if (seenFiles.has(dirKey)) {
        throw new AppError(400, 'invalid_input', 'A name in this folder is used as both a file and a folder');
      }
      seenDirs.add(dirKey);
    }
    seenFiles.add(fileKey);
    entries.push({ parts, path: parts.join('/'), size });
  }
  return { name, totalBytes, entries };
}
