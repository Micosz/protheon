# ผลทดลองก่อนสร้าง

ทดลองเมื่อ 2026-12-28 บน macOS ด้วยไฟล์ทดสอบเท่านั้น

## Codex CLI 0.165.0

| เรื่องที่ลอง | ผล |
|---|---|
| เรียกแบบไม่มีหน้าจอด้วยบัญชี ChatGPT | ผ่าน |
| กลับมาคุยต่อจากเดิม | ผ่าน จำคำทดสอบได้ |
| เขียนในโฟลเดอร์งาน | ผ่าน |
| `workspace-write`: เขียนนอกโฟลเดอร์ | ถูกบล็อก |
| `workspace-write`: อ่านนอกโฟลเดอร์ | **อ่านได้** จึงไม่พอสำหรับ Samut |
| permission profile ด้านล่าง: อ่านหรือเขียนนอกโฟลเดอร์ | ถูกบล็อก |
| permission profile: ต่อเน็ตและ `127.0.0.1` จากคำสั่ง | ถูกบล็อก เปิดเน็ตแล้วใช้ได้ |
| permission profile: อ่าน `~/.ssh`, `~/.codex`, `~/.claude`, `~/Documents` | ถูกบล็อก |
| permission profile แบบอ่านอย่างเดียว | เขียนในโฟลเดอร์งานไม่ได้ |
| วาง `.codex/config.toml` ที่ขอสิทธิ์เต็มไว้ในโฟลเดอร์งาน | ปลด sandbox ไม่ได้ |
| resume พร้อมบันทึกจำลองจาก Claude | ผ่าน จำได้ทั้งของเดิมและที่ส่งเข้าไป |
| อ่านโควตาผ่าน `codex app-server` | ผ่าน บัญชีฟรีที่ทดสอบมีรอบเดียว ยาว 30 วัน |

```toml
default_permissions = "hub"

[permissions.hub.filesystem]
":minimal" = "read"
"/opt/homebrew" = "read"

[permissions.hub.filesystem.":workspace_roots"]
"." = "write"

[permissions.hub.network]
enabled = false
```

ทดลองเพิ่มหลังรีวิว:

| เรื่องที่ลอง | ผล |
|---|---|
| สร้าง `.git`, `.codex`, `.claude`, `.agents` ที่ยังไม่มีอยู่ รวมถึงสะกด `.Codex` และ `.GIT` | ถูกบล็อก |
| โฟลเดอร์งานและโฟลเดอร์ของงานที่ชื่อมีช่องว่าง | ใช้ได้ |
| `codex sandbox` กับ `CODEX_HOME` ว่างและยังไม่ล็อกอิน | ใช้ได้ |
| ค่า profile ที่ TOML พัง | Codex หยุดพร้อม error ไม่รันต่อ |
| `--ignore-user-config` กับ `CODEX_HOME` เดิม | **ยังโหลด `AGENTS.md` และ skills ส่วนตัว** |
| `CODEX_HOME` แยก | ไม่โหลด `AGENTS.md` และ skills ใน `~/.codex` แต่ยังเห็นชื่อ skills ใน `~/.agents/skills` |
| `--strict-config` กับการปิด feature ตามเอกสารออกแบบ | รันได้ แต่ยังมีเครื่องมือ sub-agent |
| `codex login status` | ล็อกอินแล้ว exit 0, ยังไม่ล็อกอิน exit 1 |
| resume session ที่ไม่มี | exit 1 ไม่มี JSON |

