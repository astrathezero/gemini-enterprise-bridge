# Media Gateway — Progress & Backlog (feat/media-gateway)

Updated: 2026-12-30 (14:52 +07:00)

## 1. Completed (Done & Verified)

- [x] Phase 1A: Python Patchright worker (`media_worker.py`, `flow_image.py`, `gemini_web_image.py`, `media_quota_probe.py`, `media_common.py`) with per-profile flock, Agent OFF guard, retired model block, and 37/37 unit tests.
- [x] Flow full-resolution download upgrade in `flow_image.py` (verified live 1024x1024 JPEG, 0 credits).
- [x] Live Thai infographic test on Flow (10/10 Thai lines accurate with C.A.T.S. + Thai Text Constraints, 0 credits).
- [x] Phase 1B: Hybrid Quota Ledger (`lib/media-quota.js`) + Smart Quota Router (`lib/media-router.js`) + 18/18 unit tests.
- [x] Phase 1C (Core HTTP & CLI): `lib/media-http.js` (including Auto Thai Text Guard Set B), `cli.js` routes (`/v1/images/generations`, `/v1/media/models`, `/v1/media/quota`, `/v1/media/probe`, `/v1/media/profiles/:profile/login`, `/v1/media/files/:id`), `--media-quota`, `--media-login`, 12/12 HTTP tests, 613/613 full repo tests, and live End-to-End verification (`media_worker.py` + `cli.js` + Flow).
- [x] POST `/v1/images/edits` (multipart/form-data + reference_images สูงสุด 14 รูปสำหรับ Nano Banana 3) เพื่อรองรับงานแนบรูปคนจริง/โลโก้ เช่น งานสร้างสื่อหรืออีบุ๊ก
- [x] Convenience launcher / keepalive: เพิ่ม script เปิด `media_worker.py` คู่กับ bridge (เช่น `npm run media:worker`) และตรวจให้ `refresh_sessions.py` แตะทั้ง flow.google.com และ gemini.google.com/app
- [x] Active chat profile awareness: ส่ง `getActiveChatProfiles` จาก TabPool ของ `cli.js` เข้า MediaRouter เพื่อให้ Gemini Web fallback เลี่ยงโปรไฟล์ที่กำลังเปิดแชทอยู่จริง
- [x] Phase 2: Google Antigravity Image Adapter (service ตัวที่ 3 — `antigravity/nano-banana-pro`, `agy usage --json`, กฎ quota > 25%)
- [x] Phase 3: Video Generation Gateway (`POST /v1/videos/generations`, `GET /v1/videos/:id`, `flow:video_credits`)
- [x] สร้าง PWA Quota Dashboard ใน `pwa/public` (Overview, Flow pools progress bars, Gemini Web status, Antigravity status, ปุ่ม Login สำหรับ needs_login, Safety banner)
- [x] Synced `POST /v1/media/probe` for all 7 profiles (plus_1, acct_free_1, default, free_3, free_2, plus_2, pending_login) plus Antigravity; 7/7 profiles ready (0 needs_login) after opening Flow on free_3 and free_2 via `--media-login`.
- [x] Bug fix: fixed `--media-login` default `--timeout` handling in `cli.js` (`timeoutRaw == null ? 300 : Number(timeoutRaw)`) so omitting `--timeout` defaults to 300s instead of failing with `Number(null) === 0`, plus regression test in `test/media-http.test.js`.
- [x] Live 2K native verification on AI Plus (Google Flow `flow/nano-banana-3-2k`, `2048x2048`): routed to `plus_1` (AI_PLUS), `flow:nb3_2k` decremented 75 -> 74, 0 video credits used, Free profiles untouched; verified native `2048x2048` JPEG (2.2 MB).
- [x] Live Gemini Web fallback verification (`gemini-web/nano-banana-3`, 1K & 2K requests) + hardening in `gemini_web_image.py` (mode picker sidebar guard + EN/TH labels, `>=512px` image filter, DOM `<canvas>` fallback for revoked `blob:` URLs, `mattooltip`/`data-test-id` + lightbox Download button tuning). Note: Gemini Web Auto/Fast low-compute mode serves `864x1152` PNG (~1MP); use Google Flow `flow/nano-banana-3-2k` for true `2048x2048` 2K native.

## 2. Deferred / Saved For Later (เก็บไว้ทำภายหลัง — ห้ามลืม)

- [x] ทดสอบ live 2K native บนโปรไฟล์ AI Plus (`plus_1`) ยืนยันแล้ว — ดาวน์โหลดได้ native `2048x2048` JPEG (2.2 MB) ผ่าน Google Flow `flow/nano-banana-3-2k` โดยไม่แตะ Free profile (0 video credits)
- [x] ทดสอบ live smoke test ฝั่ง Gemini Web fallback (`gemini_web_image.py` / `gemini-web/nano-banana-3`) ทั้ง 1K และ 2K ยืนยันแล้ว — Auto/Fast fallback ส่งออก `864x1152` PNG (หากต้องการ 2048px 2K จริงให้ใช้ Google Flow `flow/nano-banana-3-2k`)

