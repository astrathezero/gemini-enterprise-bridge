# Media Gateway — คู่มือติดตั้ง ใช้งาน และ Prompt สำเร็จรูป

> คู่มือฉบับนี้เป็น **copy-paste-ready** สำหรับติดตั้งและใช้งาน **Media Gateway** บนเครื่องส่วนตัว
> หรือบน Linux Server ของตัวเอง อ่านจบเล่มเดียวติดตั้งได้ ไม่ต้องเปิดเอกสารอื่นประกอบ
> ทุกชื่อผู้ใช้ / path ในเอกสารเป็น placeholder (`<USER>`, `/path/to/...`) —
> ให้แทนค่าจริงของเครื่องตัวเองก่อนรันคำสั่งเสมอ **ห้ามนำ email หรือชื่อ profile จริงของใครไปใส่ในเอกสารที่แชร์ต่อ**

---

## ภาพรวม: Media Gateway ทำอะไรได้บ้าง

Media Gateway คือ local gateway แบบ **OpenAI-compatible API** ที่รวมความสามารถด้านภาพและวิดีโอ
จากหลายแหล่งไว้หลัง API เดียว (พอร์ต `8765`) แล้วเลือกเส้นทาง (route) ที่ถูกที่สุดและปลอดภัยที่สุดให้อัตโนมัติ:

| ความสามารถ | รายละเอียด |
| --- | --- |
| **Image Generation (1K / 2K)** | สร้างภาพผ่าน `POST /v1/images/generations` รองรับทั้งภาพร่าง 1K (ประหยัดเครดิต) และภาพจริง 2K (`2048x2048`) |
| **Image Editing** | แก้ไขภาพโดยแนบภาพอ้างอิงได้สูงสุด **14 ภาพ** ผ่าน `POST /v1/images/edits` แบบ `multipart/form-data` (โลโก้, ตัวละคร, ภาพบุคคล ฯลฯ) |
| **Video Generation (async)** | สร้างวิดีโอแบบไม่บล็อก ผ่าน `POST /v1/videos/generations` แล้ว poll สถานะด้วย `GET /v1/videos/:id` |
| **Smart Quota Router** | เลือกบัญชี/แหล่งสร้างภาพตามโควตาที่เหลือโดยอัตโนมัติ: **Google Flow แบบ Free → AI Plus/Pro → Gemini Web fallback → และ (ทางเลือก) Google Antigravity เฉพาะเมื่อโควตาเหลือ > 25%** |
| **Blocked paid overage** | บล็อกการใช้จ่ายเครดิตแบบ overage/เติมเงินอัตโนมัติโดยค่าเริ่มต้น — ไม่มีการกดซื้อเครดิตเองเด็ดขาด |
| **Auto Thai Text Guard** | ถ้า prompt เป็นภาษาไทย ระบบจะเติมเงื่อนไขการเขียนตัวหนังสือไทยในภาพให้อัตโนมัติ (ลดตัวอักษรเพี้ยน/แตก) |
| **PWA Media Quota Dashboard** | หน้า control panel ที่ `http://localhost:8765/` แท็บ **Media Quota** แสดงโควตาของทุก profile, ปุ่ม Login และปุ่ม sync |

### สถาปัตยกรรม

```text
                        ┌─────────────────────────────────────────────┐
  Client / AI Agent     │  Node.js Bridge                            │
  (curl, SDK, agent)    │  127.0.0.1:8765                            │
  ────────────────────► │  • OpenAI-compatible API (/v1/...)         │
                        │  • Smart Quota Router + quota ledger       │
                        │  • PWA dashboard (แท็บ Media Quota)        │
                        └──────────────┬──────────────────────────────┘
                                       │ HTTP (loopback only)
                                       │ BRIDGE_MEDIA_WORKER_URL
                        ┌──────────────▼──────────────────────────────┐
                        │  Python Patchright Media Worker            │
                        │  127.0.0.1:3199  (media_worker.py)         │
                        │  • ขับ Chromium ด้วยบัญชีที่ login ไว้      │
                        │  • สร้างภาพ / แก้ไขภาพ / สร้างวิดีโอ        │
                        └──────┬───────────────┬──────────────────┬───┘
                               │               │                  │
                    ┌──────────▼─────┐ ┌───────▼───────┐ ┌────────▼─────────────┐
                    │ Google Flow    │ │ Gemini Web    │ │ Google Antigravity   │
                    │ flow.google.com│ │ gemini.google │ │ (ทางเลือก, >25% เท่านั้น)│
                    │ Free → Plus/Pro│ │ .com/app      │ │                      │
                    └────────────────┘ └───────────────┘ └──────────────────────┘

  Chrome Extension (tab mode ปกติของ Gemini Bridge) ──► Bridge :8765
  (ใช้กับงาน chat / coding ไม่เกี่ยวกับ Media Gateway โดยตรง)
```

หลักการสำคัญที่ต้องจำ:

1. **Worker ฟังเฉพาะ `127.0.0.1:3199` เท่านั้น** (loopback) — ห้ามผูก `0.0.0.0` เด็ดขาด เพราะใครก็ตามที่ยิงเข้ามาได้จะสั่งให้ worker ใช้บัญชี Google ของคุณสร้างภาพ/วิดีโอได้ทันที
2. **Bridge ฟังที่ `:8765`** บนเครื่องเดียวกัน และไม่มี authentication จริง (รับ API key อะไรก็ได้ เช่น `not-needed`) — บน server ห้าม expose พอร์ตนี้ตรงสู่อินเทอร์เน็ต (ดูหัวข้อความปลอดภัยในบทที่ 2)
3. **Login หนึ่งครั้งต่อ profile** เก็บ session ไว้ในโฟลเดอร์ profile (`profiles/<profile_name>/` ในฝั่ง worker) แล้วใช้ซ้ำได้ ไม่ต้อง login ใหม่ทุกครั้งที่ restart

---

## ส่วนที่ 1 — การติดตั้งบนเครื่องส่วนตัว (Local Machine: macOS / Linux / Windows)

### ข้อกำหนดเบื้องต้น (Prerequisites)

| รายการ | เวอร์ชัน | หมายเหตุ |
| --- | --- | --- |
| Node.js | **>= 18** | ตรวจด้วย `node --version` |
| Python | **>= 3.11** | ตรวจด้วย `python3 --version` |
| Patchright + Chromium | ล่าสุด | ติดตั้งในขั้นตอนที่ 2 ด้วย `patchright install chromium` |
| Google Chrome (ทางเลือก) | — | ใช้เฉพาะโหมด tab ปกติของ Gemini Bridge ไม่จำเป็นสำหรับ Media Gateway อย่างเดียว |

โครงสร้างโฟลเดอร์ที่เอกสารนี้สมมติ (ปรับ path ให้ตรงเครื่องตัวเอง):

