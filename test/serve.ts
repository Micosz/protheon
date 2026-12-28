// A separate process, so a test can kill it.
import { startServer } from '../src/server.ts';
import { testOptions } from './helper.ts';

const server = await startServer(testOptions(process.argv[2]!));
process.send!({ port: server.port, loginUrl: server.loginUrl() });
