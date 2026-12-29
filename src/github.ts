import { execFile } from 'node:child_process';
import { AppError } from './errors.ts';

const TIMEOUT = 30 * 60 * 1000;

/** The address to copy from, built again from its parts. Only whole repositories on github.com. */
export function readRepository(input: unknown): string {
  const [, owner, name] = /^(?:(?:https?:\/\/)?(?:www\.)?github\.com\/|git@github\.com:)([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/i.exec(String(input).trim()) ?? [];
  if (!owner || !name || /^\.+$/.test(name)) throw new AppError(400, 'invalid_input', 'Paste the link of a repository, such as https://github.com/owner/name');
  return `https://github.com/${owner}/${name}.git`;
}

/** Copies a repository into an empty folder, with the Git sign-in this computer already has. Nothing in it is run. */
export async function copyRepository(url: string, folder: string, home: string, signal: AbortSignal) {
  const { PATH, USER, LANG } = process.env;
  const args = [
    '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', '-c', 'core.hooksPath=/dev/null',
    'clone', '--quiet', '--template=', '--no-recurse-submodules', '--', url, folder,
  ];
  // Nobody can answer a question here. Large files (LFS) would come from a server that the repository chooses.
  const env = { PATH, USER, LANG, LC_ALL: 'C', HOME: home, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', GIT_LFS_SKIP_SMUDGE: '1' };
  const { error, errors } = await new Promise<{ error: Error | null; errors: string }>((resolve) => {
    execFile('git', args, { env, signal, timeout: TIMEOUT }, (error, _output, errors) => resolve({ error, errors }));
  });
  if (!error) return;
  if (signal.aborted) throw new AppError(409, 'clone_failed', 'The copy was cancelled');
  console.error('[git clone]', JSON.stringify(errors.slice(-500).replace(/\/\/[^/@\s]*@/g, '//')));
  throw new AppError(502, 'clone_failed', /not found|could not read|authentication failed|returned error: 40[13]/i.test(errors)
    ? "GitHub didn't find this repository, or this computer isn't signed in to it. For a private one, sign in with Git first, or copy it yourself and choose its folder"
    : "The repository couldn't be copied. Check the internet connection and the free space, then try again");
}