```text
/path/to/gemini-enterprise-bridge/     ← repo นี้ (Node Bridge)
/path/to/google_flow_video/            ← repo worker (Python media_worker.py)
```

### ขั้นตอนที่ 1 — Clone และติดตั้งฝั่ง Node

```bash
git clone <repo-url-node-bridge> /path/to/gemini-enterprise-bridge
cd /path/to/gemini-enterprise-bridge
npm install
```

### ขั้นตอนที่ 2 — Setup Python venv สำหรับ `google_flow_video`

```bash
# 1) สร้าง clone ของ repo worker (ถ้ายังไม่มี) แล้วเข้าโฟลเดอร์
git clone <repo-url-google-flow-video> /path/to/google_flow_video
cd /path/to/google_flow_video

# 2) สร้าง virtual environment
python3 -m venv .venv

# 3) เปิดใช้ venv แล้วติดตั้ง Patchright
source .venv/bin/activate
pip install --upgrade pip patchright

# 4) ดาวน์โหลด Chromium ที่ Patchright ใช้ขับ
patchright install chromium

# 5) ตรวจว่าไฟล์ worker มีอยู่จริง
ls scripts/media_worker.py
```

> บน Windows ให้ใช้ `.\.venv\Scripts\activate` แทน `source .venv/bin/activate`
> และ path ของตัว Python ใน venv จะเป็น `/path/to/google_flow_video/.venv/Scripts/python.exe`

ทดสอบ worker แบบไม่ต้องเปิด service เต็มรูปแบบ (กด `Ctrl+C` เพื่อออกหลังเห็นว่าเริ่มทำงาน):

```bash
/path/to/google_flow_video/.venv/bin/python \
  /path/to/google_flow_video/scripts/media_worker.py serve --help
```

### ขั้นตอนที่ 3 — ตั้งค่า Environment Variables

Bridge ใช้ตัวแปรหลัก 3 ตัวเพื่อชี้ไปยัง worker และรู้ที่ตั้งของฝั่ง Python:

| ตัวแปร | ค่าแนะนำ | ความหมาย |
| --- | --- | --- |
| `BRIDGE_MEDIA_WORKER_URL` | `http://127.0.0.1:3199` | ที่อยู่ของ media worker (loopback เท่านั้น) |
| `FLOW_VIDEO_DIR` | `/path/to/google_flow_video` | โฟลเดอร์ของ repo worker |
| `FLOW_VIDEO_PYTHON` | `/path/to/google_flow_video/.venv/bin/python` | Python ใน venv ที่ติดตั้ง Patchright ไว้ |

ตั้งค่าเฉพาะ session ปัจจุบัน (ทดสอบก่อน):

```bash
export BRIDGE_MEDIA_WORKER_URL=http://127.0.0.1:3199
export FLOW_VIDEO_DIR=/path/to/google_flow_video
export FLOW_VIDEO_PYTHON=/path/to/google_flow_video/.venv/bin/python
```

> Media Worker ถูกจัดการจาก repo คู่ `google_flow_video` เท่านั้น (`npm run service:status`,
> `npm run service:restart`, `npm run service:logs`) — ไม่ได้เริ่มจาก repo นี้ หากต้องใช้ที่อยู่หรือ
> path อื่น ให้Override ผ่าน environment variables แทน เช่น:
>
> ```bash
> export BRIDGE_MEDIA_WORKER_URL=http://127.0.0.1:3199
> export FLOW_VIDEO_DIR=/path/to/google_flow_video
> export FLOW_VIDEO_PYTHON=/path/to/google_flow_video/.venv/bin/python
> ```

### ขั้นตอนที่ 4 — เริ่ม Worker และ Bridge

เปิด **2 terminal แยกกัน** (หรือใช้ service อัตโนมัติในขั้นตอนที่ 6):

```bash
# Terminal ที่ 1 — Media Worker (Python, พอร์ต 3199) จัดการจาก repo คู่ google_flow_video เท่านั้น
cd /path/to/google_flow_video
npm run service:status
npm run service:restart   # ถ้ายังไม่ได้เริ่ม worker
# ตรวจสุขภาพ worker:
curl -s http://127.0.0.1:3199/health
```

```bash
# Terminal ที่ 2 — Node Bridge (พอร์ต 8765)
cd /path/to/gemini-enterprise-bridge
export BRIDGE_MEDIA_WORKER_URL=http://127.0.0.1:3199
node cli.js --port 8765

# ตรวจสุขภาพ bridge (เปิด terminal ที่ 3 หรือใช้หน้าต่างเดิม):
curl -s http://127.0.0.1:8765/health
curl -s http://127.0.0.1:8765/v1/media/quota
```

ถ้า bridge ตอบและ worker ตอบ แปลว่าติดตั้งพื้นฐานสำเร็จ — ขั้นตอนถัดไปคือ login บัญชี Google ให้แต่ละ profile
(ถ้า worker ไม่ได้ทำงาน bridge ยังตอบ chat บน 8765 ได้ตามปกติ และ media จะตอบ `worker_unavailable`)

### ขั้นตอนที่ 5 — Login Google Profiles และ Sync Quota

Media Gateway แยก session ต่อ **profile** (โฟลเดอร์ `profiles/<profile_name>/` ใต้ repo worker)
แต่ละ profile เปิด browser แบบ headed (มองเห็นหน้าต่าง) ให้คุณ login เองด้วยมือ:

```bash
cd /path/to/gemini-enterprise-bridge
# ชื่อ profile เป็นชื่อที่คุณกำหนดเอง เช่น <profile_name> — ห้ามใช้ชื่อจริง/อีเมลในเอกสารที่แชร์
node cli.js --media-login --profile <profile_name>
```

คำสั่งด้านบน (ผ่าน bridge) จะสั่ง worker ให้เปิด Chromium ขึ้นมา ให้ทำตามลำดับนี้ในหน้าต่างที่เปิด:

1. ไปที่ **`https://flow.google.com`** แล้ว login บัญชี Google ที่ต้องการใช้กับ Flow
2. ไปที่ **`https://gemini.google.com/app`** แล้ว login บัญชีเดียวกัน (จำเป็น เพื่อที่ Gemini Web fallback จะใช้งานได้)
3. รอให้ทั้งสองหน้าโหลดเสร็จและเห็นหน้าจอหลัก แล้ว **ปิดหน้าต่าง browser ตามปกติ** (อย่า kill กระบวนการ) เพื่อให้ session ถูกบันทึกเข้า profile

> สร้าง profile ได้หลายอัน (เช่น บัญชี Free แยกจากบัญชีแบบเสียเงิน) ด้วยวิธีเดียวกัน:
> `node cli.js --media-login --profile <profile_name_2>` ระบบจะ route ไป profile ที่โควตาเหลือก่อนเอง