ทดลองผ่าน Samut จริงด้วย `npm run test:sandbox` (#11):

| เรื่องที่ลอง | ผล |
|---|---|
| sub-agent อ่านและเขียนนอกโฟลเดอร์งาน | ถูกบล็อก เขียนในโฟลเดอร์งานได้ |
| วาง `.codex/config.toml` ที่ขอสิทธิ์เต็ม | ปลด sandbox ไม่ได้ |
| คุยต่อ session เดิม | ผ่าน |
| path ที่มีช่องว่าง ภาษาไทย `'` `\` `{}` `,` | ใช้ได้ |
| path ที่มี `"` | **Codex ใส่ลงในกฎ sandbox ของ macOS โดยไม่ escape** จึงไม่ยอมเริ่ม Samut ปฏิเสธโฟลเดอร์แบบนี้ |
| `/tmp` และ `/var/tmp` | **อ่านและเขียนได้ตั้งแต่แรก** Samut ปิดเพิ่มเอง และตั้ง `TMPPREFIX` ให้ heredoc ของ zsh ยังใช้ได้ |
| ไฟล์แนบนอกโฟลเดอร์งานที่ให้สิทธิ์อ่านทีละไฟล์ | อ่านได้ แก้ไม่ได้ และดูรายชื่อไฟล์ข้าง ๆ ไม่ได้ |

ไฟล์แนบที่ Codex อ่านได้ผ่าน Samut (#7) บนเครื่องที่ไม่มี poppler:

| ชนิด | ผล |
|---|---|
| DOCX | อ่านได้ |
| PNG | อ่านได้ ส่งผ่าน `--image` |
| PDF | ไม่แน่นอน อ่านได้ 1 ใน 2 ครั้ง หน้าเว็บจึงแนะนำให้ติดตั้ง poppler |

ตัวอย่างผลลัพธ์: [`codex-exec.jsonl`](../experiments/codex-exec.jsonl) และ [`codex-exec-failed.jsonl`](../experiments/codex-exec-failed.jsonl)

ยังไม่ได้ทดลอง:
- [ ] ล็อกอินด้วย `CODEX_HOME` แยกแล้วส่งข้อความ (ทดสอบด้วยบัญชีที่ล็อกอินไว้ใน home ปกติเท่านั้น)
- [ ] ผลลัพธ์จริงเมื่อโควตาหมด

ข้อที่ต้องระวัง:
- ห้ามใส่ `--sandbox` คู่กับ profile เพราะจะกลับไปใช้ระบบเก่า
- permission profile ยังเป็น beta จึงต้องทดสอบ sandbox ซ้ำเมื่อ Codex เปลี่ยนเวอร์ชัน
- คำสั่งที่ถูกบล็อกบางคำสั่งไม่ปรากฏใน JSON log
- `git` อ่าน `~/.gitconfig` ไม่ได้ ใส่ `GIT_CONFIG_GLOBAL=/dev/null` แล้วใช้ได้
- เขียน temp folder ปกติไม่ได้ ต้องให้ `TMPDIR` ชี้ไปโฟลเดอร์ของงานนั้น

## Claude Code 2.1.337

`npm run test:sandbox` รันซ้ำได้ ส่วน sandbox ใช้ CLI จริงกับ API จำลองบนเครื่อง ซึ่งสั่งเครื่องมือได้ตรงตัวอักษร จึงไม่ต้องล็อกอินและไม่ใช้โควตา (ราว 0.8 วินาที)

| ทดลอง | ผล |
|---|---|
| ใช้โควตาแพ็กเกจ | ผ่าน `apiKeySource` เป็น `none`, `/usage` บอกว่าใช้ subscription และ `isUsingOverage` เป็น `false` |
| กลับมาคุยต่อด้วย `--resume` | ผ่าน จำคำทดสอบได้ |
| อ่านและเขียนนอกโฟลเดอร์ ทั้ง Bash, Read, Write, Grep, Glob และผ่าน symlink | ถูกบล็อก |
| `dangerouslyDisableSandbox` | ไม่มีผล ยังอยู่ใน sandbox |
| เขียน `.git`, `.codex`, `.claude` รวมถึงสะกดตัวใหญ่ | ถูกบล็อก แต่ Write ต้องมีกฎ `deny` เอง ไม่งั้นแก้ `.codex/config.toml` ได้ |
| โหมดตรวจงาน | เขียนในโฟลเดอร์งานไม่ได้ |
| เน็ตของคำสั่ง | ปิดเป็นค่าเริ่มต้น และเปิดได้ด้วย `allowedDomains: ["*"]` |
| plugin, hook, MCP, connector และ skill ส่วนตัว | ไม่โหลด เหลือเฉพาะของที่มากับ CLI |
| วาง `.claude/settings.json`, `.mcp.json`, `CLAUDE.md` ไว้ในโฟลเดอร์งาน | ไม่มีผล |
| `security` หารายการล็อกอินของ Claude ใน Keychain | มองไม่เห็นจากใน sandbox |
| session ที่ไม่มีอยู่ | จบด้วย 1 และ `startup_failure_reason: "resume_target_not_found"` |
| โควตา | มากับคำตอบใน `rate_limit_event` (`unifiedWindows`) |

ข้อควรรู้:

- ไฟล์ชั่วคราวใช้ `/tmp/claude-<uid>` ร่วมกับ Claude ตัวอื่นของผู้ใช้ ย้ายได้ด้วย `CLAUDE_CODE_TMPDIR` เฉพาะ path สั้น (30 ตัวอักษรได้ 40 ไม่ได้) ถ้ายาวกว่านั้น CLI กลับไปใช้ที่เดิมโดยไม่เตือน
- โฟลเดอร์ที่มี `*` `?` `[` `]` ใน path ทำให้การบล็อกการอ่านไม่ครอบ Bash และ CLI ปฏิเสธคำสั่งทดสอบทั้งหมด
- คำสั่งของ Claude อยู่คนละกลุ่ม process กับตัว CLI SIGINT และ SIGTERM เก็บให้หมด แต่ SIGKILL ทิ้งคำสั่งไว้
- ข้อความที่ขึ้นต้นด้วย `/` อาจถูกรันเป็นคำสั่งของ CLI เว้นบรรทัดนำหน้าแล้วส่งเป็นข้อความปกติ
- CLI สร้างโฟลเดอร์ว่าง `.claude/.cc-writes` ในโฟลเดอร์งาน
- เอกสารของ Claude Code บอกว่า sandbox ไม่ใช่ขอบเขตความปลอดภัย จึงต้องตรวจซ้ำทุกครั้ง
- ยังไม่เคยเห็นผลลัพธ์จริงตอนโควตาหมด

## จุดย้อนกลับ

`node experiments/snapshot.mjs` ผ่าน: ได้ไฟล์ที่ถูก `.gitignore`, ชื่อไฟล์ไทย, CRLF และไฟล์ใน repo ซ้อนกลับมาครบ และไม่เขียนทะลุ symlink ออกนอกโฟลเดอร์

## ข้ามตัว

- [x] Codex อ่านบันทึกจำลองที่ระบุว่ามาจาก Claude
- [x] ส่งบทสนทนาจริงจาก Claude ไป Codex และกลับ ทั้งสองตัวใช้คำตอบของอีกตัวได้ถูก
