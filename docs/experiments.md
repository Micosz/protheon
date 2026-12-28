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
| permission profile: ต่อเน็ตจากคำสั่ง | ถูกบล็อก |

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
- `git` ใช้ไม่ได้ในทันที เพราะอ่าน `~/.gitconfig` ไม่ได้

## Claude Code 2.1.337

ยังไม่ได้ผล: CLI ในเครื่องทดสอบยังไม่ได้ล็อกอิน ต้องทดลองเรื่องต่อไปนี้

- [ ] ใช้โควตาแพ็กเกจ ไม่ใช่ API หรือ usage credit
- [ ] กลับมาคุยต่อจากเดิม
- [ ] บล็อกการอ่านและเขียนนอกโฟลเดอร์ ทั้ง Bash และเครื่องมือไฟล์
- [ ] ไม่โหลด plugin, hook และ connector ส่วนตัว
- [ ] อ่านสถานะโควตาจากผลลัพธ์ได้

## ข้ามตัว

- [ ] ส่งบทสนทนาจาก Claude ไป Codex และกลับ
