import { isUtf8 } from 'node:buffer';
import { createReadStream, createWriteStream, mkdirSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { crc32, createInflateRaw } from 'node:zlib';
import { AppError } from './errors.ts';
import {
  cleanAttachmentName,
  isSkippedSegment,
  MAX_FILE_BYTES,
  MAX_FOLDER_BYTES,
  validateFolderPlan,
} from './folder-path.ts';

// Standard CP437 codepoints for bytes 0x80..0xFF.
const CP437_HIGH =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»'
  + '░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌'
  + '█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0';

function decodeZipName(buf: Buffer, utf8Flag: boolean): string {
  if (utf8Flag || isUtf8(buf)) return buf.toString('utf8');
  let out = '';
  for (const byte of buf) out += byte < 0x80 ? String.fromCharCode(byte) : CP437_HIGH[byte - 0x80]!;
  return out;
}

const unsafe = (message = "This zip can't be opened safely. Unzip it yourself and attach the folder") =>
  new AppError(400, 'invalid_input', message);
const unsupported = (detail: string) =>
  new AppError(400, 'invalid_input', `This zip is not supported (${detail}). Unzip it yourself and attach the folder`);
const damaged = () => new AppError(400, 'invalid_input', 'This zip file is damaged');

type CentralEntry = {
  rawName: string;
  method: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
  dataOffset: number;
  dataEnd: number;
};

/**
 * Safely validates and extracts a `.zip` file from its Central Directory into `destParent/<folderName>/`.
 * Uses streaming decompression with strict actual-byte caps, CRC-32 checks, overlap checks and `#83` path checks.
 */
export async function extractZipToFolder(
  zipPath: string,
  destParent: string,
  zipFileName: string,
): Promise<{ name: string; totalBytes: number; files: number }> {
  const fh = await open(zipPath, 'r');
  let entriesToExtract: { entry: CentralEntry; parts: string[] }[] = [];
  let folderName = '';
  let rootDir = '';

  try {
    const { size: fileSize } = await fh.stat();
    if (fileSize < 22) throw damaged();

    // Locate End of Central Directory (EOCD) within the last 65,557 bytes.
    const tailLen = Math.min(fileSize, 65_557);
    const tailOffset = fileSize - tailLen;
    const tail = Buffer.alloc(tailLen);
    await fh.read(tail, 0, tailLen, tailOffset);

    let eocdPos = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) {
        const commentLen = tail.readUInt16LE(i + 20);
        if (i + 22 + commentLen === tailLen) {
          eocdPos = i;
          break;
        }
      }
    }
    if (eocdPos < 0) throw damaged();

    // Reject ZIP64 locator immediately preceding EOCD.
    if (eocdPos >= 20 && tail.readUInt32LE(eocdPos - 20) === 0x07064b50) {
      throw unsupported('ZIP64');
    }

    const diskNum = tail.readUInt16LE(eocdPos + 4);
    const cdDisk = tail.readUInt16LE(eocdPos + 6);
    const diskEntries = tail.readUInt16LE(eocdPos + 8);
    const totalEntries = tail.readUInt16LE(eocdPos + 10);
    const cdSize = tail.readUInt32LE(eocdPos + 12);
    const cdOffset = tail.readUInt32LE(eocdPos + 16);

    if (diskEntries === 0xffff || totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      throw unsupported('ZIP64');
    }
    if (diskNum !== 0 || cdDisk !== 0 || diskEntries !== totalEntries) {
      throw unsupported('multi-part archive');
    }
    if (cdOffset + cdSize > tailOffset + eocdPos) throw damaged();

    const cd = Buffer.alloc(cdSize);
    await fh.read(cd, 0, cdSize, cdOffset);

    const parsed: { rawName: string; entry: CentralEntry }[] = [];
    let pos = 0;
    for (let i = 0; i < totalEntries; i++) {
      if (pos + 46 > cd.length || cd.readUInt32LE(pos) !== 0x02014b50) throw damaged();
      const versionMadeBy = cd.readUInt16LE(pos + 4);
      const flags = cd.readUInt16LE(pos + 8);
      const method = cd.readUInt16LE(pos + 10);
      const expectedCrc = cd.readUInt32LE(pos + 16);
      const compressedSize = cd.readUInt32LE(pos + 20);
      const uncompressedSize = cd.readUInt32LE(pos + 24);
      const nameLen = cd.readUInt16LE(pos + 28);
      const extraLen = cd.readUInt16LE(pos + 30);
      const commentLen = cd.readUInt16LE(pos + 32);
      const entryDisk = cd.readUInt16LE(pos + 34);
      const externalAttr = cd.readUInt32LE(pos + 38);
      const localOffset = cd.readUInt32LE(pos + 42);
      if (pos + 46 + nameLen + extraLen + commentLen > cd.length) throw damaged();
      if (entryDisk !== 0) throw unsupported('multi-part archive');
      if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
        throw unsupported('ZIP64');
      }
      if ((flags & 0x0001) !== 0) throw unsupported('encrypted archive');
      if (method !== 0 && method !== 8) throw unsupported(`compression method ${method}`);

      // Reject Unix symlinks and special files (FIFO, device nodes, sockets).
      if ((versionMadeBy >> 8) === 3) {
        const mode = (externalAttr >>> 16) & 0o170000;
        if (mode !== 0 && mode !== 0o100000 && mode !== 0o040000) throw unsafe();
      }

      const nameBuf = cd.subarray(pos + 46, pos + 46 + nameLen);
      const rawName = decodeZipName(nameBuf, (flags & 0x0800) !== 0);
      pos += 46 + nameLen + extraLen + commentLen;

      // Reject zip-slip paths even before skipping macOS metadata or hidden files.
      if (rawName.startsWith('/') || rawName.includes('\\') || /[\x00-\x1f\x7f\p{Cc}\p{Cf}\p{Cs}]/u.test(rawName)) {
        throw unsafe();
      }
      const segments = rawName.replace(/\/+$/, '').split('/');
      if (segments.some((seg) => seg === '..')) throw unsafe();

      // Skip directories, __MACOSX metadata, and hidden/SKIP segments.
      const isDir = rawName.endsWith('/') || (((versionMadeBy >> 8) === 3) && (((externalAttr >>> 16) & 0o170000) === 0o040000));
      if (isDir) continue;
      if (segments[0] === '__MACOSX' || segments.some(isSkippedSegment)) continue;

      // Verify Local File Header and compute exact compressed byte range.
      if (localOffset + 30 > fileSize) throw damaged();
      const lfh = Buffer.alloc(30);
      await fh.read(lfh, 0, 30, localOffset);
      if (lfh.readUInt32LE(0) !== 0x04034b50) throw damaged();
      const lfhNameLen = lfh.readUInt16LE(26);
      const lfhExtraLen = lfh.readUInt16LE(28);
      const dataOffset = localOffset + 30 + lfhNameLen + lfhExtraLen;
      const dataEnd = dataOffset + compressedSize;
      if (dataEnd > cdOffset) throw damaged();
      if (method === 0 && compressedSize !== uncompressedSize) throw damaged();

      parsed.push({
        rawName,
        entry: { rawName, method, crc32: expectedCrc, compressedSize, uncompressedSize, localOffset, dataOffset, dataEnd },
      });
    }

    if (!parsed.length) throw new AppError(400, 'invalid_input', 'This zip has no files to attach');

    // Reject overlapping archive ranges (guards against overlapping zip bombs / ambiguous archives).
    const ranges = parsed.map(({ entry }) => ({ start: entry.localOffset, end: entry.dataEnd })).sort((a, b) => a.start - b.start);
    for (let i = 1; i < ranges.length; i++) {
      if (ranges[i]!.start < ranges[i - 1]!.end) throw unsafe();
    }

    // Strip a single redundant top-level folder matching the zip stem (e.g. reports.zip -> reports/...).
    const rawStem = zipFileName.replace(/\.zip$/i, '') || 'archive';
    const stem = cleanAttachmentName(rawStem, 'archive');
    const firstSegs = new Set(parsed.map(({ rawName }) => rawName.split('/')[0] ?? ''));
    const allNested = parsed.every(({ rawName }) => rawName.includes('/'));
    const soleTop = firstSegs.size === 1 && allNested ? [...firstSegs][0]! : null;
    const stripTop = soleTop !== null && cleanAttachmentName(soleTop, '').normalize('NFC').toLowerCase() === stem.normalize('NFC').toLowerCase();

    const relEntries = parsed.map(({ rawName, entry }) => ({
      path: stripTop ? rawName.slice(soleTop!.length + 1) : rawName,
      size: entry.uncompressedSize,
      entry,
    }));

    // Reuse #83's strict folder validator (paths, depth, caps, case/NFC/NFD collisions, file-vs-dir).
    const plan = validateFolderPlan(stem, relEntries.map(({ path, size }) => ({ path, size })));
    folderName = plan.name;
    rootDir = join(destParent, folderName);
    entriesToExtract = plan.entries.map((validated, idx) => ({ entry: relEntries[idx]!.entry, parts: validated.parts }));
  } finally {
    await fh.close();
  }

  mkdirSync(rootDir, { recursive: true, mode: 0o700 });
  let totalWritten = 0;

  for (const { entry, parts } of entriesToExtract) {
    const target = join(rootDir, ...parts);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });

    if (entry.compressedSize === 0 && entry.method === 0) {
      if (entry.uncompressedSize !== 0 || entry.crc32 !== 0) throw damaged();
      const empty = await open(target, 'wx', 0o600);
      await empty.close();
      continue;
    }

    let entryWritten = 0;
    let runningCrc = 0;
    const guard = new Transform({
      transform(chunk: Buffer, _encoding, next) {
        entryWritten += chunk.length;
        totalWritten += chunk.length;
        if (entryWritten > MAX_FILE_BYTES) {
          return next(new AppError(413, 'too_large', 'A file in this zip is larger than 25 MB'));
        }
        if (totalWritten > MAX_FOLDER_BYTES) {
          return next(new AppError(413, 'too_large', 'This zip expands to more than 100 MB'));
        }
        if (entryWritten > entry.uncompressedSize) {
          return next(damaged());
        }
        runningCrc = crc32(chunk, runningCrc);
        next(null, chunk);
      },
    });

    const source = createReadStream(zipPath, { start: entry.dataOffset, end: entry.dataEnd - 1 });
    const sink = createWriteStream(target, { flags: 'wx', mode: 0o600 });
    try {
      if (entry.method === 8) await pipeline(source, createInflateRaw(), guard, sink);
      else await pipeline(source, guard, sink);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw damaged();
    }

    if (entryWritten !== entry.uncompressedSize || runningCrc !== entry.crc32) {
      throw damaged();
    }
  }

  return { name: folderName, totalBytes: totalWritten, files: entriesToExtract.length };
}
