// Experiment for #118: measures APFS clone (`cp -cR`) time and real disk usage on macOS for a folder containing node_modules.
// Usage: node experiments/copy-bench.mjs [SOURCE_FOLDER]
// Without SOURCE_FOLDER, creates a synthetic folder with 10,000 small files inside node_modules/ in /tmp.
import { execFileSync } from 'node:child_process';
import { constants, copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const provided = process.argv[2] ? resolve(process.argv[2]) : null;
const root = mkdtempSync(join(tmpdir(), 'protheon-copy-bench-'));
const src = provided ?? join(root, 'source');
const dest = join(root, 'copy');

try {
  if (!provided) {
    mkdirSync(join(src, 'src'), { recursive: true });
    writeFileSync(join(src, 'src/index.ts'), 'export const hello = "world";\n');
    for (let pkg = 0; pkg < 100; pkg++) {
      const dir = join(src, 'node_modules', `pkg-${pkg}`);
      mkdirSync(dir, { recursive: true });
      for (let f = 0; f < 100; f++) {
        writeFileSync(join(dir, `file-${f}.js`), `// pkg ${pkg} file ${f}\nmodule.exports = ${f};\n`);
      }
    }
  }

  const du = (path) => execFileSync('du', ['-sk', path], { encoding: 'utf8' }).trim().split(/\s+/)[0];
  const freeKb = () => { execFileSync('sync'); const { bavail, bsize } = statfsSync(root); return Math.round(bavail * bsize / 1024); };
  const beforeKb = Number(du(src));
  const freeBefore = freeKb();
  // `cp -c` may quietly make a full copy, and free space moves with whatever else the Mac does. This call fails unless it can clone.
  const sample = readdirSync(src, { recursive: true, withFileTypes: true }).find((entry) => entry.isFile());
  let canClone = false;
  try {
    copyFileSync(join(sample.parentPath, sample.name), join(root, 'sample'), constants.COPYFILE_FICLONE_FORCE);
    canClone = true;
  } catch (error) {
    console.error(`Could not clone: ${error.message}`);
  }
  const t0 = performance.now();
  let mode = 'cp -cR';
  try {
    execFileSync('cp', ['-cR', src, dest], { stdio: 'inherit' });
  } catch {
    mode = 'cp -R';
    rmSync(dest, { recursive: true, force: true });
    execFileSync('cp', ['-R', src, dest], { stdio: 'inherit' });
  }
  const ms = Math.round(performance.now() - t0);
  const usedKb = freeBefore - freeKb(); // du counts a clone at its full size, so only the free space shows what it took. Trust it for gigabytes, not for a few MB.
  console.log(JSON.stringify({ source: src, mode, canClone, elapsedMs: ms, sourceKb: beforeKb, addedOnDiskKb: usedKb }, null, 2));
} finally {
  rmSync(root, { recursive: true, force: true });
}