login เสร็จแล้ว sync โควตาทันทีและตรวจผล:

```bash
# สั่ง probe/sync โควตาของทุก profile ผ่าน worker
curl -s -X POST http://127.0.0.1:8765/v1/media/probe

# ดูโควตาปัจจุบัน
curl -s http://127.0.0.1:8765/v1/media/quota
node cli.js --media-quota
```

เปิด PWA Dashboard ที่ **`http://localhost:8765/`** แล้วเข้าแท็บ **Media Quota**
เพื่อดูโควตาของแต่ละ profile แบบเห็นภาพ กดปุ่ม Login/Sync จากหน้าเว็บได้เช่นกัน
(ปุ่ม Login ใน PWA ทำหน้าที่เดียวกับ `--media-login` ด้านบน)

### ขั้นตอนที่ 6 — Auto-start บน macOS ด้วย LaunchAgents

เพื่อให้ Bridge (8765), Media Worker (3199) และงาน refresh session รายวัน
ทำงานเองหลัง login เครื่อง ให้สร้างไฟล์ plist 3 ไฟล์ต่อไปนี้
**แทน placeholder `/path/to/...` และ `__USER__` (ใน log path ของ plist) ด้วยค่าจริงของเครื่องคุณก่อน**
(launchd ต้องการ absolute path ห้ามใช้ `~`)

#### 6.1 `~/Library/LaunchAgents/com.gemini-bridge.plist` (พอร์ต 8765)

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.gemini-bridge</string>
    <key>ProgramArguments</key>
    <array>
        <string>/path/to/node</string>
        <string>/path/to/gemini-enterprise-bridge/cli.js</string>
        <string>--port</string>
        <string>8765</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>BRIDGE_MEDIA_WORKER_URL</key>
        <string>http://127.0.0.1:3199</string>
        <key>FLOW_VIDEO_DIR</key>
        <string>/path/to/google_flow_video</string>
        <key>FLOW_VIDEO_PYTHON</key>
        <string>/path/to/google_flow_video/.venv/bin/python</string>
    </dict>
    <key>WorkingDirectory</key>
    <string>/path/to/gemini-enterprise-bridge</string>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>/Users/__USER__/Library/Logs/gemini-bridge/bridge.log</string>
    <key>StandardErrorPath</key>
    <string>/Users/__USER__/Library/Logs/gemini-bridge/bridge.err.log</string>
</dict>
</plist>
```

หา path ของ `node` ด้วย `command -v node` แล้วใส่แทน `/path/to/node`

#### 6.2 `~/Library/LaunchAgents/com.gemini-bridge.media-worker.plist` (พอร์ต 3199)

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.gemini-bridge.media-worker</string>
    <key>ProgramArguments</key>
    <array>
        <string>/path/to/google_flow_video/.venv/bin/python</string>
        <string>/path/to/google_flow_video/scripts/media_worker.py</string>
        <string>serve</string>
        <string>--host</string>
        <string>127.0.0.1</string>
        <string>--port</string>
        <string>3199</string>
    </array>
    <key>WorkingDirectory</key>
    <string>/path/to/google_flow_video</string>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>/Users/__USER__/Library/Logs/gemini-bridge/media-worker.log</string>
    <key>StandardErrorPath</key>
    <string>/Users/__USER__/Library/Logs/gemini-bridge/media-worker.err.log</string>
</dict>
</plist>
```

#### 6.3 `~/Library/LaunchAgents/com.googleflow.keepalive.plist` (refresh session ทุกวัน 09:00)

งานนี้เปิด session ของทุก profile ตามกำหนดเวลา เพื่อไม่ให้ session หมดอายุเงียบ ๆ ระหว่างไม่ได้ใช้งาน

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.googleflow.keepalive</string>
    <key>ProgramArguments</key>
    <array>
        <string>/path/to/google_flow_video/.venv/bin/python</string>
        <string>/path/to/google_flow_video/scripts/refresh_sessions.py</string>
    </array>
    <key>WorkingDirectory</key>
    <string>/path/to/google_flow_video</string>
    <key>StartCalendarInterval</key>
    <dict>
        <key>Hour</key>
        <integer>9</integer>
        <key>Minute</key>
        <integer>0</integer>
    </dict>
    <key>StandardOutPath</key>
    <string>/Users/__USER__/Library/Logs/gemini-bridge/keepalive.log</string>
    <key>StandardErrorPath</key>
    <string>/Users/__USER__/Library/Logs/gemini-bridge/keepalive.err.log</string>
</dict>
</plist>
```

#### 6.4 โหลด / รีสตาร์ท / ถอดออก

สร้างโฟลเดอร์ log ก่อน แล้วค่อยโหลด service ทั้งสามตัว:

```bash
mkdir -p ~/Library/Logs/gemini-bridge ~/Library/LaunchAgents

# โหลดครั้งแรก (bootstrap)
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.gemini-bridge.media-worker.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.gemini-bridge.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.googleflow.keepalive.plist

# รีสตาร์ททันที (เช่น หลังแก้ plist หรือแก้โค้ด)
launchctl kickstart -k gui/$(id -u)/com.gemini-bridge.media-worker
launchctl kickstart -k gui/$(id -u)/com.gemini-bridge

# ถอดออก (หยุดและเอา service ออกจาก launchd)
launchctl bootout gui/$(id -u)/com.gemini-bridge
launchctl bootout gui/$(id -u)/com.gemini-bridge.media-worker
launchctl bootout gui/$(id -u)/com.googleflow.keepalive

# ตรวจสถานะและดู log
launchctl print gui/$(id -u)/com.gemini-bridge | head -n 30
tail -f ~/Library/Logs/gemini-bridge/bridge.err.log
```

> **ข้อควรระวังบน macOS:** ถ้า repo อยู่ใน OneDrive / iCloud Drive / Desktop / Documents
> ครั้งแรกที่ service เริ่มอาจติดหน้าต่างอนุญาตให้ `node`/Python เข้าถึงโฟลเดอร์นั้น
> ให้ตอบอนุญาตก่อน service จะขึ้น ไม่อย่างนั้น log จะว่างและ health check จะ timeout

**บน Linux เครื่องส่วนตัว** ให้ใช้ systemd แบบเดียวกับบทที่ 2 (ส่วน Windows ให้ใช้
Scheduled Task เปิดเครื่อง/login แล้วรันคำสั่งเดียวกับขั้นตอนที่ 4 ผ่านไฟล์ `.bat`/PowerShell
ตั้งค่า environment variables ข้างต้นก่อนรัน — โครงสร้างเหมือนกัน)

---

## ส่วนที่ 2 — การติดตั้งบนเครื่อง Server (Linux VPS — Ubuntu / Debian)

> บทนี้สมมติเป็น Ubuntu/Debian แบบ headless (ไม่มีหน้าจอ) และมีสิทธิ์ `sudo`
> แทนค่า `<USER>`, `/path/to/...` และชื่อโฮสต์ตัวอย่างด้วยค่าจริงของ server คุณ

### 2.1 ติดตั้ง System Dependencies สำหรับ Chromium / Patchright

Patchright ขับ Chromium จริง จึงต้องการไลบรารีระบบของ Ubuntu/Debian เพิ่มเติม:

```bash
sudo apt-get update
sudo apt-get install -y \
  git curl ca-certificates \
  libnss3 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 \
  libxkbcommon-x11-0 libxcomposite1 libxdamage1 libxfixes3 \
  libxrandr2 libgbm1 libasound2 libpango-1.0-0 libcairo2 \
  xvfb x11vnc fonts-noto fonts-noto-cjk