## 3. Essential Next Tasks (งานจำเป็นที่ทำก่อนได้ทันที)

- [x] All planned phases (Phase 1A–1C, Phase 2, Phase 3, PWA Dashboard, 7-profile probe sync, `--timeout` fix) and all live verifications (Section 2) are complete on `feat/media-gateway` (optional next step: merge `feat/media-gateway` into `main` and add a LaunchAgent for `media_worker.py` on port 3199 if always-on auto-start is desired).

## 4. Detailed Implementation & Verification Log

### Branch & Commits

- Branch: `feat/media-gateway` in `CoderBhoid-gemini-bridge-media-gateway` (base commit `bedbad7`, plus `--timeout` fix and this TODO update), paired with the Python Patchright worker in `google_flow_video/scripts/`.

### Architecture & Files

- **Python Patchright Worker** (`google_flow_video/scripts/`):
  - `media_common.py` — per-profile `flock`, financial safety blocklist, plan specs.
  - `media_quota_probe.py` — EN/TH Flow + Gemini Web quota probe, manual headed login.
  - `flow_image.py` — Nano Banana 3 1K/2K, NB 2.1 / 2 Lite, Agent OFF guard, full-resolution download.
  - `gemini_web_image.py` — Gemini Web image generation and 1K/2K download.
  - `antigravity_image.py` — `agy usage --json`, quota >25% guard.
  - `flow_video.py` — `flow/omni-flash-1.2`, `flow/veo-3.1-lite` credit/plan/duration guards.
  - `media_worker.py` — loopback HTTP worker on `127.0.0.1:3199` with `/health`, `/probe`, `/generate`, `/generate-video`, `/login`.
  - `refresh_sessions.py`.
- **Node.js Media Gateway** (`CoderBhoid-gemini-bridge-media-gateway`):
  - `lib/media-quota.js` — hybrid ledger at `~/.local/state/gemini-bridge/media-quota.json`, 24h rolling Flow windows, video credit deduction isolated from still-image pools.
  - `lib/media-router.js` — Smart Router: Free Flow → Paid Flow → Gemini Web (avoiding active chat tabs) → Antigravity >25%; explicit platform/profile pin isolation; reactive self-healing.
  - `lib/media-http.js` — OpenAI-compatible `/v1/images/generations`, `/v1/images/edits` (multipart up to 14 refs), Auto Thai Text Guard Set B, `/v1/videos/generations` (202 async) + `/v1/videos/:id` polling, `/v1/media/models`, `/v1/media/quota`, `/v1/media/probe`, `/v1/media/profiles/:profile/login`, `/v1/media/files/:id`.
  - `cli.js` — `--media-quota`, `--media-login`, `BRIDGE_MEDIA_WORKER_URL`, active chat profile awareness.
  - `package.json` — `media:worker` script.
- **PWA Media Quota Dashboard** (`pwa/public/`): Console / Media Quota tabs, Safety banner (paid overage disabled), Overview metrics, Needs Login list with one-click Login, Flow per-profile pool progress bars, Gemini Web status, Antigravity 25% threshold bar, Models catalog, `sw.js` cache v3.

### Synced Live Quota Snapshot (2026-12-30)

- 7/7 profiles ready, 0 needs_login: `plus_1` (AI_PLUS, 250 cr), `plus_2` (AI_PLUS, 222 cr), `acct_free_1` (FREE, 50 cr), `default` (FREE, 50 cr), `free_3` (FREE, 50 cr), `free_2` (FREE, 50 cr), `pending_login` (FREE, 50 cr).
- Aggregate pools: `flow:nb3_1k` 399/400, `flow:nb3_2k` 150/150, `flow:nb2_shared` 4000/4000, `flow:upscale_2k` 2000/2000, Flow Video Credits 722, Gemini Web 7/7 available, Antigravity 72.97% (eligible, resets `2027-01-03T04:15:58Z`).

### Verification Summary

- Python worker: 54/54 unit tests + `py_compile` passed.
- Node.js gateway: 633/633 tests (including 27 media-gateway + 23 media-http tests) and `cli.js --test` passed.
- Live E2E verified: Flow 1K JPEG download (1024x1024, 0 credits), Flow 2K native (`2048x2048` JPEG, 0 credits), Gemini Web 1K/2K fallback (`864x1152` PNG), Thai infographic (10/10 lines accurate with Thai Text Guard), 7-profile + Antigravity probe sync.
