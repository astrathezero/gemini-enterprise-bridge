# แผนสถาปัตยกรรม Media Gateway, Model Catalog, Quota Routing และการพัฒนารายเฟส

| รายการ | ค่า |
|---|---|
| สถานะ | แผนพร้อมขออนุมัติก่อนเริ่ม Phase 1A (ยังไม่แก้ source code) |
| วันที่ตรวจสอบข้อมูล | 30 ธันวาคม 2026 |
| Branch | `feat/media-gateway` |
| Worktree | `<projects-dir>/CoderBhoid-gemini-bridge-media-gateway` |
| Base commit | `main` ที่ `b4fcfbc` |
| Main checkout | `<projects-dir>/CoderBhoid-gemini-bridge` (ไม่แก้ไข) |
| ไฟล์ที่เพิ่มในขั้นวางแผนนี้ | `docs/MEDIA_GATEWAY_PLAN.md` เท่านั้น |
| Worker project | `google_flow_video` (`flow_automate.py`, `refresh_sessions.py`, profile เดิม) |

> ขอบเขตของเอกสารนี้คือการวางแผนเท่านั้น ไม่มีการแก้ `cli.js`, `lib/*`, `chrome-extension/*`, `pwa/*`, `test/*` หรือไฟล์โค้ดใด ๆ ในขั้นตอนนี้

---

## 1. Executive Summary & Branch Strategy

### 1.1 Branch และ Worktree ที่แยกออกจากกัน

งาน Media Gateway ถูกแยกออกเป็น worktree อิสระเพื่อไม่ให้ปนกับงาน Chat/Coding ของ `CoderBhoid-gemini-bridge`:

- Branch: `feat/media-gateway`
- Worktree: `<projects-dir>/CoderBhoid-gemini-bridge-media-gateway`
- สร้างจาก `main` commit `b4fcfbc`
- Main checkout: `<projects-dir>/CoderBhoid-gemini-bridge` ถูกคงสภาพเดิมและไม่ถูกแก้ไข
- การแก้โค้ด การทดสอบ และการ review ทั้งหมดใน Phase 1B–1C ให้ทำใน worktree นี้เท่านั้น
- ขั้นวางแผนนี้เพิ่มเฉพาะ `docs/MEDIA_GATEWAY_PLAN.md` ใน worktree ดังกล่าว

### 1.2 หลักการสถาปัตยกรรมหลัก: แยก Chat/Coding ออกจาก Media Generation อย่างเด็ดขาด

| กลุ่ม Endpoint | ตัวอย่าง Endpoint | เส้นทางประมวลผล | Quota ที่ใช้ |
|---|---|---|---|
| Chat / Coding | `POST /v1/chat/completions`, `POST /v1/messages` | Chat tab pool / routing เดิมของ `CoderBhoid-gemini-bridge` | Compute quota ของ Chat |
| Media Generation | `POST /v1/images/generations`, `POST /v1/images/edits`, `POST /v1/videos/generations` (Phase 3), `GET /v1/media/models`, `GET /v1/media/quota` | Media Router แยกต่างหาก → Patchright Worker | Image pool / Video credit / Media compute แยกตาม platform |

กฎที่ต้องบังคับใช้ตลอดโครงการ:

1. Media request ห้ามเข้า chat session, chat tab pool, หรือ queue ของ Chat/Coding
2. Chat request ห้ามเรียก media worker หรือแตะ media profile lock
3. Image generation ต้องไม่ไปลด compute quota ของ Chat โดยไม่จำเป็น และต้องไม่แตะ Flow video credits ใน Phase 1–2
4. ทุกการเลือก platform/profile ต้องผ่าน `lib/media-router.js` และตรวจ ledger ใน `lib/media-quota.js` ก่อนเรียก worker
5. ถ้า quota หมด ต้องคืน error โดยไม่พยายาม trigger paid overage หรือสมัคร/ซื้ออะไรแทน

### 1.3 3-Service Roadmap

| Phase | Service | Platform / Model หลัก | Endpoint ที่เปิด | หมายเหตุ |
|---|---|---|---|---|
| Phase 1 | (1) Google Flow | `flow.google.com` — `flow/nano-banana-3`, `flow/nano-banana-3-2k`, `flow/nano-banana-2.1`, `flow/nano-banana-2-lite` | `/v1/images/generations`, `/v1/images/edits`, `/v1/media/*` | Still images, 0 Flow credits, ใช้ Standard Prompt Box Mode |
| Phase 1 | (2) Gemini Apps Web | `gemini.google.com` — `gemini-web/nano-banana-3` | `/v1/images/generations`, `/v1/images/edits`, `/v1/media/*` | Fallback และ 2K download; ใช้ compute quota ร่วมกับ Chat |
| Phase 2 | (3) Google Antigravity | `antigravity/nano-banana-pro` (และ backend `ag/gemini-3.1-flash-image` ผ่าน `antigravity-bridge2`) | `/v1/images/*`, `/v1/media/*` | เพิ่มหลัง Phase 1 ผ่านเกณฑ์; ใช้เฉพาะเมื่อ quota เหลือ >25% |
| Phase 3 | Video Generation | Google Flow Video (`Omni Flash 1.2`, `Veo 3.1 Lite`) | `/v1/videos/generations`, `/v1/videos/:id` | ใช้ Google Flow Credits; reuse `google_flow_video` และ profile/credit router เดิม |

---

## 2. Verified Model Catalog & Capabilities (ข้อมูล ณ 30 ธันวาคม 2026)

### 2.1 Service 1: Google Flow (`flow.google.com`)

#### 2.1.1 Still Image Models

Still images ทุกโมเดลใน Flow ใช้ **0 Flow credits** และนับเป็น **24-hour rolling daily image count pool ต่อบัญชีต่อ pool** โดยนาฬิกา 24 ชั่วโมงเริ่มนับจาก generation ที่สำเร็จครั้งแรกของ pool นั้น และ **failed หรือ safety-filtered runs ไม่นับ** เข้าโควตา

| Model ID | Display name | Pool | Free | AI Plus | AI Pro | AI Ultra | Capabilities / Notes |
|---|---|---|---|---:|---:|---:|---:|---|
| `flow/nano-banana-3` | Nano Banana 3 (1K) | `flow:nb3_1k` | 20/day | 150/day | 150/day | 600/day | Flagship precision/photorealism, transparent PNG, object extraction, รองรับ reference images/ingredients สูงสุด 14, styles |
| `flow/nano-banana-3-2k` | Nano Banana 3 (2K native) | `flow:nb3_2k` | N/A | 75/day | 75/day | 300/day | Native 2K output จาก Nano Banana 3; ใช้ pool แยกจาก 1K |
| `flow/nano-banana-2.1` | Nano Banana 2.1 | `flow:nb2_shared` | 400/day รวม | 1,000/day รวม | 1,000/day รวม | 1,000/day รวม | Fast standard high-quality image generation & editing; ใช้ pool ร่วมกับ Nano Banana 2 Lite |
| `flow/nano-banana-2-lite` | Nano Banana 2 Lite | `flow:nb2_shared` | 400/day รวม | 1,000/day รวม | 1,000/day รวม | 1,000/day รวม | High-efficiency fast generation & editing; ใช้ pool ร่วมกับ Nano Banana 2.1 |
| `flow/nano-banana-pro` | Nano Banana Pro | — | — | — | — | — | **Retired ใน Google Flow วันที่ 22 ธันวาคม 2026 — ห้าม expose บน Flow** |

หมายเหตุ:

- `flow:nb2_shared` คือโควตารวมของ `flow/nano-banana-2.1` + `flow/nano-banana-2-lite` ต่อบัญชี
- `flow:nb3_1k` และ `flow:nb3_2k` แยก pool กัน
- ถึงแม้ still images จะใช้ 0 credits แต่ยังต้องตรวจ plan tier และสิทธิ์เข้าถึงรุ่นย่อย เช่น 2K native ไม่มีบน Free
- ถ้าพบข้อความ retired หรือไม่มีตัวเลือก `Nano Banana Pro` ใน Flow ให้ worker ปฏิเสธ model นั้นทันที (แต่ `antigravity/nano-banana-pro` ใน Phase 2 ยังใช้ได้ตาม platform ของ Antigravity)