```

ติดตั้ง Node.js >= 18, Python >= 3.11 และ deps ของ Patchright:

```bash
# Node 20 LTS ผ่าน NodeSource (ปรับช่องทางตามความถนัดของคุณได้)
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs python3 python3-venv

# Clone ทั้งสอง repo แล้วติดตั้งฝั่ง Node
git clone <repo-url-node-bridge> /path/to/gemini-enterprise-bridge
cd /path/to/gemini-enterprise-bridge && npm install

# ฝั่ง Python worker + venv + Chromium
git clone <repo-url-google-flow-video> /path/to/google_flow_video
cd /path/to/google_flow_video
python3 -m venv .venv
. .venv/bin/activate
pip install --upgrade pip patchright

# ติดตั้งไลบรารีระบบของ Chromium ให้ครบในคำสั่งเดียวของ Patchright
patchright install-deps chromium
patchright install chromium
# (ทางเลือกฝั่ง Node) npx patchright install-deps chromium
```

### 2.2 สร้าง systemd Service Templates

สร้างไฟล์ 2 ไฟล์ด้านล่าง (worker ก่อน bridge เพราะ bridge พึ่ง worker)
แทน `/path/to/...` และ `<USER>` ด้วยค่าจริงบน server

#### `/etc/systemd/system/gemini-media-worker.service`

```ini
[Unit]
Description=Gemini Media Worker (Patchright, loopback only)
After=network.target

[Service]
Type=simple
User=<USER>
WorkingDirectory=/path/to/google_flow_video
ExecStart=/path/to/google_flow_video/.venv/bin/python /path/to/google_flow_video/scripts/media_worker.py serve --host 127.0.0.1 --port 3199
# Worker ผูกเฉพาะ 127.0.0.1:3199 เสมอ — ห้ามเปลี่ยนเป็น 0.0.0.0
Restart=on-failure
RestartSec=5
Environment=PYTHONUNBUFFERED=1

[Install]
WantedBy=multi-user.target
```

#### `/etc/systemd/system/gemini-bridge.service`

```ini
[Unit]
Description=Gemini Bridge + Media Gateway (Node.js, port 8765)
After=network.target gemini-media-worker.service
Requires=gemini-media-worker.service

[Service]
Type=simple
User=<USER>
WorkingDirectory=/path/to/gemini-enterprise-bridge
ExecStart=/usr/bin/node /path/to/gemini-enterprise-bridge/cli.js --port 8765
Restart=on-failure
RestartSec=5
Environment=BRIDGE_MEDIA_WORKER_URL=http://127.0.0.1:3199
Environment=FLOW_VIDEO_DIR=/path/to/google_flow_video
Environment=FLOW_VIDEO_PYTHON=/path/to/google_flow_video/.venv/bin/python
Environment=PYTHONUNBUFFERED=1

[Install]
WantedBy=multi-user.target
```

เปิดใช้งานและเริ่มบริการ:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now gemini-media-worker.service
sudo systemctl enable --now gemini-bridge.service

# ตรวจสถานะ + ดู log
sudo systemctl status gemini-media-worker gemini-bridge
journalctl -u gemini-media-worker -f
journalctl -u gemini-bridge -f
```

ตรวจสุขภาพจากบน server เอง (ต้องตอบทั้งสองจุด):

```bash
curl -s http://127.0.0.1:3199/health    # worker
curl -s http://127.0.0.1:8765/health    # bridge
curl -s http://127.0.0.1:8765/v1/media/quota
```

### 2.3 การ Login Google ครั้งแรกบน Headless Server

Google login ต้องเห็นหน้าจอและโต้ตอบด้วยมือ จึงมี 2 วิธี:

#### วิธี A (แนะนำ) — Login บนเครื่องส่วนตัวแล้ว sync โฟลเดอร์ profile ขึ้น server

1. บนเครื่องส่วนตัวของคุณ ทำตาม **ส่วนที่ 1 ขั้นตอนที่ 5** (`--media-login`) ให้เสร็จสำหรับทุก profile ที่ต้องการใช้
2. ส่งโฟลเดอร์ profile (`profiles/<profile_name>/` ใต้ repo worker) ขึ้น server ด้วย `rsync` ผ่าน SSH:

   ```bash
   # รันบนเครื่องส่วนตัว — <server> คือโฮสต์/ไอพีของ VPS
   rsync -avz --delete \
     /path/to/google_flow_video/profiles/<profile_name>/ \
     <USER>@<server>:/path/to/google_flow_video/profiles/<profile_name>/
   ```

   ทำซ้ำทีละ profile แล้วบน server รีสตาร์ท worker เพื่อให้โหลด session ใหม่:

   ```bash
   sudo systemctl restart gemini-media-worker
   curl -s -X POST http://127.0.0.1:8765/v1/media/probe
   ```

3. ไฟล์ในโฟลเดอร์ profile คือ session ที่ login แล้ว — **ถือเป็นความลับระดับรหัสผ่าน**
   อย่า commit ลง git, อย่าแชร์ และเก็บสิทธิ์โฟลเดอร์ให้เฉพาะผู้ใช้ service (`chmod 700`)

#### วิธี B — Login บน server ด้วย Xvfb + VNC / SSH Tunnel

เหมาะเมื่อไม่มีเครื่องส่วนตัวให้ login แทน:

```bash
# บน server: เริ่ม virtual display แล้วรัน login ผ่าน worker แบบ headed ในจอนั้น
Xvfb :99 -screen 0 1280x800x24 &
export DISPLAY=:99
cd /path/to/gemini-enterprise-bridge
node cli.js --media-login --profile <profile_name>
```

แล้วเปิดจอนั้นจากเครื่องส่วนตัวของคุณผ่าน VNC ภายใต้ SSH tunnel เท่านั้น
(ห้ามเปิดพอร์ต VNC สู่สาธารณะ):

