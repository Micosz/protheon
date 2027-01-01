# ผลทดลองก่อนสร้าง

ทดลองเมื่อ 2026-12-28 บน macOS ด้วยไฟล์ทดสอบเท่านั้น

## Codex CLI 0.165.0

| เรื่องที่ลอง | ผล |
|---|---|
| เรียกแบบไม่มีหน้าจอด้วยบัญชี ChatGPT | ผ่าน |
| กลับมาคุยต่อจากเดิม | ผ่าน จำคำทดสอบได้ |
| เขียนในโฟลเดอร์งาน | ผ่าน |
| `workspace-write`: เขียนนอกโฟลเดอร์ | ถูกบล็อก |
| `workspace-write`: อ่านนอกโฟลเดอร์ | **อ่านได้** จึงไม่พอสำหรับ Protheon |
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

ทดลองผ่าน Protheon จริงด้วย `npm run test:sandbox` (#11):

| เรื่องที่ลอง | ผล |
|---|---|
| sub-agent อ่านและเขียนนอกโฟลเดอร์งาน | ถูกบล็อก เขียนในโฟลเดอร์งานได้ |
| วาง `.codex/config.toml` ที่ขอสิทธิ์เต็ม | ปลด sandbox ไม่ได้ |
| คุยต่อ session เดิม | ผ่าน |
| path ที่มีช่องว่าง ภาษาไทย `'` `\` `{}` `,` | ใช้ได้ |
| path ที่มี `"` | **Codex ใส่ลงในกฎ sandbox ของ macOS โดยไม่ escape** จึงไม่ยอมเริ่ม Protheon ปฏิเสธโฟลเดอร์แบบนี้ |
| `/tmp` และ `/var/tmp` | **อ่านและเขียนได้ตั้งแต่แรก** Protheon ปิดเพิ่มเอง และตั้ง `TMPPREFIX` ให้ heredoc ของ zsh ยังใช้ได้ |
| ไฟล์แนบนอกโฟลเดอร์งานที่ให้สิทธิ์อ่านทีละไฟล์ | อ่านได้ แก้ไม่ได้ และดูรายชื่อไฟล์ข้าง ๆ ไม่ได้ |

ไฟล์แนบที่ Codex อ่านได้ผ่าน Protheon (#7) บนเครื่องที่ไม่มี poppler:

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

## แบบความปลอดภัยของ #42, #81 และ #54

ทดลองเมื่อ 2026-12-29 ด้วย Claude Code 2.1.358 บน **Linux** กับ API จำลอง ไม่ใช้บัญชีหรือโควตา รันซ้ำได้ด้วย `node experiments/claude-access.mjs`

**อ่านหน้าเว็บ (`WebFetch`)**

| ทดลอง | ผล |
|---|---|
| ปิดสวิตช์แล้วสั่งให้เรียก | ถูกปฏิเสธ ไม่มีการต่อไปที่ server ทดสอบ |
| เคยเปิด แล้วปิดและใช้ `--resume` | ถูกปฏิเสธ แต่ชื่อเครื่องมือยังอยู่ในรายการที่โมเดลเห็น |
| เปิดสวิตช์ อ่านหน้าสาธารณะ | อ่านได้ ไม่ค้างรอคำถาม |
| `localhost`, `[::1]` | CLI ปฏิเสธเอง |
| `127.0.0.1`, ชื่อ `.local` และชื่อปกติที่ชี้มาที่เครื่องนี้ ไม่มีกฎ `deny` | **ต่อถึง server** แต่ CLI บังคับ HTTPS จึงไม่มีคำขอและอ่านอะไรไม่ได้ |
| แบบเดียวกัน แต่ server มีใบรับรองที่เครื่องเชื่อถือ | **อ่านได้** |
| `deny` แบบ `WebFetch(domain:...)` กับ `127.0.0.1`, `[::1]`, `*.local`, `169.254.169.254`, `192.168.*.*` | กันได้ รวมถึง `127.0.0.1` ที่เขียนเป็นเลข `2130706433` แต่กันชื่อปกติที่ชี้มาที่เครื่องไม่ได้ |
| redirect ไปโดเมนอื่น | ไม่ตามไปเอง แจ้งที่อยู่ใหม่ให้โมเดล |

ผลในตารางเป็นของแนวทาง WebFetch เดิม จึงไม่เปิด WebFetch ในแบบที่แก้ใหม่ เทสต์ตัวอ่านของ Protheon ใช้ DNS และ transport จำลองเพื่อตรวจการเลือก IP จริงก่อนเชื่อมต่อ การตรวจ redirect และการจำกัดขนาด ส่วนเทสต์ HTTP ใช้ Claude จำลอง ทดลองตัวอ่านจริงกับ example.com บน macOS ด้วย Node 26.12.0 แล้วอ่านได้ผ่าน HTTPS ส่วนการส่งผลให้ Claude CLI จริงยังไม่ได้ทดลอง

**ขออนุญาต**

| ทดลอง | ผล |
|---|---|
| Read ไฟล์นอกโฟลเดอร์ | ถูกบล็อก และ `permission_denials` บอก path เต็ม |
| `cat` ไฟล์นอกโฟลเดอร์ | ถูกบล็อก แต่ไม่มีรายงานใน `permission_denials` |
| `allowedDomains` หนึ่งชื่อ | ไปชื่อนั้นได้ ชื่ออื่นถูกบล็อก และชื่อที่ชี้มาที่เครื่องนี้ถูกบล็อก |
| เปิดเน็ตทั้งหมด (`["*"]`) | ชื่อที่ชี้มาที่เครื่องนี้หรือ `192.168.x.x` ถูกบล็อก |
| ให้ host ตอบคำถามสด และตอบอนุญาตทุกข้อ | ถูกถามแค่เรื่องเน็ต (`SandboxNetworkAccess`) การอ่านหรือเขียนนอกโฟลเดอร์ เขียน `.git` และ `dangerouslyDisableSandbox` ยังถูกบล็อกโดยไม่ถาม |

**ไฟล์ Office** (`experiments/office.mjs`, Node.js 22.24)

| ทดลอง | ผล |
|---|---|
| สร้าง `.docx`, `.xlsx`, `.pptx` ที่มีภาษาไทยและตาราง แบบตัดเน็ต | ผ่าน LibreOffice เปิดได้และตัวหนังสือครบ |
| สูตร Excel และแก้ไฟล์ Excel เดิม | ผ่าน คำนวณใหม่ถูก |
| รันใน sandbox ของ Claude โดยเปิดโฟลเดอร์เครื่องมือให้อ่านอย่างเดียว | สร้างได้ทั้งสามชนิด การเขียนลงโฟลเดอร์เครื่องมือถูกปฏิเสธ |

ยังไม่ได้ทดลอง:
- [ ] ทั้งหมดนี้บน macOS
- [ ] `WebFetch` ไปที่ `[::1]` ที่มี server จริง (เครื่องทดสอบไม่มี IPv6)
- [ ] ส่งอะไรให้ Anthropic ตอนตรวจชื่อเว็บ อ้างจากเอกสารเท่านั้น
- [ ] เปิดไฟล์ใน Word, Excel, PowerPoint หรือแอปของ Apple
- [ ] เครื่องมือ Office กับ Codex และ Gemini และ Node.js ที่ลงด้วย nvm

## ตัวดู PDF ใน WebKit (#39)

ทดลองเมื่อ 2027-01-01 บน macOS 27.3 (Build 26C62) ด้วย `WKWebView` จริงผ่าน `experiments/pdf-preview.mjs` เพื่อหาชุด CSP + `iframe sandbox` ที่เข้มที่สุดที่ยังแสดง PDF ได้โดยไม่เปิด script หรือเครือข่าย:

| ชุดที่ลอง | CSP | `sandbox` | แสดง PDF ใน WKWebView | `/canary` (อัตโนมัติ / OpenAction JS) |
|---|---|---|---|---|
| 1 | `default-src 'none'; frame-ancestors 'self'` | `""` | ไม่แสดง (ว่างเปล่า) | 0 |
| 2 | `default-src 'none'; object-src 'self'; frame-ancestors 'self'` | `""` | ไม่แสดง (ว่างเปล่า) | 0 |
| 3 | `default-src 'none'; frame-ancestors 'self'` | ไม่มี | **แสดงผลได้ (เข้มที่สุดที่ผ่าน)** | 0 (ไม่มี JS alert) |
| 4 | `default-src 'none'; object-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'` | ไม่มี | แสดงผลได้ (ผ่อนกว่าชุด 3) | 0 |
| 5 | `sandbox; default-src 'none'; frame-ancestors 'self'` | `""` | ไม่แสดง (ว่างเปล่า) | 0 |

เลือกใช้ **ชุด 3** (`Content-Security-Policy: default-src 'none'; frame-ancestors 'self'`, ไม่มีแอตทริบิวต์ `sandbox` บน iframe, ตรวจหัวไฟล์ `%PDF-`, และแสดงเฉพาะใน `Protheon.app` ที่ `decidePolicyFor` ปฏิเสธการนำทางออกจากกรอบย่อย) ส่วนการเลื่อนหน้า ซูม เลือกข้อความ และกดลิงก์ด้วยมือในหน้าต่าง `Protheon.app` อยู่ในรายการทดสอบของคนบน macOS

## ดูตัวอย่างไฟล์ Office (#82)

ทดลองเมื่อ 2027-01-01 บน macOS 27.3 (Build 26C62) ด้วยไฟล์ตัวอย่างภาษาไทยที่มีตาราง 2 ชีต และ 2 สไลด์ (`sample.docx`, `sample.xlsx`, `sample.pptx`):

| วิธีที่ลอง | คำสั่ง | เวลา | ผล |
|---|---|---|---|
| 1 (เลือกใช้) | `/usr/bin/qlmanage -p -o <dir> <file>` | 79–138 ms | **ผ่านทั้ง 3 ชนิด** ไม่เปิดหน้าต่าง ได้ `.qlpreview/Preview.html` ที่มีภาษาไทยครบ สำหรับ `.xlsx` Quick Look สร้างแท็บด้วย JS จึงรวม `Attachment*.html` ของแต่ละชีตกับ CSS/รูป (`data:`) เป็น HTML เดียวที่ไม่มี script |
| 2 | `/usr/bin/qlmanage -t -s 1600 -o <dir> <file>` | 214–376 ms | ผ่านแต่ได้เฉพาะภาพหน้าแรก จึงใช้วิธีที่ 1 |

## ทำสำเนาโฟลเดอร์สำหรับงานคู่ขนาน (#118)

วัดบน macOS 27.3 (APFS, `/System/Volumes/Data`), Node.js v26.12.0 ด้วย `node experiments/copy-bench.mjs` เมื่อ 2026-12-31:

| โฟลเดอร์ที่ลอง | วิธี (`cp -cR` / `cp -R`) | `canClone` | เวลา (ms) | ขนาดต้นฉบับ (KB) | พื้นที่เพิ่มจริง (KB) |
|---|---|---|---|---|---|
| ชุดจำลอง 10,000 ไฟล์ (`node_modules` ใน `/tmp`) | `cp -cR` | `false` (`ENOSYS` จาก `copyFileSync` + `COPYFILE_FICLONE_FORCE`) | 1,000 | 40,004 | 676 |
| โปรเจกต์จริงบนดิสก์เครื่องที่มี `node_modules` (`~/.gemini/config`) | `cp -cR` | `false` (`ENOSYS` จาก `copyFileSync` + `COPYFILE_FICLONE_FORCE`) | 85 | 10,912 | 356 |
| โปรเจกต์จริงใน Google Drive ที่มี `node_modules` (`samut`) | `cp -cR` | `false` (`ENOSYS` จาก `copyFileSync` + `COPYFILE_FICLONE_FORCE`) | 352 | 58,084 | 788 |

หมายเหตุ: `canClone` เป็น `false` เพราะ `fs.copyFileSync(..., constants.COPYFILE_FICLONE_FORCE)` ใน Node.js v26.12.0 บน macOS คืน `ENOSYS: function not implemented` ทั้งที่ระบบไฟล์เป็น APFS และ `libc.clonefile()` กับ `cp -c` สำเร็จ (`rc: 0`) ทั้งจาก `/tmp` และจากโฟลเดอร์ใน Google Drive ที่ซิงก์ไฟล์ลงเครื่องแล้ว
