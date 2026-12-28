import { execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { startServer, type ServerOptions } from './server.ts';

export function readPort(): number {
  const port = Number(process.env.SAMUT_PORT ?? 4777);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SAMUT_PORT ต้องเป็นเลข 1 ถึง 65535');
  return port;
}

export async function runCli(readOptions: () => ServerOptions) {
  const app = Number(process.env.SAMUT_APP_PID);
  try {
    const server = await startServer({ ...readOptions(), onRunEnd: (run) => { if (app) console.log(`done ${JSON.stringify(run)}`); } });
    // Samut.app reads these lines. It shows the page in its own window.
    const open = () => app ? console.log(`login ${server.loginUrl()}`) : execFile('/usr/bin/open', [server.loginUrl()], (error) => {
      if (error) console.error('เปิดเบราว์เซอร์ไม่ได้ กด Enter เพื่อลองใหม่');
    });
    console.log(`Samut ทำงานอยู่ที่ http://127.0.0.1:${server.port}`);
    console.log('กด Enter เพื่อเปิดหน้าเว็บอีกครั้ง หรือ Ctrl+C เพื่อปิด');
    open();
    if (process.stdin.isTTY) createInterface({ input: process.stdin }).on('line', open);
    const stop = () => {
      console.log('กำลังหยุดงานและปิด Samut');
      void server.stop().then(() => process.exit(0));
    };
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, stop);
    if (app) {
      const watch = setInterval(() => {
        try {
          process.kill(app, 0);
        } catch { // Samut.app was killed, so nothing else could stop this process.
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
