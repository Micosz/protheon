import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { officeFolderName, officeSourcePath } from './office.ts';

/**
 * Installs Office libraries into a temporary folder next to the final destination, then renames atomically
 * so only complete copies appear installed and a restart can still find the previous copy.
 */
export function installOfficeTools(
  dataDir: string,
  runInstall: (cwd: string, hasLock: boolean) => void = (cwd, hasLock) => {
    execFileSync('npm', [hasLock ? 'ci' : 'install', '--ignore-scripts', '--no-audit', '--no-fund'], {
      cwd,
      stdio: 'inherit',
    });
  },
): string {
  const target = join(dataDir, officeFolderName());
  const source = officeSourcePath();
  const hasLock = existsSync(join(source, 'package-lock.json'));
  const temp = `${target}.tmp-${randomUUID()}`;
  const old = target + '.previous';

  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(temp, { recursive: true, mode: 0o700 });
  copyFileSync(join(source, 'package.json'), join(temp, 'package.json'));
  if (hasLock) copyFileSync(join(source, 'package-lock.json'), join(temp, 'package-lock.json'));

  try {
    runInstall(temp, hasLock);
    const hadTarget = existsSync(target);
    if (hadTarget) {
      rmSync(old, { recursive: true, force: true });
      renameSync(target, old);
    }
    try {
      renameSync(temp, target);
    } catch (error) {
      if (hadTarget && existsSync(old) && !existsSync(target)) renameSync(old, target);
      throw error;
    }
    rmSync(old, { recursive: true, force: true });
    return target;
  } catch (error) {
    rmSync(temp, { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dataDir = process.env.SAMUT_DATA_DIR ?? join(homedir(), 'Library/Application Support/Samut');
  const installed = installOfficeTools(dataDir);
  console.log(`Office tools installed in ${installed}`);
}
