# Goodnotes (local) — MCP connector for Claude

ให้ Claude อ่าน ค้นหา และดูโน้ตใน Goodnotes 6 บน Mac เครื่องนี้ได้ ไม่ต้องติดตั้งอะไรเพิ่ม (ใช้ Node ที่มากับ Claude Desktop)

## ติดตั้ง

**Claude Desktop:** ดับเบิลคลิก `goodnotes-local.mcpb` (หรือ Settings > Extensions > Install Extension แล้วเลือกไฟล์) จากนั้นเปิดใช้

**Claude Code:**
```
claude mcp add goodnotes -- node ~/Developer/goodnotes-mcp/server/index.js
```
(ต้องมี Node 22.5 ขึ้นไป)

ครั้งแรก macOS อาจถามว่า "Claude would like to access data from other apps" ให้กด Allow
ถ้าไม่ถาม แต่ `goodnotes_status` แจ้งว่าเปิดข้อมูลไม่ได้ ให้เพิ่ม Claude ใน System Settings > Privacy & Security > Full Disk Access แล้วเปิด Claude ใหม่

## ยืนยันบัญชีครั้งแรก

ครั้งแรกที่ Claude เรียกใช้ จะมีหน้าต่าง macOS ชื่อ **Goodnotes connector** ขึ้นมา แสดง Apple ID (iCloud) ที่ใช้ในเครื่อง, Goodnotes account ID, แพ็กเกจ และจำนวนสมุด
กด **Allow** เพื่ออนุญาต หรือ **Don't Allow** เพื่อปฏิเสธ (ถ้าไม่กดภายใน 50 วินาทีจะถือว่าไม่อนุญาต)
หน้าต่างนี้มาจาก macOS โดยตรง Claude จึงกดแทนไม่ได้ ระบบจะจำบัญชีที่อนุญาตไว้ที่ `~/Library/Application Support/goodnotes-mcp/approved-account.json`
ถ้า Goodnotes เปลี่ยนไปใช้บัญชีอื่น หน้าต่างจะขึ้นมาถามใหม่ ถ้าอยากให้ถามใหม่เอง สั่ง `goodnotes_account` พร้อม `reset: true`

## เครื่องมือ

| เครื่องมือ | ทำอะไร |
|---|---|
| `goodnotes_account` | ดูบัญชีที่อนุญาตไว้ หรือ reset เพื่อให้ถามใหม่ |
| `goodnotes_status` | เช็กว่าเข้าถึงข้อมูลได้ไหม เจอกี่สมุด |
| `list_folders`, `list_notebooks` | ดูโฟลเดอร์และสมุดทั้งหมด (ล่าสุดก่อน) |
| `get_notebook` | ดูหน้าในสมุดพร้อมตัวอย่างข้อความแต่ละหน้า |
| `read_page` | อ่านข้อความเต็มของหน้า: ลายมือ (ที่ Goodnotes แปลงไว้), text box, ข้อความ PDF |
| `read_notebook` | อ่านหลายหน้าพร้อมกัน สำหรับสรุปทั้งเล่ม |
| `search` | ค้นทุกสมุด: ชื่อ, ลายมือ, text box, PDF, outline |
| `get_page_image` | ดูรูปหน้า (thumbnail ที่ Goodnotes cache ไว้ มีลายมือด้วย) |
| `export_page_background` | บันทึกไฟล์ PDF/รูปต้นฉบับที่อยู่ใต้หน้า ไปที่ ~/Downloads/Goodnotes from Claude |
| `import_to_goodnotes` | นำ PDF/รูปเข้า Goodnotes เป็นสมุดใหม่ |

## ข้อจำกัด (สำคัญ)

- **แก้ไขสมุดเดิมไม่ได้** ลายเส้นเก็บในฐานข้อมูลภายในของ Goodnotes (RocksDB + CRDT) ที่ sync กับ iCloud การเขียนตรงเสี่ยงทำโน้ตเสียทุกอุปกรณ์ connector นี้จึงเปิดแบบอ่านอย่างเดียวเสมอ
  ทางที่ปลอดภัย: ให้ Claude สร้าง PDF (สรุป, แบบฝึก ฯลฯ) แล้ว `import_to_goodnotes` เป็นสมุดใหม่
- **ข้อความลายมือมาจากระบบจดจำของ Goodnotes** อาจผิดได้มาก โดยเฉพาะลายมือเร็วหรือภาษาไทย ใช้ `alternatives: true` หรือ `get_page_image` ช่วยตรวจ
- หน้าที่ยังไม่ถูก index จะไม่มีข้อความ (Goodnotes index เองเมื่อเปิดหน้านั้น)
- `get_page_image` มีภาพเฉพาะหน้าที่ Goodnotes เคยสร้าง thumbnail ไว้ ถ้าไม่มีให้เปิดหน้านั้นใน Goodnotes ครั้งหนึ่ง
- Export PDF ทั้งเล่มพร้อมลายมือยังต้องทำในแอป (Share > Export)
- ไฟล์ PDF บางไฟล์อาจยังอยู่บน iCloud ไม่ได้โหลดลงเครื่อง

## ตั้งค่าเพิ่ม (env)

- `GOODNOTES_LIBRARY` ตำแหน่งข้อมูล ค่าเริ่มต้น `~/Library/Containers/com.goodnotesapp.x/Data/Library`
- `GOODNOTES_EXPORT_DIR` โฟลเดอร์สำหรับ export
- `GOODNOTES_ROOT_FOLDER` id ของ root library ถ้าตรวจอัตโนมัติผิด

## สร้างไฟล์ .mcpb เอง

```
cd goodnotes-mcp
zip -r goodnotes-local.mcpb manifest.json server README.md
```

## แก้ปัญหา

- **"Request timed out" / server failed:** มักเกิดจาก macOS กำลังรอให้อนุญาตอ่านข้อมูลของ Goodnotes (หน้าต่างอาจซ่อนอยู่หลังหน้าต่างอื่น) ตั้งแต่ v0.2.0 server จะไม่ค้างแล้ว แต่จะตอบกลับว่าต้องกด Allow
  ถ้าไม่เห็นหน้าต่าง: System Settings > Privacy & Security > Full Disk Access > เปิด Claude แล้วปิด-เปิด Claude ใหม่
- **ดู log:** ติดตั้งผ่าน .mcpb จะเขียน log ไว้ที่ `~/Developer/goodnotes-mcp/debug.log` (ตั้งเองได้ด้วย env `GOODNOTES_MCP_LOG`) และ Claude Desktop เก็บ log ไว้ที่ `~/Library/Logs/Claude/mcp-server-Goodnotes (local).log`
- ถ้า Node ไม่มี `node:sqlite` server จะใช้ `/usr/bin/sqlite3` ของ macOS แทนโดยอัตโนมัติ
