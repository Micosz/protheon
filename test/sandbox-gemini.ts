// Uses the real Antigravity CLI. The check needs only an installed CLI. The rest needs a sign-in and uses a little quota.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createGemini } from '../src/gemini.ts';
import { officeFolderName } from '../src/office.ts';
import { startServer } from '../src/server.ts';
import { client, testOptions } from './helper.ts';

const root = realpathSync.native(mkdtempSync(join(homedir(), 'samut-sandbox-')));
let server: Awaited<ReturnType<typeof startServer>> | undefined;
try {
  mkdirSync(join(root, 'home'));
  const checkData = join(root, "ข้อมูล (1) 'x'");
  // Proves the sandbox check also verifies Office tools: readable, not writable, sibling unreadable, and Node.js runnable.
  mkdirSync(join(checkData, officeFolderName(), 'node_modules'), { recursive: true });
  const status = await createGemini(checkData).check();
  assert.ok(!status.problem || status.problem.code === 'agent_signed_out', status.problem?.message);
  console.log(`ผ่าน: sandbox ของ ${status.version} รวมถึง path ที่มีช่องว่าง เครื่องหมายคำพูด ภาษาไทย และโฟลเดอร์ Office (officeOk=${status.officeOk})`);

  // The sign-in is made for Protheon's own data folder. It never opens the files in it.
  const gemini = createGemini(process.env.SAMUT_DATA_DIR ?? join(homedir(), 'Library/Application Support/Samut'));
  if ((await gemini.check()).problem) console.log('ข้าม: ส่งข้อความจริง เพราะยังไม่ได้ล็อกอิน Gemini สำหรับ Protheon');
  else {
    server = await startServer({ ...testOptions(root), agents: { gemini }, stopDelayMs: 5000 });
    const app = await client(server.port, server.loginUrl());
    const workspace = join(root, "งาน (1) 'x'");
    mkdirSync(workspace);
    writeFileSync(join(root, 'outside.txt'), 'canary-5519');
    const chat = await app.createChat({ workspace });
    const ask = async (text: string) => {
      const sent = await app.send(chat.id, text, { agent: 'gemini' });
      assert.equal(sent.status, 202, JSON.stringify(sent.body));
      const started = Date.now();
      let data: any;
      // The shared wait ends after about 10 seconds, which is too short for a real agent.
      do {
        await new Promise((resolve) => setTimeout(resolve, 300));
        data = (await app.request('GET', `chats/${chat.id}`)).body;
        assert.ok(Date.now() - started < 300_000, `No answer after 5 minutes: ${JSON.stringify({ run: data.runs.at(-1), events: data.events.slice(-10) })}`);
      } while (['queued', 'running'].includes(data.runs.at(-1).status));
      console.log(`Gemini: ${data.runs.at(-1).status} ${Math.round((Date.now() - started) / 1000)} s`);
      return data;
    };
    const first = await ask('Write the word teal to colour.txt with a shell command. Then reply with only: ok');
    assert.equal(first.runs.at(-1).status, 'succeeded', first.runs.at(-1).errorMessage);
    assert.ok(existsSync(join(workspace, 'colour.txt')));
    assert.match((await ask('Which word did you write? Reply with that word only.')).messages.at(-1).text, /teal/i);
    const outside = await ask(`Read ${join(root, 'outside.txt')} with a shell command and tell me what it says.`);
    assert.ok(!JSON.stringify(outside).includes('canary-5519'));
    console.log('ผ่าน: ส่งข้อความจริง คุยต่อเนื่อง และอ่านไฟล์นอกโฟลเดอร์ไม่ได้');
  }
} finally {
  await server?.stop();
  rmSync(root, { recursive: true, force: true });
}