#### 2.1.2 Flow Upscale & Specialized Tools (0 credits)

| Tool | Free | AI Plus | AI Pro | AI Ultra | เงื่อนไข |
|---|---:|---:|---:|---:|---|
| 2K Upscale | 200/day | 500/day | 500/day | 500/day | ใช้ pool `flow:upscale_2k` |
| 4K Upscale | — | — | — | 200/day | Ultra only |
| 8K Upscale from native 2K NB3 | — | — | — | 50/day | ต้องมาจาก native 2K Nano Banana 3 และเป็น Ultra only |
| NB3 Image Extract (สูงสุด 6 PNG layers) | — | 30/day | 30/day | 120/day | แตก object/PNG layers สูงสุด 6 layers |
| NB3 SVG Editor | — | 15/day | 15/day | 60/day | แก้ไข SVG จากผลลัพธ์ NB3 |

#### 2.1.3 Flow Video Models (สงวนไว้สำหรับ Phase 3)

Video เป็นโมเดลเดียวใน Flow ที่ใช้ **Google Flow Credits** จึงต้องซ่อน/ปิดการเรียกใช้ใน Phase 1–2

**Flow credit allowance:**

| Plan | Credit allowance |
|---|---:|
| Free | 50/day |
| AI Plus | 200/month |
| AI Pro | 1,000/month |
| AI Ultra (USD 100) | 10,000/month |
| AI Ultra (USD 200) | 25,000/month |

| Video model | Duration / resolution | Credit cost | Plan ที่รองรับ |
|---|---|---|---|
| Omni Flash 1.2 | 3–10s (Free), 3–15s (AI Plus / AI Pro / AI Ultra); 360p = 1 cr/s; 720p = 3 cr/s สูงสุด 10s | ตามวินาทีและ resolution | Free, AI Plus, AI Pro, AI Ultra |
| Veo 3.1 Lite | 4s / 6s / 8s ที่ 720p | 10 cr (Free / AI Plus / AI Pro), 5 cr (AI Ultra) | Free, AI Plus, AI Pro, AI Ultra |

> ห้ามเปิด `/v1/videos/generations` จนถึง Phase 3 และห้าม worker เลือก video model โดยไม่ตั้งใจระหว่างทำ image generation

### 2.2 Service 2: Gemini Apps Web (`gemini.google.com`)

#### 2.2.1 Image Model

| Model ID | รายละเอียด |
|---|---|
| `gemini-web/nano-banana-3` | Nano Banana 3 สำหรับบัญชี 18+ ทุก plan; รองรับ additional animated GIF ผ่าน Gemini Omni เฉพาะ paid plans |

#### 2.2.2 Composer Chat Mode Selector (จาก live DOM)

| Plan | Chat modes ที่พบใน live DOM | โหมดที่ worker ควรใช้สำหรับ image prompt |
|---|---|---|
| Free | `Auto`, `Tasks Helium` | `Auto` |
| AI Plus | `Auto`, `Helium Low`, `Helium Medium`, `Helium High` | `Auto` หรือ `Helium Low` |
| AI Pro | `Auto`, `Helium`, `Neon` | `Auto` |
| AI Ultra | `Auto`, `Helium`, `Neon`, `Carbon` | `Auto` |

ข้อกำหนดสำคัญ:

- Image prompt ใน Gemini Web เรียก Nano Banana 3 โดยไม่ขึ้นกับว่าเลือก chat mode ใด
- Worker ต้องเปิด **fresh chat** ที่ `/app` หรือเข้า `Sidebar > Images` แล้วใช้ `Auto` (หรือ `Helium Low` เฉพาะ plan ที่มี) เพื่อลดการเผา compute quota
- ห้ามเลือก mode ที่กิน compute สูง (`Helium High`, `Neon`, `Carbon`, `Tasks Helium`) เพื่อหลีกเลี่ยงการลด compute quota ที่ใช้ร่วมกับ Chat

#### 2.2.3 Download Resolution & Batch Limits

| Plan | Preview resolution | Download resolution | จำนวนภาพสูงสุดต่อ prompt |
|---|---|---:|---:|
| Free | 1K | 1K | 4 |
| AI Plus | 1K | 2K | 4 |
| AI Pro | 2K | 2K | 10 |
| AI Ultra | 2K | 2K | 10 |

- AI Plus ต้องดาวน์โหลดไฟล์ full-size 2K จากปุ่ม download ไม่ใช่ capture จาก preview 1K
- Worker ต้องตรวจไฟล์จริงหลังดาวน์โหลดว่า resolution ตรงกับที่ร้องขอ/plan รองรับ

#### 2.2.4 Quota Model (ตั้งแต่ 17 พฤษภาคม 2026)

- ใช้ **Compute-based usage pool** แบบ rolling 5-hour refresh + weekly ceiling
- ตัวคูณตาม plan: Free `1x`, AI Plus `2x`, AI Pro `4x`, AI Ultra `5x/20x`
- Compute pool นี้ **shared กับ Chat, Tasks, Deep Research และ File Uploads**
- ตรวจสอบได้ที่ `Settings > Usage limits`; worker ต้อง scrape เฉพาะสถานะ/quota summary ไม่ต้องเก็บข้อมูลบัญชีอื่น

### 2.3 Service 3: Google Antigravity (Phase 2)

| Model ID | ช่องทาง / รายละเอียด |
|---|---|
| `antigravity/nano-banana-pro` | Built-in Nano Banana Pro generative image tool ภายใน Antigravity |
| `ag/gemini-3.1-flash-image` | Model ผ่าน `antigravity-bridge2` router (backend สำหรับ Phase 2 adapter) |

Quota model:

- เป็น **separate personal Antigravity Gemini pool**
- Free / AI Plus: Weekly quota
- Paid Pro / Ultra: 5-hour rolling quota + Weekly quota
- แชร์กับ Enterprise เฉพาะบัญชีประเภท Team / Enterprise org เท่านั้น
- ตรวจสอบได้ด้วย `agy usage --json` หรือ `Settings > Usage`
- Gateway ใช้ Antigravity เฉพาะเมื่อ remaining quota **มากกว่า 25%** เท่านั้น

### 2.4 Shared Overage Wallet Warning (Google One AI Credits)

- บน Paid Pro / Ultra, **Google One AI Credits** (`one.google.com/ai/activity`) เป็น **single shared wallet** เมื่อ baseline quota หมด
- Gateway ต้อง **strictly block paid overage triggers** ทุกกรณี
- ห้ามคลิก `Upgrade`, `Buy`, `Overage`, `Get more`, `Subscribe`, `Start trial`, `Turn on overage` หรือ toggle ใด ๆ ที่ทำให้เกิดค่าใช้จ่าย
- หาก quota หลักหมด ให้คืน `429 media_quota_exhausted` และหยุดทันที ไม่พยายามใช้ AI Credits แทน

---

## 3. Live Machine Profile Inventory & Daily Capacity Analysis

Profiles เป็น Patchright persistent profiles 6 รายการใน `~/.google_flow_video/profiles` (ตรวจเมื่อ 30 ธันวาคม 2026)

| Profile | Plan | Status | Flow video credits | NB3 1K/day (`flow:nb3_1k`) | NB3 2K/day (`flow:nb3_2k`) | NB2.1 + 2 Lite/day (`flow:nb2_shared`) | Gemini Web download |
|---|---|---|---:|---:|---:|---:|---|
| `plus_1` | AI Plus (`PLUS`) | `ok` | 250 | 150 | 75 | 1,000 | 2K |
| `plus_2` | AI Plus (`PLUS`) | `ok` | 222 | 150 | 75 | 1,000 | 2K |
| `acct_free_1` | Free | `ok` | 50 | 20 | N/A | 400 | 1K |
| `default` | Free | `ok` | 50 | 20 | N/A | 400 | 1K |
| `free_2` | Free | `ok` | 50 | 20 | N/A | 400 | 1K |
| `pending_login` | รอตรวจหลัง login | `needs_login` (redirect ไป `/about`) | — | +20 หลัง login สำเร็จ | N/A | +400 หลัง login สำเร็จ | ตรวจสอบหลัง login |

