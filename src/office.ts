import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type OfficeTools = { dir: string; nodePath: string };

const officeSourceDir = fileURLToPath(new URL('../office', import.meta.url));

/** Stable folder name hashed from the lockfile (or package.json) so it never collides with a user's `office/` folder. */
export function officeFolderName(): string {
  const lockfile = join(officeSourceDir, 'package-lock.json');
  const manifest = existsSync(lockfile) ? lockfile : join(officeSourceDir, 'package.json');
  const hash = createHash('sha256').update(readFileSync(manifest)).digest('hex').slice(0, 12);
  return `samut-office-${hash}`;
}

export function officeSourcePath(): string {
  return officeSourceDir;
}

/**
 * Returns the installed read-only Office tools folder and Node.js binary path, or null if not installed.
 * Protheon itself never imports or executes anything from this folder.
 */
export function findOfficeTools(dataDir: string): OfficeTools | null {
  const dir = join(dataDir, officeFolderName());
  for (const candidate of [dir, dir + '.previous']) {
    try {
      if (!statSync(join(candidate, 'node_modules')).isDirectory()) continue;
      return { dir: realpathSync.native(candidate), nodePath: realpathSync.native(process.execPath) };
    } catch {}
  }
  return null;
}

/** Short prompt addition when Office tools are installed; empty string when absent. */
export function officePrompt(tools: OfficeTools | null | undefined): string {
  if (!tools) return '';
  const modules = join(tools.dir, 'node_modules');
  return `\n\nRead-only Node.js libraries for creating Word (.docx), Excel (.xlsx) and PowerPoint (.pptx) files are installed at ${tools.dir} (run with ${tools.nodePath} and NODE_PATH=${modules}):
- Word: const { Document, Packer, Paragraph } = require('docx')
- Excel: const ExcelJS = require('exceljs')
- PowerPoint: const PptxGenJS = require('pptxgenjs')`;
}