```bash
# จากเครื่องส่วนตัว — forward ทั้ง VNC และ Bridge ผ่าน SSH
ssh -L 5900:127.0.0.1:5900 -L 8765:127.0.0.1:8765 <USER>@<server>

# จากนั้นเปิด VNC viewer ไปที่ 127.0.0.1:5900 แล้ว login ที่ flow.google.com
# และ gemini.google.com/app ใน Chromium บน server ให้เสร็จ แล้วปิดหน้าต่างตามปกติ
```

### 2.4 Security & Safety Checklist สำหรับ Server

- [ ] **Worker ผูก loopback เท่านั้น:** `media_worker.py serve --host 127.0.0.1 --port 3199`
      — ห้ามใช้ `0.0.0.0` ไม่ว่าเหตุผลใด ตรวจได้ด้วย `ss -tlnp | grep 3199` (ต้องเห็น `127.0.0.1:3199`)
- [ ] **พอร์ต 8765 ห้ามเปิดตรงสู่อินเทอร์เน็ต:** เข้าถึงผ่านทางใดทางหนึ่งเท่านั้น —
      **Tailscale / WireGuard VPN**, **SSH tunnel** (`ssh -L 8765:127.0.0.1:8765 <USER>@<server>`)
      หรือ reverse proxy ที่มี authentication จริง
      ค่าเริ่มต้น `BRIDGE_HOST=127.0.0.1` รับเฉพาะในเครื่อง (SSH tunnel ใช้ได้เลย)
      ถ้าเข้าผ่าน VPN หรือ reverse proxy ให้ตั้ง `BRIDGE_HOST=0.0.0.0` แล้วปิดพอร์ต 8765 จากภายนอกด้วย firewall
- [ ] **Paid overage ถูกบล็อกโดยค่าเริ่มต้น:** ห้ามเปิด auto-top-up / การใช้เครดิตแบบเติมเงินเองเด็ดขาด
      โควตาฟรีและแผน Plus/Pro หมดแล้วระบบต้องหยุดและรายงาน ไม่ใช่แอบจ่ายเงินต่อ
- [ ] **โฟลเดอร์ `profiles/` คือความลับ:** สิทธิ์ `700`, ไม่ commit ลง git, ไม่แชร์ผ่านลิงก์สาธารณะ
- [ ] **อัปเดตระบบสม่ำเสมอ:** `sudo apt-get update && sudo apt-get upgrade` และอัปเดต
      `patchright`/Chromium เป็นระยะ (เวอร์ชันเก่ามักพังกับหน้าเว็บที่เปลี่ยนบ่อย)
- [ ] **ตั้ง firewall พื้นฐาน:** เปิดเฉพาะพอร์ตที่จำเป็น (เช่น `22` สำหรับ SSH) ที่เหลือปิดไว้

---

## ส่วนที่ 3 — คู่มือการใช้งาน API & CLI (Quick Reference)

ทุกตัวอย่างด้านล่างสมมติว่า bridge รันอยู่ที่ `http://127.0.0.1:8765`
และ worker รันอยู่ที่ `http://127.0.0.1:3199` บนเครื่องเดียวกัน

### 3.1 Model Routing Cheat Sheet

| Model ID | เส้นทางจริง | หมายเหตุ |
| --- | --- | --- |
| `auto` | Free Flow → Paid Flow (Plus/Pro) → Gemini Web → Antigravity (>25%) | เลือกเส้นทางถูกสุดอัตโนมัติ เหมาะเป็นค่าเริ่มต้น |
| `flow/nano-banana-3-1k` | Flow 1K: Free ก่อน → Paid Flow → Gemini Web → Antigravity | **ภาพร่าง/งานเร็ว** ใช้เครดิตน้อยที่สุด |
| `flow/nano-banana-3-2k` | Flow 2K แท้บนแผน AI Plus/Pro/Ultra | ไฟล์ JPEG ขนาดจริง `2048x2048`, ใช้ **0 video credits**, **ไม่แตะ profile Free เลย** — ใช้เมื่อต้องการภาพใหญ่ขั้นสุดท้าย |
| `gemini-web/nano-banana-3` | Gemini Web (โหมด Auto/Fast ใช้ compute ต่ำ) | Fallback ราคาถูก ผลลัพธ์มักเป็น PNG `864x1152` |
| `antigravity/nano-banana-pro` | Google Antigravity | ใช้เฉพาะเมื่อโควตา Antigravity เหลือ **> 25%** เท่านั้น เป็น fallback สุดท้าย |
| `flow/omni-flash-1.2` | Flow (async video) | สร้างวิดีโอผ่าน `/v1/videos/generations` แล้ว poll `/v1/videos/:id` |
| `flow/veo-3.1-lite` | Flow (async video) | เช่นเดียวกับข้างบน คุณภาพ/ความยาวต่างกันตามโมเดล |

กฎจำง่าย: **งานร่างใช้ 1K (`flow/nano-banana-3-1k`) / งานส่งจริง 2K ใช้ `flow/nano-banana-3-2k` เสมอ**

### 3.2 ตรวจและ Sync Quota

```bash
# ดูโควตาปัจจุบันทุก profile (API)
curl -s http://127.0.0.1:8765/v1/media/quota

# ดูโควตาแบบ CLI (พิมพ์ JSON แล้วออกจากโปรแกรม)
cd /path/to/gemini-enterprise-bridge
node cli.js --media-quota

# บังคับ probe/sync โควตาจาก Google ทุก profile ใหม่
curl -s -X POST http://127.0.0.1:8765/v1/media/probe
```

### 3.3 สร้างภาพ 1K และ 2K (`POST /v1/images/generations`)

ภาพร่าง 1K (ประหยัดเครดิต เหมาะกับ draft หลาย ๆ แบบ):

```bash
curl -s http://127.0.0.1:8765/v1/images/generations \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer not-needed" \
  -d '{
    "model": "flow/nano-banana-3-1k",
    "prompt": "ภาพประกอบบทความ: ภูเขาเหนือทะเลหมอกยามเช้า สไตล์ภาพวาดดิจิทัลอบอุ่น",
    "size": "1024x1024",
    "response_format": "b64_json"
  }'
```

ภาพจริง 2K งานส่งมอบ (`2048x2048` JPEG จาก Flow แผน Plus/Pro/Ultra):

```bash
curl -s http://127.0.0.1:8765/v1/images/generations \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer not-needed" \
  -d '{
    "model": "flow/nano-banana-3-2k",
    "prompt": "ภาพปกบทความขนาดใหญ่ รายละเอียดสูง แสงธรรมชาติ",
    "size": "2048x2048",
    "response_format": "url"
  }'
```

