import { execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { startServer, type ServerOptions } from './server.ts';

export function readPort(): number {
  const port = Number(process.env.SAMUT_PORT ?? 4777);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SAMUT_PORT ต้องเป็นเลข 1 ถึง 65535');
  return port;
}

export async function runCli(readOptions: () => ServerOptions) {
  try {
    const server = await startServer(readOptions());
    const open = () => execFile('/usr/bin/open', [server.loginUrl()], (error) => {
      if (error) console.error('เปิดเบราว์เซอร์ไม่ได้ กด Enter เพื่อลองใหม่');
    });
    console.log(`Samut ทำงานอยู่ที่ http://127.0.0.1:${server.port}`);
    console.log('กด Enter เพื่อเปิดหน้าเว็บอีกครั้ง หรือ Ctrl+C เพื่อปิด');
    open();
    if (process.stdin.isTTY) createInterface({ input: process.stdin }).on('line', open);
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.on(signal, () => {
        console.log('กำลังหยุดงานและปิด Samut');
        void server.stop().then(() => process.exit(0));
      });
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
