import { execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { startServer, type ServerOptions } from './server.ts';

export function readPort(): number {
  const port = Number(process.env.SAMUT_PORT ?? 4777);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SAMUT_PORT must be a number from 1 to 65535');
  return port;
}

export async function runCli(readOptions: () => ServerOptions) {
  const app = Number(process.env.SAMUT_APP_PID);
  try {
    // Protheon.app reads these lines. It shows the page in its own window.
    const open = (url: string) => app ? console.log(`login ${url}`) : execFile('/usr/bin/open', [url], (error) => {
      if (error) console.error('The browser did not open. Press Enter to try again');
    });
    const server = await startServer({ ...readOptions(), checkAgentsInBackground: true, onListen: open, onRunEnd: (run) => { if (app) console.log(`done ${JSON.stringify(run)}`); } });
    console.log(`Protheon is running at http://127.0.0.1:${server.port}`);
    console.log('Press Enter to open the page again, or Ctrl+C to quit');
    if (process.stdin.isTTY) createInterface({ input: process.stdin }).on('line', () => open(server.loginUrl()));
    const stop = () => {
      console.log('Stopping tasks and closing Protheon');
      void server.stop().then(() => process.exit(0));
    };
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, stop);
    if (app) {
      const watch = setInterval(() => {
        try {
          process.kill(app, 0);
        } catch { // Protheon.app was killed, so nothing else could stop this process.
          clearInterval(watch);
          stop();
        }
      }, 2000);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