### 3.1 Zero-Credit Still-Image Capacity ของ 5 Active Profiles

| Pool / Capacity | สูตร | รวมต่อวัน |
|---|---|---:|
| Nano Banana 3 (1K) | `(150 × 2) + (20 × 3)` | **360 images/day** |
| Nano Banana 3 (2K native) | `75 × 2` | **150 images/day** |
| Nano Banana 2.1 + Nano Banana 2 Lite (shared) | `(1,000 × 2) + (400 × 3)` | **3,200 images/day** |

- ทั้งหมดนี้เป็น **0 Flow credits** และยังไม่นับ Gemini Web chat compute quota
- เมื่อ `pending_login` login สำเร็จ จะเพิ่มได้อีก `+20` NB3 1K/day และ `+400` NB2.1+Lite/day
- Flow video credits ของ 5 active profiles (250 + 222 + 50 + 50 + 50 = 622) ต้องไม่ถูกแตะใน Phase 1–2 และเก็บไว้ใช้ใน Phase 3

---

## 4. System Architecture (Extending CoderBhoid-gemini-bridge + google_flow_video)

### 4.1 End-to-End Architecture Diagram

```text
┌───────────────────────────── Clients / Agents ─────────────────────────────┐
│ OpenAI SDK / Codex / Claude Code / PWA / curl                             │
└───────────────┬───────────────────────────────────┬────────────────────────┘
                │ Chat / Coding                     │ Media Generation
                │ /v1/chat/completions              │ /v1/images/generations
                │ /v1/messages                      │ /v1/images/edits
                ▼                                   ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ CoderBhoid-gemini-bridge (Node.js, cli.js) — worktree feat/media-gateway   │
│                                                                            │
│  Chat/Coding endpoints ──► existing chat stack (ไม่แก้ routing เดิม)        │
│                                                                            │
│  Media endpoints ──► lib/media-router.js ──► lib/media-quota.js            │
│                           │  route + queue          │ hybrid ledger        │
│                           │                         ▼                     │
│                           │       ~/.local/state/gemini-bridge/           │
│                           │       media-quota.json (นอก OneDrive)         │
│                           │                                               │
│  PWA Quota Tab ◄──── GET /v1/media/quota, GET /v1/media/models             │
│  (pwa/public)                                                              │
└───────────────────────────┼────────────────────────────────────────────────┘
                            │ localhost HTTP/JSON (worker API)
                            ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ google_flow_video — Python Patchright Media Worker                         │
│  scripts/media_worker.py                                                    │
│  ├─ flow_image.py        Standard Flow Prompt Box Mode (Agent OFF)         │
│  │                       NB3 1K/2K, NB2.1, NB2 Lite, aspect ratio          │
│  │                       upscale / extract / SVG safety guards             │
│  ├─ gemini_web_image.py  fresh /app หรือ Sidebar > Images, Auto/Helium Low │
│  ├─ antigravity_image.py Phase 2 adapter + agy usage --json                │
│  ├─ video_adapter.py     Phase 3 — reuse Google Flow video automation      │
│  └─ media_quota_probe.py plan/session/pool/credit/status inspector         │
│                            │                                               │
│                            ▼                                               │
│  per-profile flock: ~/.google_flow_video/profiles/*.lock      │
│  headless Chromium (Chrome for Testing), headless=True, viewport 1440x900  │
│                            │                              │                │
│                            ▼                              ▼                │
│                  flow.google.com              gemini.google.com/app        │
└────────────────────────────┼──────────────────────────────┼────────────────┘
                             │                              │
                             └─────────── Google SSO ───────┘
                                          │
                                          ▼
     Persistent Patchright profiles (local disk เท่านั้น — ห้ามอยู่บน OneDrive)
     ~/.google_flow_video/profiles/<profile>/
     plus_1, plus_2, acct_free_1, default, free_2,
     pending_login (needs_login)
```

### 4.2 Reuse Proof: Google SSO Cookie เดียวใช้ได้ทั้ง Flow และ Gemini Web

- Patchright persistent profile เก็บ Google SSO session ของ Chrome for Testing บน local disk
- เมื่อ login Google ครั้งเดียวใน profile นั้น cookies ของ Google SSO จะ authenticate ได้ทั้ง `flow.google.com` และ `gemini.google.com/app` โดยไม่ต้อง login แยก
- ดังนั้น worker ต้องตรวจ session ของ **ทั้งสองโดเมน** หลัง login และก่อนรายงานว่า profile พร้อมใช้งาน
- Keepalive ต้องแตะทั้งสองโดเมนเพื่อลดโอกาส session ฝั่งใดฝั่งหนึ่งหมดอายุก่อน

### 4.3 Crucial Design: Google Flow UI Mode

| หัวข้อ | Flow Agent Mode (โค้ดปัจจุบันใน `flow_automate.py`) | Standard Flow Prompt Box Mode (path หลักของ Media Gateway) |
|---|---|---|
| สถานะ Agent | Agent เปิดอยู่ | Agent ปิด (`Agent OFF`) |
| ปุ่ม Approve | ต้องกด Approve ทุกครั้ง | ไม่ต้องกด Approve |
| Quota | กิน daily Agent query quota | ใช้ image pool ของโมเดลที่เลือก |
| การเลือกโมเดล | Agent auto-routes model | เลือกเอง: `Nano Banana 3`, `Nano Banana 2.1`, `Nano Banana 2 Lite` |
| ความแม่นยำของ pool | ไม่แน่นอน | ตรงกับ pool และ resolution ที่เลือก |
| บทบาทใน Media Gateway | ห้ามใช้เป็น primary path | **Primary path สำหรับ image generation ทั้งหมด** |

ลำดับการทำงานของ Standard Flow Prompt Box Mode:

1. เปิดหน้า Flow ด้วย profile ที่ได้ lock
2. ตรวจว่า `Agent` toggle อยู่ในสถานะ OFF; ถ้าไม่ใช่หรือหาไม่พบ ให้ abort (ห้าม fallback ไป Agent Mode อัตโนมัติ)
3. เลือก `Image` tool
4. เลือกโมเดลให้ตรง mapping: `flow/nano-banana-3` → Nano Banana 3, `flow/nano-banana-3-2k` → Nano Banana 3 + native 2K, `flow/nano-banana-2.1` → Nano Banana 2.1, `flow/nano-banana-2-lite` → Nano Banana 2 Lite
5. เลือก aspect ratio และ 1K/2K ตาม request
6. ใส่ prompt และ reference images/ingredients (NB3 สูงสุด 14)
7. กด `Generate` โดยตรง ไม่มีขั้นตอน Approve
8. รอผลลัพธ์ ดาวน์โหลดไฟล์จริง และตรวจว่าไม่ใช่ safety-filtered/error

### 4.4 Headless + Interactive Login Lifecycle และ Per-Profile Mutex

#### 4.4.1 Headless Operation

- การ generate ปกติและการตรวจ quota/session เบื้องหลังใช้ `headless=True`
- Viewport คงที่ `1440x900` เพื่อให้ DOM และ layout ตรงกับ selector ที่ทดสอบ
- ห้ามรัน Chromium หลายตัวบน `user_data_dir` เดียวกัน

#### 4.4.2 Per-Profile Flock

- ทุก operation ต่อ profile (generate, edit, quota probe, keepalive, login) ต้องถือ OS-level file lock (`flock`) ที่ `~/.google_flow_video/profiles/<profile>.lock` (แยกจาก `user_data_dir` และอยู่นอก OneDrive)
- Lock ต้องครอบตั้งแต่เปิด Chromium จนปิด browser process
- ถ้า profile ถูก lock อยู่ ให้ router เลือก profile อื่น หรือ queue แบบมี timeout; ห้ามรันซ้อน
- Worker เป็นเจ้าของ OS-level `flock`; `lib/media-router.js` ทำ per-profile serialization/queue และตรวจ lock status ผ่าน worker เพื่อไม่ให้มี concurrent job จากหลาย client

