# Always-On Headless Deployment (Docker + noVNC)

Run **Gemini Bridge** inside a Docker container with a real Chromium browser under Xvfb and a noVNC web desktop. You sign in **once** through noVNC, close the noVNC tab, and leave the container running in the background — no need to keep Chrome open on your desktop.

```text
docker container (gemini-bridge)
├── Xvfb + fluxbox          virtual display (:99, 1280x800)
├── x11vnc + noVNC          browser-accessible desktop for login    (:6080)
├── chromium                loads ../chrome-extension, persistent profile in deploy/chrome-data/
├── chromium (2nd account)  only with BRIDGE_URLS_2, own login in deploy/chrome-data/account-2/
└── node /app/cli.js        OpenAI + Anthropic API, WS & PWA        (:8765)
```

The core bridge (`cli.js`, `lib/`, `pwa/`, `chrome-extension/`) is mounted read-only from the repository root, so updating code on the host only requires restarting the container.

---

## Security First

Both the bridge API (`:8765`) and noVNC (`:6080`, unless a password is set) have **no authentication**. The noVNC desktop gives full access to your signed-in browser session — treat it like a password.

- By default, `docker-compose.yml` binds both ports to **`127.0.0.1`**, so nothing is exposed to your LAN or the internet.
- When deploying on a remote Linux server, reach noVNC and the API over an **SSH tunnel**:
  ```bash
  ssh -L 6080:127.0.0.1:6080 -L 8765:127.0.0.1:8765 <you>@<server>
  ```
- If you ever change port `6080` to bind publicly (`6080:6080`), set a strong `noVNC_PASSWORD` in `deploy/.env` **first** and put it behind a firewall/VPN.

---

## Quick Start

```bash
cd deploy
cp .env.example .env
```

By default, `deploy/.env.example` targets **Gemini Enterprise** (`BRIDGE_URLS=https://vertexaisearch.cloud.google/` and `BRIDGE_DEFAULT_PLATFORM="Gemini Enterprise"`). Edit `deploy/.env` if you want to pin your specific app URL or open multiple tabs:

```env
# Default — Google Gemini Enterprise (or paste your full /home/cid/<cid> URL)
BRIDGE_URLS=https://vertexaisearch.cloud.google/
BRIDGE_DEFAULT_PLATFORM="Gemini Enterprise"

# Or multiple tabs at once (multi-tab routing)
# BRIDGE_URLS="https://vertexaisearch.cloud.google/<your-app>/home/cid/<your-cid> https://chatgpt.com https://claude.ai"

# Optional password for noVNC
noVNC_PASSWORD=
```

Build and start the container:

```bash
./reset.sh
```

Then:
1. Open **`http://127.0.0.1:6080`** in your browser (or via SSH tunnel on a remote server).
2. Sign in to your webchat account(s) in the Chromium window. The Gemini Bridge extension is already loaded automatically.
3. Close the noVNC browser tab — Chromium and the bridge stay running inside Docker with your session saved in `deploy/chrome-data/`.
4. Verify end-to-end:
   ```bash
   ./test.sh
   # Or test a specific model ID:
   ./test.sh gemini-enterprise-neon
   ```

Once connected, point OpenCode, Paseo, Claude Code, Cursor, or any OpenAI/Anthropic client at **`http://127.0.0.1:8765`** (Control Panel PWA at `http://127.0.0.1:8765/`).

---

## Two Accounts

Set `BRIDGE_URLS_2` in `deploy/.env` and run `./reset.sh`. A second Chromium opens with its own login, and both connect to the same bridge, which moves new conversations to the other account when one is out of quota.

```env
BRIDGE_URLS=https://vertexaisearch.cloud.google/
BRIDGE_URLS_2=https://vertexaisearch.cloud.google/
```

- Both windows are on the one noVNC desktop, one on top of the other. Pick a window in the bar at the bottom, and sign in to a different account in each.
- Plan about 8 GB of memory for two accounts with a few tabs each.
- After a change to `chrome-extension/`, restart both browsers: `docker exec gemini-bridge supervisorctl restart browser browser2`.

## Using It From Another Computer

Open the tunnel on your own computer and leave it running. Every program there then uses `http://localhost:8765` as if the bridge ran on it. Stop a bridge of its own first, since both want port 8765.

```bash
ssh -N -o ServerAliveInterval=30 -L 8765:127.0.0.1:8765 -L 6080:127.0.0.1:6080 <you>@<server>
```

- `npm run relay` on your computer counts Hydrogen's daily use on the server's bridge. Leave `BRIDGE_USAGE_LOG` unset on your computer, or that file is counted instead.
- Attach files by content, not by path: the bridge cannot see your computer's disk.

---

## Files

| File | Purpose |
| --- | --- |
| `Dockerfile` | Node 22 + Chromium + Xvfb + fluxbox + x11vnc + noVNC + supervisor |
| `docker-compose.yml` | Localhost-bound ports, persistent `chrome-data/` volume, read-only code mounts |
| `supervisord.conf` | Supervises and auto-restarts Xvfb, fluxbox, x11vnc, noVNC, `cli.js`, and Chromium |
| `start-browser.sh` | Waits for Xvfb & bridge, clears stale locks, launches Chromium with the extension & `BRIDGE_URLS` (`BRIDGE_URLS_2` for the second one) |
| `start-vnc.sh` | Launches `x11vnc` with optional password from `noVNC_PASSWORD` |
| `.env.example` | Configuration template (`BRIDGE_URLS`, `BRIDGE_URLS_2`, `noVNC_PASSWORD`, ports, bridge env vars) |
| `reset.sh` | Rebuild & restart (`./reset.sh --clean` also wipes `chrome-data/`) |
| `test.sh` | End-to-end check (`/api/status` → `/v1/models` → `/v1/chat/completions`) |

---

## Useful Commands

```bash
# View live container logs
docker compose logs -f gemini-bridge

# Check individual service logs inside the container
docker exec gemini-bridge tail -n 50 /var/log/bridge.log /var/log/browser.log /var/log/browser2.log

# Restart only the bridge server (e.g. after editing cli.js)
docker exec gemini-bridge supervisorctl restart bridge

# Restart only Chromium
docker exec gemini-bridge supervisorctl restart browser

# Stop the container (keeps login profile in deploy/chrome-data/)
docker compose down

# Full reset including wiping saved Chrome profile
./reset.sh --clean
```
