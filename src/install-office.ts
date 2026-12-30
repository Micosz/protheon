import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { officeFolderName, officeSourcePath } from './office.ts';

const dataDir = process.env.SAMUT_DATA_DIR ?? join(homedir(), 'Library/Application Support/Samut');
const target = join(dataDir, officeFolderName());
const source = officeSourcePath();
const hasLock = existsSync(join(source, 'package-lock.json'));

mkdirSync(target, { recursive: true, mode: 0o700 });
copyFileSync(join(source, 'package.json'), join(target, 'package.json'));
if (hasLock) copyFileSync(join(source, 'package-lock.json'), join(target, 'package-lock.json'));

try {
  execFileSync('npm', [hasLock ? 'ci' : 'install', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: target,
    stdio: 'inherit',
  });
  console.log(`Office tools installed in ${target}`);
} catch (error) {
  rmSync(target, { recursive: true, force: true });
  throw error;
}