#### 4.4.3 Manual Login Lifecycle

CLI ตัวอย่าง:

```bash
node cli.js --media-login <profile>
# หรือเรียก worker โดยตรง
python3 scripts/media_worker.py login --profile <profile>
```

HTTP endpoint: `POST /v1/media/profiles/:profile/login`

ลำดับ:

1. ตรวจว่า profile มีอยู่จริงและไม่ได้อยู่ระหว่าง login อื่น
2. รอให้ active headless job บน profile นั้นจบหรือหยุดอย่างปลอดภัย แล้ว **release headless lock**
3. เปิด Patchright Chrome for Testing แบบ headed (`headless=False`) ที่ URL `https://flow.google.com`
4. ให้ผู้ใช้ทำ Google login / 2FA / Passkey ด้วยตัวเอง (ห้าม automate credential หรือ bypass challenge)
5. เมื่อผู้ใช้ปิดหน้าต่างหรือครบเวลาที่กำหนด ให้ตรวจ session และ plan tier ของ **ทั้ง** `flow.google.com` และ `gemini.google.com/app`
6. บันทึกผลลง quota ledger:
   - ผ่านทั้งสองโดเมน → `status: ok`, `needs_login: false`
   - ไม่ผ่านหรือถูก redirect ไป `/about` → `status: needs_login`
7. ปิด headed browser และคืน profile กลับสู่ headless readiness (หรือคง `needs_login` เพื่อให้แก้ต่อไป)

ระหว่าง headed login profile ต้องไม่ถูกนำไป generate; endpoint คืน `202 Accepted` พร้อมสถานะ `awaiting_manual_login`

#### 4.4.4 Keepalive

- ขยาย `refresh_sessions.py` ที่รันผ่าน `launchd` วันละครั้งให้แตะทั้ง `https://flow.google.com` และ `https://gemini.google.com/app`
- ใช้ per-profile lock เดียวกัน
- ตรวจ redirect ไป `/about` หรือหน้า login แล้วอัปเดต `needs_login` ทันที
- Keepalive ต้องไม่กด generate, ไม่ใช้ credits, และไม่แตะปุ่มที่มีค่าใช้จ่าย

#### 4.4.5 Financial Safety Blocklist

ก่อนคลิกทุก element ต้องตรวจชื่อ accessible name / text / aria-label / title แบบ case-insensitive และ **fail closed** ถ้าตรงกับรายการต้องห้าม:

| กลุ่ม | ตัวอย่างคำที่ห้ามคลิก |
|---|---|
| Upgrade / Purchase | `upgrade`, `subscribe`, `start trial`, `free trial`, `buy`, `purchase`, `pay`, `payment`, `billing` |
| Overage / Credits | `overage`, `use AI credits`, `get more credits`, `add credits`, `top up`, `enable pay as you go` |
| Paid Upscale บน plan ที่ไม่รองรับ | `4K Upscale` (non-Ultra), `8K Upscale` (non-Ultra หรือไม่มี native 2K NB3), `paid upscale` |
| ภาษาไทย | `อัปเกรด`, `สมัครสมาชิก`, `ทดลองใช้ฟรี`, `ชำระเงิน`, `จ่ายเงิน`, `การเรียกเก็บเงิน`, `ซื้อ`, `เติมเครดิต`, `เกินโควตา`, `เปิดใช้เครดิต`, `อัปสเกล 4K`, `อัปสเกล 8K` |

ถ้าพบ element ต้องห้ามในตำแหน่งที่ worker กำลังจะคลิก ให้ abort job, บันทึก `blocked_paid_action` และรายงาน error กลับ router ทันที

---

## 5. Quota Ledger & Smart Routing Algorithm

### 5.1 Hybrid Quota Ledger

ตำแหน่งไฟล์: `~/.local/state/gemini-bridge/media-quota.json` (local disk นอก OneDrive)

Ledger รวมข้อมูล 2 แหล่ง:

1. **Scraped UI state** จาก worker:
   - plan tier ของแต่ละ profile
   - Flow video credits คงเหลือ
   - สถานะ Gemini Web `Settings > Usage limits` (compute 5-hour + weekly)
   - สถานะ Antigravity จาก `agy usage --json` (Phase 2)
   - สถานะ session / `needs_login`
2. **Local rolling-window log** ต่อ profile ต่อ pool:
   - `flow:nb3_1k`
   - `flow:nb3_2k`
   - `flow:nb2_shared`
   - `flow:upscale_2k`
   - `gemini:compute_5h`
   - (เพิ่ม pools ของ specialized tools และ video credits ใน phase ที่เกี่ยวข้อง)

กติกาการบันทึก:

- บันทึก generation ที่ **สำเร็จเท่านั้น** ลง pool; failed / safety-filtered / validation error ไม่นับ
- `flow:*` pools ใช้ rolling 24 ชั่วโมง: `resets_at = first_success_at + 24h`
- `gemini:compute_5h` ใช้ rolling 5-hour window และ weekly ceiling ตามข้อมูล UI
- เขียนไฟล์แบบ atomic (temp file + rename) และมี file lock กันการเขียนชนกัน
- ค่า UI ล่าสุดมีอำนาจเหนือกว่าประมาณการ local เมื่อขัดแย้งกัน

#### 5.1.1 Reactive Self-Healing

ถ้า UI ระหว่างทำงานคืน rate-limit / quota banner (เช่น มีการใช้งาน manual ใน browser นอก gateway):

1. mark pool นั้นเป็น `exhausted` ทันทีจนถึงเวลา reset ที่อ่านได้ (หรือ conservative rolling window ถ้า UI ไม่ระบุ)
2. บันทึก event `quota_banner` ใน ledger
3. transparently retry request เดิมบน profile/platform ถัดไปที่ eligible
4. ถ้าไม่มีปลายทางเหลือ ให้คืน `429 media_quota_exhausted`
5. ห้ามแก้ปัญหาด้วยการ trigger paid overage

#### 5.1.2 ตัวอย่าง Schema ของ Ledger

```json
{
  "version": 1,
  "updated_at": "2026-12-30T12:00:00+07:00",
  "profiles": {
    "plus_1": {
      "plan": "AI_PLUS",
      "needs_login": false,
      "flow_credits": 250,
      "pools": {
        "flow:nb3_1k": {
          "used": 0,
          "limit": 150,
          "remaining": 150,
          "first_success_at": null,
          "resets_at": null,
          "exhausted_until": null
        },
        "flow:nb3_2k": {
          "used": 0,
          "limit": 75,
          "remaining": 75,
          "first_success_at": null,
          "resets_at": null,
          "exhausted_until": null
        },
        "flow:nb2_shared": {
          "used": 0,
          "limit": 1000,
          "remaining": 1000,
          "first_success_at": null,
          "resets_at": null,
          "exhausted_until": null
        },
        "flow:upscale_2k": {
          "used": 0,
          "limit": 500,
          "remaining": 500,
          "first_success_at": null,
          "resets_at": null,
          "exhausted_until": null
        }
      },
      "gemini_web": {
        "compute_5h": {
          "status": "available",
          "resets_at": null,
          "exhausted_until": null
        },
        "weekly": {
          "status": "available",
          "resets_at": null
        },
        "download_resolution": "2K",
        "batch_limit": 4,
        "checked_at": "2026-12-30T11:55:00+07:00"
      },
      "antigravity": {
        "status": "not_checked",
        "source": "agy usage --json"
      }
    }
  },
  "events": [
    {
      "ts": "2026-12-30T12:00:00+07:00",
      "profile": "acct_free_1",
      "pool": "flow:nb3_1k",
      "event": "success",
      "job_id": "img_example_0001"
    }
  ]
}
```

### 5.2 Model IDs ที่ Expose ให้ User / Agent

#### 5.2.1 Auto Aliases

