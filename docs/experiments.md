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

ข้อที่ต้องระวัง:
- ห้ามใส่ `--sandbox` คู่กับ profile เพราะจะกลับไปใช้ระบบเก่า
- permission profile ยังเป็น beta จึงต้องทดสอบ sandbox ซ้ำเมื่อ Codex เปลี่ยนเวอร์ชัน
- คำสั่งที่ถูกบล็อกบางคำสั่งไม่ปรากฏใน JSON log
- `git` อ่าน `~/.gitconfig` ไม่ได้ ใส่ `GIT_CONFIG_GLOBAL=/dev/null` แล้วใช้ได้
- เขียน temp folder ปกติไม่ได้ ต้องให้ `TMPDIR` ชี้ไปโฟลเดอร์ของงานนั้น

## Claude Code 2.1.337

ยังไม่ได้ผล: CLI ในเครื่องทดสอบยังไม่ได้ล็อกอิน ต้องทดลองเรื่องต่อไปนี้

- [ ] ใช้โควตาแพ็กเกจ ไม่ใช่ API หรือ usage credit
- [ ] กลับมาคุยต่อจากเดิม
- [ ] บล็อกการอ่านและเขียนนอกโฟลเดอร์ ทั้ง Bash และเครื่องมือไฟล์
- [ ] ไม่โหลด plugin, hook และ connector ส่วนตัว
- [ ] อ่านสถานะโควตาจากผลลัพธ์ได้

## จุดย้อนกลับ

`node experiments/snapshot.mjs` ผ่าน: ได้ไฟล์ที่ถูก `.gitignore`, ชื่อไฟล์ไทย, CRLF และไฟล์ใน repo ซ้อนกลับมาครบ และไม่เขียนทะลุ symlink ออกนอกโฟลเดอร์

## ข้ามตัว

- [x] Codex อ่านบันทึกจำลองที่ระบุว่ามาจาก Claude
- [ ] ส่งบทสนทนาจริงจาก Claude ไป Codex และกลับ
