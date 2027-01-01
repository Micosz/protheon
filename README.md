<h1 align="center">
<picture>
  <source media="(prefers-color-scheme: dark) and (prefers-reduced-motion: reduce)" srcset="docs/images/banner-dark.jpg">
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/banner-light.jpg">
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/banner-dark.webp">
  <img src="docs/images/banner-light.webp" width="100%" alt="Protheon">
</picture>
</h1>

**สมุดเล่มเดียวที่ Claude, Codex และ Gemini เขียนร่วมกัน** Protheon (โพรธีออน) เป็นแอปบน Mac ที่ให้คุณสลับ AI กลางแชตได้ โดยตัวที่มาใหม่อ่านบทสนทนาเดิมต่อได้เลย ใช้แพ็กเกจที่คุณมีอยู่แล้ว และประวัติแชตเก็บในเครื่องคุณ

[ติดตั้ง](#ติดตั้ง) · [ทำอะไรได้บ้าง](#ทำอะไรได้บ้าง) · [ความปลอดภัย](#ความปลอดภัย) · [สำหรับนักพัฒนา](#สำหรับนักพัฒนา)

_A local, single-user Mac app for switching between Claude Code, Codex and Gemini in one chat, with shared history. The interface is in English; this page is in Thai._

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/chat-dark.webp">
  <img src="docs/images/chat-light.webp" width="100%" alt="แชตที่ Claude ทำหน้าเมนูร้านกาแฟเสร็จ แล้ว Codex ตรวจงานและบอกสองจุดที่ควรแก้">
</picture>

## ติดตั้ง

ต้องมี macOS 13 ขึ้นไป, [Node.js](https://nodejs.org) 26 ขึ้นไป และ Command Line Tools ของ Apple (`xcode-select --install`)

**1. สร้างแอป**

```bash
git clone https://github.com/Micosz/samut.git
cd samut
npm run install-app
```

ได้ Protheon.app ใน Applications ไม่ต้องรัน `npm install` เพราะ Protheon ไม่ใช้ไลบรารีอื่นตอนทำงาน

**2. ติดตั้ง AI ที่จะใช้** ตัวเดียวก็พอ

| AI | บัญชีที่ใช้ | คำสั่งติดตั้ง |
|---|---|---|
| [Claude Code](https://code.claude.com/docs) | Claude แบบมีแพ็กเกจ | `curl -fsSL https://claude.ai/install.sh \| bash` |
| [Codex CLI](https://github.com/openai/codex) | ChatGPT แบบฟรีก็ได้ | `npm install -g @openai/codex` |
| Gemini ผ่าน [Antigravity CLI](https://antigravity.google/docs/cli/reference/) | Google | `curl -fsSL https://antigravity.google/cli/install.sh \| bash` |

**3. เปิด Protheon แล้วล็อกอิน** ด้านล่างของแถบซ้ายจะบอกคำสั่งล็อกอินของตัวที่ยังไม่พร้อม คัดลอกไปรันใน Terminal แล้วกด **Check again** ต้องใช้คำสั่งจากในแอป เพราะ Codex และ Gemini ล็อกอินแยกไว้สำหรับ Protheon

<details>
<summary><b>อัปเดต ใช้ในเบราว์เซอร์ และแก้ปัญหา</b></summary>

- **อัปเดต:** ปิด Protheon (⌘Q) รัน `git pull` แล้ว `npm run install-app` ในโฟลเดอร์ samut
- **เคยติดตั้งตอนที่ยังชื่อ Samut:** อัปเดตตามข้อบน ตัวติดตั้งจะเอา Samut.app ออกให้ แชตและการล็อกอินเดิมอยู่ครบ เพราะโฟลเดอร์ข้อมูลยังใช้ชื่อเดิม
- **ใช้ในเบราว์เซอร์แทนแอป:** รัน `npm start` ไม่ต้องมี Command Line Tools ถ้าปิดหน้าไปแล้ว กด Enter ใน Terminal เพื่อเปิดใหม่
- **ย้ายโฟลเดอร์ samut หรือเปลี่ยนรุ่น Node.js แล้วแอปไม่เปิด:** รัน `npm run install-app` อีกครั้ง เพราะแอปจำที่อยู่ของทั้งสองอย่างไว้
- **ขึ้นว่า `Port 4777 is in use` หรือ `Protheon is already open`:** มี Protheon เปิดอยู่แล้ว ปิดตัวเดิมก่อน
- **แอปหยุดเอง:** ดูสาเหตุที่ `~/Library/Logs/Protheon.log`

</details>

### ลองเล่นก่อนโดยไม่ต้องมีบัญชี

`npm run dev:fake` เปิด Protheon ในเบราว์เซอร์กับ AI จำลอง ไม่เสียโควตา ใส่คำเหล่านี้ในข้อความเพื่อจำลองเหตุการณ์: `[slow]` ทำงานนาน, `[edit]` แก้ไฟล์, `[fail]` ล้มเหลว, `[stubborn]` ไม่ยอมหยุดง่าย ๆ

## ทำอะไรได้บ้าง

### ให้ AI ช่วยกันทำงานในแชตเดียว

- **สลับได้ทุกข้อความ** เลือกรุ่นและระดับการคิดได้ บทสนทนาตามไปด้วย
- **ให้อีกตัวตรวจงาน** ผู้ตรวจอ่านไฟล์ได้แต่แก้ไม่ได้
- **ย้อนไฟล์กลับ** ไปก่อนงานนั้นได้ และเปลี่ยนใจได้อีกครั้ง
- **แก้ข้อความที่ส่งไปแล้ว** แล้วให้ตอบใหม่ ของเดิมยังเปิดอ่านได้ และเลือกย้อนไฟล์กลับไปก่อนข้อความนั้นได้
- **แตกแชต** จากคำตอบไหนก็ได้ เพื่อลองอีกแนวทางโดยแชตเดิมยังอยู่ครบ
- **เรียกสกิลด้วย `/`** ใช้สกิลและสกิลของปลั๊กอินจาก Claude Code ได้กับ AI ทุกตัว
- **แนบไฟล์และดูไฟล์งานข้างแชต** ทั้งข้อความ รูป และหน้า HTML ที่ AI ทำ (หน้า HTML ดูได้เฉพาะในแอป)

### ทำหลายงานพร้อมกัน

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/work-dark.webp">
  <img src="docs/images/work-light.webp" width="100%" alt="หน้า All work แบ่งแชตเป็นกำลังทำ ต้องไปดู และเสร็จแล้ว">
</picture>

- **All work** รวมทุกแชตว่าตัวไหนกำลังทำ ต้องไปดู หรือเสร็จแล้ว
- **เปิดสองแชตข้างกัน** กดปุ่มเปิดข้างกันที่แถวแชตในแถบซ้าย หรือเลือก **Open beside** ในเมนู `⋯` ของแชต ลากเส้นกลางหรือใช้ลูกศรซ้ายขวาเพื่อปรับความกว้างได้ และกดปิดฝั่งหนึ่งโดยงานที่กำลังทำยังเดินต่อ
- **โปรเจกต์** จัดแชตเป็นกลุ่ม ใช้โฟลเดอร์และคำสั่งประจำร่วมกันทั้งสามตัว ดึง GitHub repo และลิงก์ไฟล์ในเครื่องมาใช้ได้
- **รู้ก่อนโควตาหมด** มีคำเตือนเมื่อใช้ถึง 80% พร้อมปุ่มเปลี่ยนไปใช้ตัวอื่น และดูได้ว่าแต่ละแชตใช้ token ไปเท่าไร (Gemini ไม่บอกตัวเลขทั้งสองอย่าง)
- **แจ้งเตือนเมื่องานเสร็จ** ตอนที่คุณอยู่แอปอื่น ปิดหน้าต่างแล้วงานก็ยังทำต่อ จนกว่าจะกด ⌘Q
- **สำรองแชต** ไปโฟลเดอร์ในเครื่องหรือ Google Drive เพื่อย้ายไปใช้อีกเครื่อง (ใช้ได้ทีละเครื่อง)

### คีย์ลัด

| ปุ่ม | ทำอะไร | ปุ่ม | ทำอะไร |
|---|---|---|---|
| <kbd>⌘</kbd> <kbd>N</kbd> | แชตใหม่ | <kbd>⌘</kbd> <kbd>J</kbd> | ดูไฟล์งาน |
| <kbd>⌘</kbd> <kbd>O</kbd> | เลือกโฟลเดอร์งาน | <kbd>⌘</kbd> <kbd>\\</kbd> | ซ่อนหรือแสดงแถบซ้าย |
| <kbd>⌘</kbd> <kbd>K</kbd> | ค้นหาทุกแชต | <kbd>⌘</kbd> <kbd>,</kbd> | ตั้งค่า |
| <kbd>⌘</kbd> <kbd>F</kbd> | หาคำในแชตนี้ | <kbd>⌘</kbd> <kbd>Q</kbd> | หยุดงานและปิด |
| <kbd>⌘</kbd> <kbd>P</kbd> | พิมพ์หรือบันทึกแชตเป็น PDF | | |

ในเบราว์เซอร์ใช้ได้เฉพาะ ⌘K, ⌘F, ⌘J, ⌘P และ ⌘\\ ส่วนในแอปลากโฟลเดอร์ไปวางที่ไอคอนใน Dock เพื่อเริ่มแชตในโฟลเดอร์นั้นได้ด้วย

## สถานะ

Protheon ยังอยู่ระหว่างสร้าง เวอร์ชัน 1 (แชต) ใช้งานได้แล้ว เวอร์ชัน 2 จะให้ Claude วางแผน แบ่งงานให้ตัวอื่น แล้วตรวจผล ดูแผนที่ [Issues](https://github.com/Micosz/samut/issues)

| AI | ลองจริงแล้ว | ยังไม่ได้ลอง |
|---|---|---|
| Claude | แชตและโควตาในแอปบน Mac | ตอนโควตาหมด |
| Codex | คุยสลับกับ Claude จริง และ sandbox | ล็อกอินตามคำสั่งในแอป, ตอนโควตาหมด |
| Gemini | โปรแกรมจริงกับ API จำลอง | บัญชี Google จริง |

การใช้สองเครื่องผ่าน Google Drive และการกู้คืนแชตจริงจากไฟล์สำรองก็ยังไม่ได้ลอง รายการเต็มอยู่ใน [STATE.md](STATE.md)

## ทำงานอย่างไร

```mermaid
flowchart LR
  you["Protheon.app<br>หรือเบราว์เซอร์"] <--> server["Protheon<br>127.0.0.1"]
  server <--> book[("สมุดกลาง<br>SQLite")]
  server --> box
  subgraph box["sandbox"]
    agents["claude · codex · agy"]
  end
  box <--> work["โฟลเดอร์งาน"]
```

ทุกข้อความลงใน "สมุดกลาง" เมื่อเปลี่ยน AI Protheon จะส่งส่วนที่ตัวนั้นยังไม่เคยอ่านไปให้ด้วย

| ข้อมูล | เก็บที่ |
|---|---|
| ประวัติแชตและจุดย้อนกลับ | `~/Library/Application Support/Samut/` |
| ไฟล์งาน ถ้าไม่ได้เลือกโฟลเดอร์เอง | `~/Samut/` |
| ไฟล์สำรอง ถ้าไม่ได้เลือกโฟลเดอร์เอง | `~/Protheon Backups/` |

## ความปลอดภัย

- **AI ทำงานโดยไม่ถามก่อน** แต่ถูกจำกัดด้วย sandbox ให้อ่านและเขียนได้เฉพาะโฟลเดอร์งานกับไฟล์ระบบที่จำเป็น Protheon ทดสอบ sandbox ก่อนรับทุกข้อความ และปิดตัวที่ไม่ผ่าน
- **คำสั่งที่ AI รันออกเน็ตไม่ได้** จนกว่าคุณจะเปิด Internet ในแชตนั้น
- **Protheon ไม่อ่านและไม่เก็บรหัสผ่านหรือ token** โปรแกรมของแต่ละค่ายเป็นผู้เก็บเอง
- **ข้อความและไฟล์ที่ AI อ่านถูกส่งให้ผู้ให้บริการ AI** และไฟล์สำรองไม่ได้เข้ารหัส

sandbox ลดความเสี่ยงแต่ไม่รับประกัน อย่าเปิดโฟลเดอร์ที่ไม่ไว้ใจ อ่านกฎทั้งหมดและวิธีแจ้งช่องโหว่ที่ [SECURITY.md](SECURITY.md)

## สำหรับนักพัฒนา

```bash
npm ci --ignore-scripts   # เครื่องมือตรวจชนิดข้อมูล
npm run typecheck
npm test                  # ใช้ AI จำลอง ไม่ต้องมีบัญชี
```

เริ่มที่ [CONTRIBUTING.md](CONTRIBUTING.md) แล้วอ่าน [เอกสารออกแบบ](docs/design.md) ส่วน coding agent อ่าน [AGENTS.md](AGENTS.md)

| ที่ | เก็บอะไร |
|---|---|
| `src/` | server ฐานข้อมูล และตัวรันงาน (TypeScript) |
| `public/` | หน้าเว็บ (JavaScript ไม่มีขั้นตอน build) |
| `app/` | หน้าต่างแอป (Swift) และตัวสร้าง Protheon.app |
| `test/` | เทสต์และ AI จำลอง |
| `docs/` | เอกสารออกแบบ [ผลทดลอง](docs/experiments.md) และภาพในหน้านี้ |
| `experiments/` | สคริปต์ทดลองที่รันซ้ำได้ |

---

[MIT](LICENSE) · โปรเจกต์ส่วนตัว ไม่เกี่ยวข้องกับ Anthropic, OpenAI หรือ Google ผู้ใช้ต้องทำตามเงื่อนไขของแต่ละบริการเอง ภาพหน้าจอใช้ข้อมูลตัวอย่าง