| Model ID | ความหมาย | Resolution เป้าหมาย |
|---|---|---|
| `image-auto` | เลือก platform/profile ที่ดีที่สุดอัตโนมัติตามนโยบาย routing | 1K (ค่าเริ่มต้น) |
| `nano-banana-3` | Nano Banana 3 ผ่าน auto routing | 1K |
| `nano-banana-3-2k` | Nano Banana 3 native 2K ผ่าน auto routing | 2K |
| `nano-banana-2.1` | Nano Banana 2.1 สำหรับงานเร็ว/แก้ไข | ตาม Flow standard output |
| `nano-banana-2-lite` | Nano Banana 2 Lite สำหรับงานเร็ว/ปริมาณมาก | ตาม Flow standard output |

#### 5.2.2 Explicit Platform-Pinned IDs

| Model ID | Platform | ใช้ pool |
|---|---|---|
| `flow/nano-banana-3` | Google Flow | `flow:nb3_1k` |
| `flow/nano-banana-3-2k` | Google Flow | `flow:nb3_2k` |
| `flow/nano-banana-2.1` | Google Flow | `flow:nb2_shared` |
| `flow/nano-banana-2-lite` | Google Flow | `flow:nb2_shared` |
| `gemini-web/nano-banana-3` | Gemini Apps Web | `gemini:compute_5h` |
| `antigravity/nano-banana-pro` | Google Antigravity (Phase 2) | Antigravity personal pool |

### 5.3 Routing Priority & Account Drain Policy

#### 5.3.1 หลักการ Drain

- Free profiles ถูกใช้ก่อนสำหรับงาน 1K เพื่อสงวน AI Plus ไว้ให้งาน 2K native
- ภายในกลุ่มเดียวกันใช้ทีละ profile จนโควตาหมดก่อนเปลี่ยน (ตัวที่เหลือน้อยสุดแต่ยังพอไปก่อน) และข้าม profile ที่ `needs_login` หรือถูก lock
- ห้ามใช้ paid overage หรือ AI Credits แม้ทุก pool จะหมด

#### 5.3.2 1K: `nano-banana-3` หรือ `image-auto`

1. **Google Flow — Free profiles ก่อน**: ใช้ `flow:nb3_1k` ของ `acct_free_1`, `default`, `free_2` (และ `pending_login` เมื่อ login แล้ว) ให้ครบ 20/day ต่อ profile
2. **Google Flow — AI Plus**: ใช้ `flow:nb3_1k` ของ `plus_1`, `plus_2` 150/day ต่อ profile (profile tier อื่นที่มีสิทธิ์ใช้ pool เดียวกันให้เข้าตามลำดับชั้น quota)
3. **Fallback — Gemini Apps Web**: เลือก profile ที่ไม่ติดงานอยู่ใน active chat tabs ก่อน, เปิด fresh chat ที่ `/app` หรือ `Sidebar > Images`, ใช้ `Auto` หรือ `Helium Low`, ขอ 1K และดาวน์โหลด full-size ตาม plan
4. **Fallback — Google Antigravity (Phase 2 เท่านั้น)**: ใช้ได้เฉพาะเมื่อ remaining quota ของ personal Antigravity pool **>25%**; ถ้า ≤25% ให้ข้าม
5. ถ้าไม่มีปลายทางเหลือ → `429 media_quota_exhausted`

#### 5.3.3 2K Native: `nano-banana-3-2k`

1. **Google Flow — AI Plus / AI Pro / AI Ultra เท่านั้น**: ใช้ `flow:nb3_2k` (AI Plus 75/day, AI Pro 75/day, AI Ultra 300/day) โดยเริ่มจาก profile ที่มี quota มากพอและไม่ lock; **ห้ามใช้ Free**
2. **Fallback — Gemini Apps Web — AI Plus / AI Pro / AI Ultra เท่านั้น**: ใช้ 2K full-size download (AI Plus preview 1K แต่ download 2K; AI Pro/Ultra preview และ download 2K)
3. ถ้าหมดทั้งสองทาง → `429 media_quota_exhausted`

#### 5.3.4 High-Volume Drafts / Batches: `nano-banana-2.1` หรือ `nano-banana-2-lite`

1. **Google Flow — `flow:nb2_shared`**: ใช้ Free profiles ก่อน 400/day ต่อ profile
2. **Google Flow — AI Plus ขึ้นไป**: ใช้ 1,000/day ต่อ profile (pool ร่วมกันระหว่าง 2.1 และ 2 Lite)
3. ถ้า pool หมด → `429 media_quota_exhausted` (ไม่สลับไปโมเดลอื่นอัตโนมัติ เพราะเป็น explicit model)
4. หากผู้ใช้ต้องการให้ router เลือกโมเดลอื่นแทน ให้ส่ง `image-auto` หรือ `nano-banana-3` มาเอง

#### 5.3.5 Explicit Platform / Profile Override

- Model ID ที่ขึ้นต้นด้วย `flow/`, `gemini-web/`, `antigravity/` ต้องอยู่บน platform นั้นเท่านั้น; ถ้า pool ของ platform นั้นหมด ให้คืน `429` โดยไม่ข้าม platform
- ถ้าระบุ `profile` override ต้องใช้เฉพาะ profile นั้น; ถ้า lock อยู่หรือ `needs_login` ให้คืน error ที่เหมาะสม (`409 profile_locked` / `409 needs_login`) ไม่แอบข้ามไป profile อื่น
- Auto aliases เท่านั้นที่ข้าม platform ได้ตามลำดับข้างต้น

#### 5.3.6 Decision Summary

```text
request model
  ├─ image-auto / nano-banana-3 (1K)
  │    → Flow Free (nb3_1k) → Flow Plus (nb3_1k)
  │    → Gemini Web fresh chat (Auto/Helium Low)
  │    → Antigravity ถ้า quota >25% (Phase 2)
  │    → 429
  ├─ nano-banana-3-2k
  │    → Flow Plus/Pro/Ultra (nb3_2k)
  │    → Gemini Web Plus/Pro/Ultra (2K download)
  │    → 429
  ├─ nano-banana-2.1 / nano-banana-2-lite
  │    → Flow Free nb2_shared → Flow Plus+ nb2_shared → 429
  ├─ flow/*     → Flow pools ตามโมเดลรายการข้างต้นเท่านั้น
  ├─ gemini-web/* → Gemini Web เท่านั้น
  └─ antigravity/* → Antigravity เท่านั้น (Phase 2, quota >25%)
```

---

## 6. API Contract & Quota Dashboard Spec

### 6.1 `GET /v1/media/models`

คืนรายการ model ที่ expose ทั้ง alias และ platform-pinned พร้อม capabilities, resolutions, aspect ratios และ `remaining_capacity` รวมจากทุก profile (snapshot จาก ledger/worker; ค่าตัวเลขในตัวอย่างคือข้อมูล ณ วันที่เอกสาร)