ไม่ระบุ model ก็ได้ — ค่าเริ่มต้นคือเส้นทาง `auto` / `image-auto` ที่เลือกโควตาถูกสุดให้เอง

### 3.4 แก้ไขภาพ / แนบภาพอ้างอิง (`POST /v1/images/edits`, multipart)

ใช้เมื่อคำสั่งมีภาพแนบ (โลโก้, ภาพบุคคล, ภาพสินค้า ฯลฯ) แนบได้หลายไฟล์
ด้วยฟิลด์ `image` ซ้ำ ๆ สูงสุด 14 ภาพตามข้อจำกัดของปลายทาง:

```bash
curl -s http://127.0.0.1:8765/v1/images/edits \
  -H "Authorization: Bearer not-needed" \
  -F "model=flow/nano-banana-3-1k" \
  -F "prompt=นำโลโก้จากภาพแรกไปวางบนภาพสินค้าในภาพที่สอง แสงและเงาให้กลมกลืนกับภาพ" \
  -F "image=@/path/to/logo.png" \
  -F "image=@/path/to/product.jpg" \
  -F "response_format=b64_json"
```

### 3.5 สร้างวิดีโอแบบ Async (`POST /v1/videos/generations` → `GET /v1/videos/:id`)

วิดีโอใช้เวลา จึงคืน `202` พร้อม job id ทันที แล้วค่อย poll จนเสร็จ:

```bash
# 1) สั่งสร้างวิดีโอ
curl -s http://127.0.0.1:8765/v1/videos/generations \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer not-needed" \
  -d '{
    "model": "flow/omni-flash-1.2",
    "prompt": "คลิปสั้น: ทะเลตอนเช้า คลื่นซัดเข้าหาด แสงแดดอ่อน"
  }'
# ตอบกลับประมาณ: { "id": "<job_id>", "status": "queued" }

# 2) Poll ทุก ~10 วินาทีจน status เป็น completed / เสร็จสิ้น
curl -s http://127.0.0.1:8765/v1/videos/<job_id>
```

เมื่อ `status` เป็น `failed` ให้ดู `error.code` ก่อนตัดสินใจ:

| `error.code` | ความหมาย | ส่งซ้ำได้ไหม |
|---|---|---|
| `unusual_activity` | Google ปฏิเสธว่าเป็นการใช้งานผิดปกติ ไม่มีคลิปและไม่หักเครดิต | **ห้าม** — ทำเองในหน้า Flow |
| `video_on_hold` | พักวิดีโอทุกบัญชี 24 ชม. หลังถูกปฏิเสธ ระบุบัญชีอื่นมาก็ไม่ส่ง | รอถึงเวลาใน `error.message` |
| `generation_refused` | Google ปฏิเสธเพราะเหตุอื่น (ดูรหัสใน `message`) | แก้ prompt/ภาพก่อน |
| `download_failed` | Google รับงานแล้วแต่โหลดคลิปไม่สำเร็จ | **ห้าม** — เปิด `error.project_url` ไปโหลด |
| `submit_unconfirmed` | กดสร้างแล้วแต่ไม่ได้คำตอบชัดเจน | เปิด `error.project_url` ดูก่อน |
| `gateway_restarted` | gateway รีสตาร์ตระหว่างทำ | เปิด Flow ดูก่อน |
| `tunnel_down` | proxy ของบัญชีไม่ตอบ ยังไม่ได้ส่งอะไร | ได้ เมื่อ tunnel กลับมา |
| `flow_busy` | สคริปต์อื่นในเครื่อง (เช่น `flow_by_hand.py`) ใช้ Flow อยู่นานเกิน 5 นาที ยังไม่ได้ส่งอะไร (ภาพก็เจอรหัสนี้ได้) | ได้ เมื่อสคริปต์นั้นจบ |

- ทุกงานที่เปิด Flow (ภาพ วิดีโอ และ probe) ใช้คิวเดียวกัน ทำทีละงานรวมทุกบัญชี วิดีโอที่รออยู่ขึ้น `queued` **ห้ามส่งซ้ำ** ส่วนภาพจะค้าง request ไว้จนถึงคิว ให้ตั้ง timeout ฝั่ง client อย่างน้อย 20 นาที (ถ้า client ตัดสายระหว่างรอ ระบบจะข้ามงานนั้น)
- worker มีล็อก Flow กลางอีกชั้น (`flow_lock`) งาน keepalive และสคริปต์ที่รันเองจึงรอคิวเดียวกับ gateway ยกเว้นหน้าต่าง login
- ภาพ: ใช้ทีละบัญชีจนโควตาหมดก่อนเปลี่ยน โดยใช้บัญชี Free ก่อน
- วิดีโอ: ถ้าไม่ระบุ `profile` ระบบใช้บัญชีที่เหลือเครดิตน้อยที่สุดแต่ยังพอก่อน เพื่อใช้ให้หมดทีละบัญชี
- ถ้า Google ปฏิเสธสคริปต์ ให้คนกดสร้างเองใน Chrome: `python3 scripts/flow_by_hand.py <storyboard.json> [shot_id]` (อยู่ในโปรเจกต์ google_flow_video) ช่วยเตรียมภาพกับ prompt แล้วตรวจและเก็บคลิปให้
- `duration` มีผลกับ Omni เท่านั้น ส่วน Veo 3.1 Lite ในหน้า Flow ไม่มีให้เลือก ได้ 8 วินาทีเสมอ (`duration` ในผลลัพธ์คือความยาวจริง)
- งานและไฟล์วิดีโอเก็บใน `media-video-jobs.json` ข้าง `media-quota.json` จึงยังอยู่หลังรีสตาร์ต

### 3.6 คำสั่ง CLI ที่ใช้บ่อย

```bash
# Login profile ใหม่ (เปิดหน้าต่าง browser ให้ login ด้วยมือ)
node cli.js --media-login --profile <profile_name>

# พิมพ์โควตา media ปัจจุบันเป็น JSON แล้วออก
node cli.js --media-quota

# ออกจากโปรแกรม worker ที่ค้างอยู่ (เมื่อ login แล้วแต่หน้าต่างไม่ยอมปิด)
# — ปิดหน้าต่าง browser ตามปกติก่อนเสมอ การ kill ตรง ๆ อาจทำให้ session ไม่ถูกบันทึก
```

---

## ส่วนที่ 4 — ชุด Prompt สำเร็จรูปสำหรับสั่ง AI Agent (Copy-Paste Prompts)

คัดลอก prompt ด้านล่างไปวางให้ AI coding assistant ที่คุณใช้ได้เลย
(แทน `<...>` ด้วยค่าจริงของเครื่อง/บัญชีคุณ — ห้ามใส่รหัสผ่านหรืออีเมลจริงลงใน prompt ที่แชร์ต่อ)