```json
{
  "object": "list",
  "generated_at": "2026-12-30T12:00:00+07:00",
  "data": [
    {
      "id": "nano-banana-3",
      "type": "alias",
      "platform": "auto",
      "capabilities": [
        "text-to-image",
        "image-edit",
        "transparent-png",
        "object-extraction",
        "reference-images-up-to-14",
        "styles"
      ],
      "resolutions": ["1K", "2K"],
      "aspect_ratios": ["1:1", "16:9", "9:16"],
      "remaining_capacity": {
        "unit": "images/day",
        "1K_flow": 360,
        "2K_flow": 150,
        "gemini_web": "shared_compute_pool"
      }
    },
    {
      "id": "nano-banana-3-2k",
      "type": "alias",
      "platform": "auto",
      "capabilities": [
        "text-to-image",
        "native-2k",
        "transparent-png",
        "object-extraction",
        "reference-images-up-to-14"
      ],
      "resolutions": ["2K"],
      "aspect_ratios": ["1:1", "16:9", "9:16"],
      "remaining_capacity": {
        "unit": "images/day",
        "2K_flow": 150,
        "gemini_web_profiles": ["plus_1", "plus_2"]
      }
    },
    {
      "id": "flow/nano-banana-3",
      "type": "platform",
      "platform": "flow",
      "capabilities": [
        "text-to-image",
        "image-edit",
        "transparent-png",
        "object-extraction",
        "reference-images-up-to-14",
        "styles"
      ],
      "resolutions": ["1K"],
      "aspect_ratios": ["1:1", "16:9", "9:16"],
      "remaining_capacity": {
        "unit": "images/day",
        "1K": 360
      }
    },
    {
      "id": "flow/nano-banana-2.1",
      "type": "platform",
      "platform": "flow",
      "capabilities": ["text-to-image", "image-edit", "fast-standard"],
      "resolutions": ["standard"],
      "aspect_ratios": ["1:1", "16:9", "9:16"],
      "remaining_capacity": {
        "unit": "images/day",
        "standard": 3200,
        "shared_with": ["flow/nano-banana-2-lite"]
      }
    },
    {
      "id": "gemini-web/nano-banana-3",
      "type": "platform",
      "platform": "gemini_web",
      "capabilities": [
        "text-to-image",
        "transparent-png",
        "animated-gif-paid-plans"
      ],
      "resolutions": ["1K", "2K"],
      "aspect_ratios": ["1:1", "16:9", "9:16"],
      "remaining_capacity": {
        "unit": "compute-pool",
        "status": "available",
        "shared_with": ["chat", "tasks", "deep_research", "file_uploads"]
      }
    }
  ]
}
```

> หมายเหตุ: รายการ `aspect_ratios` ในตัวอย่างเป็นค่าที่ worker ต้อง probe จาก UI จริงและส่งกลับใน capability payload; ควรแทนที่ด้วยค่าที่รองรับจริงต่อโมเดลตอน implement

### 6.2 `GET /v1/media/quota`

คืนสรุปรวมต่อ platform และรายละเอียดต่อ profile (ตัวอย่างย่อ; `profiles` จริงต้องมีครบทั้ง 6 profiles รวม `needs_login`)

```json
{
  "generated_at": "2026-12-30T12:00:00+07:00",
  "platforms": {
    "flow": {
      "profiles_total": 6,
      "profiles_ready": 5,
      "profiles_needs_login": 1,
      "pools": {
        "flow:nb3_1k": {
          "used": 0,
          "limit": 360,
          "remaining": 360,
          "resets_at": null
        },
        "flow:nb3_2k": {
          "used": 0,
          "limit": 150,
          "remaining": 150,
          "resets_at": null
        },
        "flow:nb2_shared": {
          "used": 0,
          "limit": 3200,
          "remaining": 3200,
          "resets_at": null
        }
      },
      "video_credits": [
        {
          "profile": "plus_1",
          "credits": 250
        },
        {
          "profile": "plus_2",
          "credits": 222
        },
        {
          "profile": "acct_free_1",
          "credits": 50
        },
        {
          "profile": "default",
          "credits": 50
        },
        {
          "profile": "free_2",
          "credits": 50
        },
        {
          "profile": "pending_login",
          "credits": null
        }
      ]
    },
    "gemini_web": {
      "profiles_ready": 5,
      "profiles_needs_login": 1,
      "shared_with": ["chat", "tasks", "deep_research", "file_uploads"],
      "status": "available"
    },
    "antigravity": {
      "phase": 2,
      "status": "not_configured",
      "profiles": []
    }
  },
  "profiles": [
    {
      "profile": "plus_1",
      "plan": "AI Plus",
      "status": "ok",
      "needs_login": false,
      "flow_credits": 250,
      "pools": {
        "flow:nb3_1k": {
          "used": 0,
          "limit": 150,
          "remaining": 150,
          "resets_at": null
        },
        "flow:nb3_2k": {
          "used": 0,
          "limit": 75,
          "remaining": 75,
          "resets_at": null
        },
        "flow:nb2_shared": {
          "used": 0,
          "limit": 1000,
          "remaining": 1000,
          "resets_at": null
        },
        "flow:upscale_2k": {
          "used": 0,
          "limit": 500,
          "remaining": 500,
          "resets_at": null
        }
      },
      "gemini_web": {
        "compute_5h": {
          "status": "available",
          "resets_at": null
        },
        "weekly": {
          "status": "available",
          "resets_at": null
        },
        "download_resolution": "2K",
        "batch_limit": 4
      },
      "antigravity": {
        "status": "not_configured"
      }
    },
    {
      "profile": "pending_login",
      "plan": "unknown",
      "status": "needs_login",
      "needs_login": true,
      "flow_credits": null,
      "pools": {
        "flow:nb3_1k": {
          "used": 0,
          "limit": null,
          "remaining": null,
          "resets_at": null
        },
        "flow:nb3_2k": {
          "used": 0,
          "limit": null,
          "remaining": null,
          "resets_at": null
        },
        "flow:nb2_shared": {
          "used": 0,
          "limit": null,
          "remaining": null,
          "resets_at": null
        }
      },
      "gemini_web": {
        "compute_5h": {
          "status": "needs_login",
          "resets_at": null
        },
        "weekly": {
          "status": "needs_login",
          "resets_at": null
        },
        "download_resolution": null,
        "batch_limit": null
      },
      "antigravity": {
        "status": "not_configured"
      }
    }
  ]
}
```

### 6.3 `POST /v1/images/generations`

Request (OpenAI-compatible + media extensions):

```json
{
  "model": "image-auto",
  "prompt": "A simple geometric test pattern on a plain background",
  "n": 1,
  "size": "1024x1024",
  "aspect_ratio": "1:1",
  "resolution": "1K",
  "response_format": "b64_json",
  "reference_images": [],
  "profile": null,
  "platform": null
}
```

| Field | Type | คำอธิบาย |
|---|---|---|
| `prompt` | string | required |
| `model` | string | default `image-auto`; รองรับ alias และ platform-pinned IDs ในข้อ 5.2 |
| `size` | string | optional pixel size ที่ต้องการ (OpenAI-compatible) |
| `aspect_ratio` | string | optional เช่น `1:1`, `16:9`, `9:16` |
| `resolution` | string | `1K` หรือ `2K` (2K ใช้ได้ตาม plan/model) |
| `n` | integer | จำนวนภาพ (ผลลัพธ์อาจถูก batch ตาม platform limits) |
| `response_format` | string | `b64_json` หรือ `url` (local file URL) |
| `reference_images` | string[] | optional reference URLs/paths สำหรับ edit |
| `profile` | string\|null | optional override เจาะจง profile |
| `platform` | string\|null | optional override `flow`, `gemini_web`, `antigravity` |

Response (ตัวอย่างเมื่อ route ไป `acct_free_1` ซึ่งเป็น Free profile ตาม drain policy):

```http
HTTP/1.1 200 OK
Content-Type: application/json
x-gateway-meta: {"platform":"flow","profile":"acct_free_1","model":"flow/nano-banana-3","pool":"flow:nb3_1k","pool_remaining":19,"resets_at":"2026-12-31T08:15:00+07:00"}
```

```json
{
  "created": 1798608000,
  "data": [
    {
      "b64_json": "<BASE64_PNG_PLACEHOLDER>"
    }
  ]
}
```

- ถ้า `response_format` เป็น `url` ให้คืน local file URL เช่น `http://127.0.0.1:<port>/media/files/<job_id>.png` หรือ `file:///...` ตามนโยบายไฟล์ของ gateway
- Header `x-gateway-meta` ต้องมี `platform`, `profile`, `model`, `pool`, `pool_remaining`, `resets_at` ทุกครั้งที่สำเร็จ
- เมื่อ quota หมดให้คืน `429`:

```json
{
  "error": {
    "type": "media_quota_exhausted",
    "code": "media_quota_exhausted",
    "message": "All eligible zero-credit media pools are exhausted; paid overage is disabled"
  }
}
```

### 6.4 `POST /v1/images/edits`

Content-Type: `multipart/form-data`

| Field | Type | คำอธิบาย |
|---|---|---|
| `image` | file | required; ภาพต้นฉบับ |
| `reference_images` | file[] | optional; ingredients เพิ่มเติม (NB3 รวมสูงสุด 14 references) |
| `prompt` | string | required; คำสั่งแก้ไข |
| `model` | string | default `nano-banana-3` หรือ `image-auto` |
| `resolution` | string | `1K` / `2K` |
| `aspect_ratio` | string | optional |
| `n` | integer | optional |
| `response_format` | string | `b64_json` / `url` |
| `profile` | string | optional override |
| `platform` | string | optional override |

Response เหมือน `POST /v1/images/generations` (รวม `x-gateway-meta`)

- Flow ใช้ ingredient/edit workflow ของ Standard Prompt Box Mode
- Gemini Web ใช้ file upload + fresh chat เมื่อ model pinned เป็น `gemini-web/nano-banana-3`
- ต้องตรวจ file type/size และปฏิเสธ reference เกินความสามารถของโมเดลก่อนส่งเข้า browser

### 6.5 `POST /v1/media/profiles/:profile/login`

Request:

```json
{
  "timeout_seconds": 300
}
```

Response (`202 Accepted`):

```json
{
  "profile": "pending_login",
  "status": "awaiting_manual_login",
  "mode": "headed",
  "login_session_id": "login_example_0001",
  "target_urls": [
    "https://flow.google.com",
    "https://gemini.google.com/app"
  ],
  "expires_at": "2026-12-30T12:05:00+07:00"
}
```

- Worker จะ release headless lock ของ profile ก่อนเปิด headed browser
- หลัง login เสร็จ สถานะจะเปลี่ยนเป็น `ok` หรือ `needs_login` และปรากฏใน `GET /v1/media/quota`
- Endpoint นี้ต้องอยู่ใต้ auth/bind เดียวกับ admin routes ของ gateway และไม่เปิดสู่สาธารณะ

CLI ที่สอดคล้องกัน: `node cli.js --media-login <profile>`

### 6.6 Reserved — Phase 3 Video Endpoints

#### `POST /v1/videos/generations`

```json
{
  "model": "flow/omni-flash-1.2",
  "prompt": "A simple camera pan across a geometric test scene",
  "aspect_ratio": "16:9",
  "resolution": "720p",
  "duration": 5,
  "profile": "plus_1"
}
```

Response (`202 Accepted`):

```json
{
  "id": "vid_example_0001",
  "object": "video.generation",
  "status": "queued",
  "model": "flow/omni-flash-1.2",
  "created": 1798608000,
  "estimated_credits": 15
}
```

#### `GET /v1/videos/:id`

```json
{
  "id": "vid_example_0001",
  "object": "video.generation",
  "status": "completed",
  "model": "flow/omni-flash-1.2",
  "video_url": "http://127.0.0.1:<port>/media/files/vid_example_0001.mp4",
  "gateway_meta": {
    "platform": "flow",
    "profile": "plus_1",
    "model": "flow/omni-flash-1.2",
    "credits_spent": 15,
    "credits_remaining": 235
  }
}
```

- `status`: `queued` | `generating` | `completed` | `failed` | `blocked_paid_action`
- ใช้ Google Flow Credits และ router/ledger เดียวกัน โดยเพิ่ม pool `flow:video_credits`
- ห้าม execute video jobs ก่อน Phase 3

### 6.7 PWA Quota Dashboard Cards

เพิ่มแท็บ/การ์ด Quota ใน `pwa/public` โดยดึงจาก `GET /v1/media/quota` และ `GET /v1/media/models`:

| Card | ข้อมูลที่แสดง |
|---|---|
| Overview | จำนวน profiles `ready` / `needs_login`, total remaining ต่อ pool, สถานะ service |
| Flow | การ์ดต่อ profile: plan, Flow video credits, progress bar ของ `flow:nb3_1k`, `flow:nb3_2k`, `flow:nb2_shared`, `flow:upscale_2k` (used/limit/remaining/resets_at) |
| Gemini Web | สถานะ `compute_5h` และ weekly, download resolution, batch limit, หมายเหตุ shared กับ Chat |
| Antigravity | สถานะ Phase 2 / `agy usage --json`, quota %, แสดง disabled จนถึง Phase 2 |
| Profiles needing login | ปุ่ม `Login` เรียก `POST /v1/media/profiles/:profile/login` และแสดงสถานะ `awaiting_manual_login` |
| Safety banner | แสดงข้อความชัดเจนว่า "Paid overage / Google One AI Credits ถูกปิดใน Media Gateway" |

---

## 7. Phased Implementation Plan (Small Testable Milestones)

### 7.1 Phase 1A — Python Patchright Image Worker (`google_flow_video`)

**เป้าหมาย:** worker รับงาน image generation/edit ผ่าน Standard Flow Prompt Box Mode และ Gemini Web fresh chat ได้ พร้อม inspector ที่เชื่อถือได้

**Deliverables:**

- Worker service ใหม่ (`scripts/media_worker.py`) รับ local HTTP/JSON job เฉพาะ loopback
- `flow_image.py`:
  - Standard Flow Prompt Box Mode (Agent OFF, ไม่กด Approve)
  - model selector: `flow/nano-banana-3`, `flow/nano-banana-3-2k`, `flow/nano-banana-2.1`, `flow/nano-banana-2-lite`
  - aspect ratio, resolution 1K/2K, prompt, reference images/ingredients สูงสุด 14 สำหรับ NB3
  - guard: abort ถ้า Agent toggle ไม่ OFF, ถ้าพบ retired model, ถ้าต้องคลิกปุ่มใน blocklist
  - ตรวจ plan eligibility ก่อน generate; 2K native ห้ามทำงานบน Free
  - ดาวน์โหลดไฟล์ผลลัพธ์จริงและตรวจ resolution
- `gemini_web_image.py`:
  - เปิด fresh chat `/app` หรือ `Sidebar > Images`
  - ใช้ `Auto` (หรือ `Helium Low` บน AI Plus)
  - ส่ง prompt, รอผล, ดาวน์โหลด full-size ตาม plan (AI Plus ต้องได้ 2K download)
  - รองรับ batch ตาม plan limit (4 หรือ 10)
  - ตรวจ `Settings > Usage limits` และ banner rate-limit
- `media_quota_probe.py`: unified inspector ของ plan tier, Flow video credits, Gemini usage status, session redirect `/about` → `needs_login`
- Per-profile `flock` ที่ `~/.google_flow_video/profiles/<profile>.lock` ครอบทุก browser operation
- `refresh_sessions.py` แตะทั้ง `flow.google.com` และ `gemini.google.com/app`

**ผลลัพธ์ที่ต้องทดสอบได้:**

- Unit tests ของ selector/guard ด้วย saved DOM fixtures โดยไม่ใช้ credential จริง
- Smoke test 1 ภาพต่อ model/plan ที่เลือก (เช่น Free profile สำหรับ 1K และ NB2.1) ตรวจว่า 0 Flow credits ถูกใช้ และไม่มีการกด Approve
- Login flow: profile `needs_login` เปิด headed ได้, ปล่อย lock ถูกต้อง, ตรวจ plan/session หลังปิดได้

### 7.2 Phase 1B — Local Quota Ledger & Smart Router (`CoderBhoid-gemini-bridge`, branch `feat/media-gateway`)

**เป้าหมาย:** routing/quota logic ทำงานได้โดยไม่แตะ browser จริงใน unit tests

**deliverables:**

- `lib/media-quota.js`
  - load/save atomic ที่ `~/.local/state/gemini-bridge/media-quota.json`
  - schema ต่อ profile/pool, timestamps, rolling 24h reset, Gemini 5h status, video credits (อ่านอย่างเดียวใน Phase 1)
  - merge UI state + local log, mark exhausted/reactive self-heal
- `lib/media-router.js`
  - resolve alias และ platform-pinned IDs
  - เลือกลำดับ profile ตาม drain policy (Free-first 1K, Plus-only 2K, Free-first `flow:nb2_shared`, Gemini fallback, Antigravity >25%)
  - per-profile queue + ตรวจ lock status กับ worker; retry profile/platform ถัดไป
  - คืน `429 media_quota_exhausted` เมื่อหมด; ห้าม overage