### Prompt A — สั่ง AI ติดตั้งบนเครื่องส่วนตัว (macOS / Linux / Windows)

```text
จงติดตั้ง Media Gateway ให้เสร็จบนเครื่องส่วนตัวเครื่องนี้ (OS: macOS) โดยทำทุกขั้นตอนเอง
และหยุดรอฉันเฉพาะตอนที่ต้อง login Google ด้วยมือเท่านั้น

ข้อกำหนด:
- Node.js >= 18, Python >= 3.11, Patchright + Chromium (patchright install chromium)
- Clone gemini-enterprise-bridge ไว้ที่ /path/to/gemini-enterprise-bridge แล้วรัน npm install
- Setup Python venv สำหรับ google_flow_video ที่ /path/to/google_flow_video:
  python3 -m venv .venv, pip install patchright, patchright install chromium
  แล้วตรวจว่า scripts/media_worker.py มีอยู่จริง
- ตั้งค่า environment variables:
  BRIDGE_MEDIA_WORKER_URL=http://127.0.0.1:3199
  FLOW_VIDEO_DIR=/path/to/google_flow_video
  FLOW_VIDEO_PYTHON=/path/to/google_flow_video/.venv/bin/python
- จัดการ Media Worker จาก repo คู่ google_flow_video เท่านั้น ด้วย npm run service:status
  และ npm run service:restart (พอร์ต 3199, loopback เท่านั้น) — ห้ามเริ่ม worker จาก repo นี้
  และเริ่ม Bridge ด้วย node cli.js --port 8765 (พอร์ต 8765)
  ห้ามผูก worker เป็น 0.0.0.0 เด็ดขาด

ขั้นตอน login:
- สั่ง node cli.js --media-login --profile <profile_name> ให้ฉัน
  ฉันจะ login ที่ flow.google.com และ gemini.google.com/app เอง แล้วปิดหน้าต่างตามปกติ
- หลังฉันยืนยันว่า login เสร็จ ให้รัน curl -X POST http://127.0.0.1:8765/v1/media/probe
  เพื่อ sync quota แล้วตรวจ http://127.0.0.1:8765/v1/media/quota

Auto-start:
- สร้าง LaunchAgent 3 ไฟล์ใน ~/Library/LaunchAgents/:
  com.gemini-bridge.plist (8765), com.gemini-bridge.media-worker.plist (3199),
  com.googleflow.keepalive.plist (refresh session ทุกวัน 09:00)
- ใช้ launchctl bootstrap gui/$(id -u) เพื่อโหลด และ launchctl kickstart -k เพื่อรีสตาร์ท

ปิดท้ายด้วยการตรวจสุขภาพ: curl http://127.0.0.1:8765/health,
curl http://127.0.0.1:3199/health และรายงานผล quota จากแท็บ Media Quota ใน PWA
ที่ http://localhost:8765/ ให้ฉันเห็น พร้อมสรุปว่า service ไหนขึ้น/ไม่ขึ้น
```

### Prompt B — สั่ง AI ติดตั้งบนเครื่อง Linux Server (VPS + systemd + Security)

```text
จงติดตั้ง Media Gateway บน Linux Server เครื่องนี้ (Ubuntu/Debian, headless, ฉันมีสิทธิ์ sudo)
ให้เสร็จ และหยุดรอฉันเฉพาะตอน login Google หรือยืนยันการ sync โฟลเดอร์ profile เท่านั้น

การติดตั้ง:
- ติดตั้ง system dependencies สำหรับ Chromium/Patchright ด้วย
  patchright install-deps chromium (หรือ npx patchright install-deps chromium ฝั่ง Node)
  พร้อมแพ็กเกจพื้นฐานของ Ubuntu/Debian, Node.js >= 18, Python >= 3.11
- Clone gemini-enterprise-bridge ที่ /path/to/gemini-enterprise-bridge (npm install)
  และ google_flow_video ที่ /path/to/google_flow_video
  (python3 -m venv .venv, pip install patchright, patchright install chromium)
- ตั้งค่า BRIDGE_MEDIA_WORKER_URL=http://127.0.0.1:3199,
  FLOW_VIDEO_DIR=/path/to/google_flow_video,
  FLOW_VIDEO_PYTHON=/path/to/google_flow_video/.venv/bin/python

systemd services (สร้างไฟล์จริงและ enable ให้):
- /etc/systemd/system/gemini-media-worker.service
  รัน media_worker.py serve ผูกเฉพาะ 127.0.0.1:3199 เท่านั้น (Restart=on-failure)
- /etc/systemd/system/gemini-bridge.service
  รัน node cli.js --port 8765, ต้องพึ่ง gemini-media-worker.service (After/Requires)
- รัน sudo systemctl daemon-reload และ sudo systemctl enable --now ทั้งสองตัว

Login ครั้งแรกบน headless server:
- วิธีหลัก: ฉันจะ login บนเครื่องส่วนตัวด้วย --media-login แล้ว rsync โฟลเดอร์
  profiles/<profile_name>/ ขึ้นมาที่ /path/to/google_flow_video/profiles/<profile_name>/
  ให้เธออธิบายคำสั่ง rsync ให้ฉันคัดลอก และหลังฉันส่งเสร็จให้ restart worker
  แล้วรัน POST /v1/media/probe เพื่อ sync quota
- วิธีสำรอง: อธิบายวิธี login ผ่าน Xvfb + VNC ใต้ SSH tunnel
  (ssh -L 8765:127.0.0.1:8765 <USER>@<server>) ห้ามแนะนำให้เปิดพอร์ตตรงสู่อินเทอร์เน็ต

ความปลอดภัย (บังคับ):
- Worker ต้องอยู่ 127.0.0.1:3199 เท่านั้น ห้าม 0.0.0.0
- พอร์ต 8765 เข้าถึงได้ผ่าน Tailscale/WireGuard/SSH tunnel หรือ reverse proxy ที่มี auth เท่านั้น
- Paid overage ต้องถูกบล็อกโดยค่าเริ่มต้น ห้ามเปิด auto-top-up เด็ดขาด
- โฟลเดอร์ profiles/ ต้องเป็นความลับ สิทธิ์ 700 และไม่อยู่ใน git

ตรวจปิดท้ายด้วย curl http://127.0.0.1:8765/health, curl http://127.0.0.1:3199/health
และ curl http://127.0.0.1:8765/v1/media/quota แล้วรายงานสถานะ systemctl ทั้งสอง service ให้ฉัน
```

### Prompt C — สั่ง AI ใช้งาน Media Gateway สร้างภาพ/วิดีโอในงานประจำวัน