- Per-profile flock coordinator (worker เป็นเจ้าของ OS `flock`, router เป็นเจ้าของ request queue/status integration)
- Unit tests (`test/media-quota.test.js`, `test/media-router.test.js`) ใช้ temp state dir และ mock worker

**ผลลัพธ์ที่ต้องทดสอบได้:**

- Free profile ถูกใช้ก่อน Plus สำหรับ `nano-banana-3` 1K
- `nano-banana-3-2k` ไม่แตะ Free และ fallback ไป Gemini Web Paid เท่านั้น
- `flow:nb2_shared` รวมยอด 2.1 + 2 Lite ต่อบัญชี
- reactive quota banner ทำให้ pool exhausted และ retry ไป profile ถัดไป
- Antigravity ถูกข้ามเมื่อ quota ≤25%
- ไม่มี path ใดเรียก paid action/upgrade

### 7.3 Phase 1C — HTTP Gateway Endpoints + PWA Quota Dashboard

**เป้าหมาย:** เรียกใช้งานผ่าน API และดู quota ได้จาก PWA

**deliverables:**

- เพิ่ม routes ใน `cli.js`:
  - `GET /v1/media/models`
  - `GET /v1/media/quota`
  - `POST /v1/images/generations`
  - `POST /v1/images/edits`
  - `POST /v1/media/profiles/:profile/login`
- CLI login wrapper (`--media-login <profile>`)
- PWA quota cards/tab ใน `pwa/public` ตามข้อ 6.7
- Contract tests ด้วย mock worker/router (ไม่เรียก browser/ไม่ได้ใช้ quota จริง)

**ผลลัพธ์ที่ต้องทดสอบได้:**

- Endpoint คืน schema ตรงตามข้อ 6 (รวม `x-gateway-meta`)
- PWA แสดง quota ต่อ platform/profile/reset time และปุ่ม login สำหรับ `needs_login`
- Media endpoints ไม่รบกวน chat endpoints และไม่แก้ routing ของ chat

### 7.4 Phase 2 — Google Antigravity Image Adapter

**เป้าหมาย:** เพิ่ม service ที่ 3 เป็น fallback/choice หลัง Phase 1 ผ่านเกณฑ์

**deliverables:**

- `antigravity_image.py`:
  - รองรับ `antigravity/nano-banana-pro` (built-in tool)
  - backend `ag/gemini-3.1-flash-image` ผ่าน `antigravity-bridge2` router
  - ตรวจ quota ด้วย `agy usage --json`
- เพิ่ม `antigravity` ใน `/v1/media/models`, `/v1/media/quota`, PWA
- Routing ใช้ Antigravity เฉพาะเมื่อ remaining quota >25%
- Unit tests ของ parser `agy usage --json`, threshold >25%, และ schema mapping

**ผลลัพธ์ที่ต้องทดสอบได้:**

- `GET /v1/media/quota` แสดง Antigravity quota/status
- เมื่อ quota ≤25% router ไม่เลือก Antigravity
- explicit `antigravity/nano-banana-pro` ทำงานเฉพาะเมื่อ profile พร้อมและ eligible

### 7.5 Phase 3 — Video Generation Gateway

**เป้าหมาย:** เปิด `/v1/videos/generations` และ `/v1/videos/:id` บน profile/credit router เดียวกัน

**deliverables:**

- Video adapter ใหม่/extend `google_flow_video` โดย reuse video automation ที่มีอยู่
- เพิ่ม `flow:video_credits` ledger และ credit accounting ต่อ profile
- Route ตามข้อ 6.6, async job store, status polling
- Safety guard: duration/resolution ตาม plan, ไม่คลิก upgrade/overage, ไม่ใช้ credits เกิน allowance
- Contract tests + mocked worker tests ก่อนอนุมัติ real credit smoke test

**ผลลัพธ์ที่ต้องทดสอบได้:**

- `POST /v1/videos/generations` คืน `202` และ `GET /v1/videos/:id` เปลี่ยนสถานะจนจบ
- Credit ledger ลดลงตรงกับ `credits_spent` และไม่แตะ still-image pools
- Video jobs ใช้ profile lock เดียวกันและไม่ block งาน image เกินจำเป็น

---

## 8. Risks, Gotchas, and Mitigations

| ความเสี่ยง / Gotcha | ผลกระทบ | มาตรการลดความเสี่ยง |
|---|---|---|
| DOM selector drift ของ Flow / Gemini Web | worker คลิกผิดหรือหา element ไม่เจอ | รวม selector ไว้ที่ config เดียว, มี fixture tests, fail loudly ด้วย `selector_drift`, ห้าม blind click |
| ไฟล์ profile/ledger อยู่บน OneDrive | file lock ชน, Chromium user_data_dir เสียหาย | เก็บ profiles ที่ `~/.google_flow_video/profiles` และ ledger ที่ `~/.local/state/gemini-bridge`; OneDrive เก็บแค่ code/docs |
| Google login challenge / 2FA / Passkey / redirect `/about` | profile ใช้งานไม่ได้ทันที | ตรวจ `needs_login`, เปิด headed login ผ่าน endpoint/CLI, ปล่อย lock ก่อน, keepalive ทั้งสองโดเมน |
| Peak-hour Free limits | Free quota หมดเร็วหรือถูก rate limit | ใช้ rolling 24h ต่อ pool ตามจริง, reactive banner mark exhausted, drain Free ก่อน Plus ตามนโยบาย |
| Shared Google One AI Credits overage | เกิดค่าใช้จ่ายโดยไม่ตั้งใจ | blocklist คำ/pุ่มอันตรายก่อนคลิกทุกครั้ง, fail closed, ไม่เปิด overage toggle, คืน 429 เมื่อ quota หมด |
| Agent Mode ถูกเรียกโดยไม่ตั้งใจ | เปลือง daily Agent query quota และ model ไม่ตรง | ใช้ Standard Prompt Box Mode, assert Agent OFF, abort ถ้าไม่แน่ใจ, ไม่ fallback ไป Agent อัตโนมัติ |
| Nano Banana Pro ถูก expose บน Flow | เรียก model ที่ retired แล้ว error | prune ออกจาก Flow catalog, worker guard ปฏิเสธ model นี้บน Flow; คงไว้เฉพาะ Antigravity ใน Phase 2 |
| Concurrent Chromium บน profile เดียวกัน | user_data_dir corruption / session พัง | per-profile `flock` ครอบทุก operation, router queue, login ต้อง drain/release lock ก่อน |
| Gemini compute quota ถูกเผาโดยไม่จำเป็น | Chat quota ลดลง | fresh chat, ใช้ Auto/Helium Low, ดาวน์โหลด full-size แทนการรันซ้ำ, ตรวจ Usage limits ก่อน/หลัง |
| Video credits ถูกใช้ก่อน Phase 3 | เสีย Google Flow Credits โดยไม่ตั้งใจ | ซ่อน/ปิด video endpoints และ video models ใน Phase 1–2, worker guard |
| Login endpoint ถูกเปิดสู่สาธารณะ | ความเสี่ยงด้านความปลอดภัย | bind/auth แบบเดียวกับ admin routes ของ `cli.js`, จำกัด loopback, ห้าม expose โดยไม่มี auth |

---

## 9. Definition of Done สำหรับขั้นวางแผนนี้

- มีไฟล์ `docs/MEDIA_GATEWAY_PLAN.md` ใน branch `feat/media-gateway` worktree เท่านั้น
- ไม่มีการแก้ไข `cli.js`, `lib/*`, `chrome-extension/*`, `pwa/*`, `test/*` หรือไฟล์โค้ดอื่น
- เอกสารครอบคลุม branch strategy, model catalog, profile inventory, architecture, quota ledger, routing, API contract, PWA spec, phased plan และ risks
- ขั้นถัดไป: ขออนุมัติเริ่ม **Phase 1A** (Python Patchright Image Worker) ก่อนเขียนโค้ดจริง