```text
ต่อไปนี้เมื่อต้องสร้างหรือแก้ไขภาพ/วิดีโอ ให้ใช้ Media Gateway ที่
http://127.0.0.1:8765 เป็นตัวสร้างเสมอ ห้ามสร้างภาพจำลอง/ภาพ placeholder ขึ้นเอง

กฎการใช้งาน (ทำตามลำดับทุกครั้ง):
1. ก่อนเริ่มงานทุกครั้ง เช็คโควตาก่อนด้วย GET http://127.0.0.1:8765/v1/media/quota
   (หรือ node cli.js --media-quota) ถ้าทุก profile ขึ้น needs_login ให้หยุดและบอกฉันให้รัน
   node cli.js --media-login --profile <profile_name> ก่อน ห้ามเดาว่า login อยู่
2. ภาพร่าง/งานเร็ว ใช้ model flow/nano-banana-3-1k (Free Flow ก่อน) ผ่าน
   POST /v1/images/generations — ประหยัดเครดิตและเร็ว
3. ภาพสุดท้ายที่ต้องได้ขนาดจริง 2K (2048x2048) ใช้ flow/nano-banana-3-2k เท่านั้น
   (เส้นทางนี้ใช้บนแผน Plus/Pro/Ultra, 0 video credits และไม่แตะ profile Free)
   ห้ามอ้างว่าไฟล์จาก Gemini Web เป็น 2K ถ้าขนาดจริงไม่ใช่ 2048x2048
4. ถ้าฉันแนบโลโก้ ภาพบุคคล หรือภาพอ้างอิงมาด้วย ให้ใช้ POST /v1/images/edits
   แบบ multipart ส่งทุกภาพแนบด้วยฟิลด์ image (สูงสุด 14 ภาพ) ห้ามสร้างภาพใหม่โดยทิ้งภาพอ้างอิง
5. ถ้า prompt มีข้อความภาษาไทยในภาพ ให้พึ่ง Auto Thai Text Guard ของ Gateway
   (เขียนคำภาษาไทยตามที่ต้องการชัด ๆ ใน prompt อย่าแตกคำเอง) แล้วตรวจตัวอักษรในผลลัพธ์ก่อนส่งฉัน
6. วิดีโอใช้ POST /v1/videos/generations (flow/omni-flash-1.2 หรือ flow/veo-3.1-lite)
   แล้ว poll GET /v1/videos/:id จนเสร็จ ห้ามบอกว่าเสร็จถ้ายังไม่ได้ผลลัพธ์จริง
7. ห้ามแตะ paid overage / auto-top-up เด็ดขาด ถ้าโควตาหมดให้รายงานและรอฉัน ไม่ใช่หาทางจ่ายเงินเอง
8. Antigravity (antigravity/nano-banana-pro) ใช้ได้เฉพาะเมื่อ gateway ตัดสินว่าโควตาเหลือ > 25%
   เท่านั้น อย่าบังคับใช้เอง

รายงานงานทุกครั้งด้วย: model/path ที่ใช้จริง, ขนาดไฟล์ผลลัพธ์จริง,
และโควตาที่เหลือหลังทำงาน (จาก /v1/media/quota)
```

---

## ส่วนที่ 5 — Troubleshooting (แก้ปัญหาที่พบบ่อย)

| อาการ | สาเหตุและความหมาย | วิธีแก้ |
| --- | --- | --- |
| PWA แสดง `waiting for tab` | **ปกติ** เมื่อไม่มี Chrome chat tab ต่ออยู่ (โหมด tab ของ Gemini Bridge ยังไม่เปิด) — ไม่เกี่ยวกับ Media Gateway | ไม่ต้องทำอะไร แท็บ **Media Quota** ยังใช้งานและ sync โควตาได้ตามปกติ ถ้าจะใช้ chat ให้เปิด tab ของ webchat ที่รองรับตามคู่มือหลักของ repo |
| Profile ขึ้น `needs_login` | Session ของ profile นั้นหมดอายุหรือไม่เคย login | รัน `node cli.js --media-login --profile <profile_name>` แล้ว login ที่ `flow.google.com` และ `gemini.google.com/app` ให้ครบทั้งสองหน้า หรือกดปุ่ม **Login** ในแท็บ Media Quota ของ PWA (`http://localhost:8765/`) |
| ผลภาพจาก Gemini Web เป็น `864x1152` ทั้งที่สั่ง 2K | **พฤติกรรมที่คาดไว้** ในโหมด Auto/Fast (low-compute) ของ Gemini Web ไม่ได้ให้ขนาด 2K แท้ | เปลี่ยน model เป็น `flow/nano-banana-3-2k` เพื่อได้ JPEG ขนาดแท้ `2048x2048` บนแผน Plus/Pro/Ultra (ไม่แตะ profile Free) |
| `connection refused` ที่พอร์ต 3199 หรือ media ตอบ `worker_unavailable` | Media Worker ไม่ได้ทำงาน (service ตาย, ยังไม่ start, หรือ path ในคำสั่งผิด) — chat บน 8765 ยังใช้งานได้ปกติ | ตรวจว่า worker ขึ้นอยู่: `curl -s http://127.0.0.1:3199/health` ถ้าไม่ตอบ ให้จัดการ worker จาก repo คู่ `google_flow_video` เท่านั้นด้วย `npm run service:status`, `npm run service:restart`, `npm run service:logs` (หรือ `sudo systemctl restart gemini-media-worker` บน server) แล้วดู log ของ service นั้น — ถ้าใช้พอร์ต/ที่อยู่อื่น ให้แก้ `BRIDGE_MEDIA_WORKER_URL` |
| Bridge เรียก media แล้วได้ error เกี่ยวกับ quota ทั้งที่ profile มีโควตา | โควตาใน ledger ไม่สด หรือ session เพิ่ง login ใหม่ | สั่ง `curl -X POST http://127.0.0.1:8765/v1/media/probe` เพื่อ sync ใหม่ แล้วตรวจ `GET /v1/media/quota` อีกครั้ง |
| วิดีโอ poll แล้วไม่จบสักที | งานยังอยู่ในคิวฝั่ง Google Flow หรือ job หมดเวลา | poll `GET /v1/videos/:id` ต่อเป็นระยะ ถ้านานผิดปกติให้ดูสถานะ/โควตา แล้วสั่งสร้างใหม่ — อย่าสมมติว่าเสร็จเอง |

### คำสั่งตรวจสุขภาพด่วน (รันได้ทุกแพลตฟอร์ม)

```bash
curl -s http://127.0.0.1:3199/health
curl -s http://127.0.0.1:8765/health
curl -s http://127.0.0.1:8765/v1/media/quota
node cli.js --media-quota
```

ถ้าผ่านครบทั้งสี่บรรทัด (worker ตอบ, bridge ตอบ, quota ตอบ) ถือว่า Media Gateway พร้อมใช้งาน
