<div align="center">
  <h1>Gemini Bridge</h1>
  <p><strong>Universal Webchat Harness, OpenAI &amp; Anthropic API Proxy, and Multi-Tab Agent Bridge</strong></p>
  <p>
    Forked from <a href="https://github.com/CoderBhoid/gemini-bridge"><strong>CoderBhoid/gemini-bridge</strong></a> by <strong>Bhoid</strong> (<a href="https://github.com/CoderBhoid">@CoderBhoid</a>)<br />
    Extended by <strong>AstraTheZero</strong> (<a href="https://github.com/astrathezero">@astrathezero</a>)
  </p>
  <p>
    <a href="https://github.com/astrathezero/gemini-enterprise-bridge"><img src="https://img.shields.io/badge/extension-v1.2.3-EC5E27?style=for-the-badge" alt="Extension Version" /></a>
    <a href="https://github.com/CoderBhoid/gemini-bridge"><img src="https://img.shields.io/badge/upstream-CoderBhoid%2Fgemini--bridge-7C3AED?style=for-the-badge&logo=github" alt="Upstream" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green?style=for-the-badge" alt="License" /></a>
    <img src="https://img.shields.io/badge/tests-329%20passing-brightgreen?style=for-the-badge" alt="Tests" />
  </p>
</div>

---

**Gemini Bridge** connects local AI coding agents and developer harnesses (OpenCode, Paseo, OpenBot, Claude Code, Cursor, Google Antigravity, Continue.dev, or any OpenAI / Anthropic SDK) to your active, signed-in browser sessions on **Google Gemini Enterprise**, **Google Gemini**, **ChatGPT**, and **Claude**.

It exposes both an **OpenAI-compatible API** (`/v1/chat/completions`) and an **Anthropic Messages API** (`/v1/messages`) on `http://localhost:8765`, handles full agent tool-call loops over webchat, keeps multiple platform tabs connected at once, redacts secrets before prompts leave your machine, and ships with an installable **PWA Control Panel** and a **Paseo Planner–Coder Relay**.

---

## What's New in This Fork

This repository builds on [Bhoid's original Gemini Bridge](https://github.com/CoderBhoid/gemini-bridge) (CLI orchestrator, Chrome MV3 extension, Human Safety Mode, native file uploads, Antigravity `/hydrogen` skill, and Android Oorty/Laya offload) and adds a substantial set of production features for agentic coding workflows:

| Area | What Was Added |
| --- | --- |
| **Google Gemini Enterprise** | Full support for `vertexaisearch.cloud.google` — Shadow DOM adapter, MAIN-world answer-data reader (`enterprise-main.js` reading `ucs-summary.answer`), per-request model switching (`gemini-enterprise-neon`, `carbon`, `hydrogen`, `argon`, `flash`, `3.1-pro`, `auto`), stale-answer protection, background-tab `BRIDGE_TICK` keep-alive, and fast-fail policy-block detection (`ucs-banned-answer` + Thai/English refusals). |
| **Anthropic Messages API** | Native `POST /v1/messages`, `POST /v1/messages/count_tokens`, and Anthropic-shaped `GET /v1/models` — works out of the box with Claude Code, Anthropic SDKs, and Anthropic-style providers (streaming SSE, `tool_use`/`tool_result`, `tool_choice`, `stop_sequences`). |
| **Multi-Tab Routing & Queues** | Keep Gemini Enterprise, Gemini, ChatGPT, and Claude tabs connected simultaneously (`lib/routing.js`). Requests route strictly by model ID with per-platform queues and visible-idle tab preference — tabs never fight over a single slot. |
| **Agent Harness Tool Loops** | Full tool-call round trip (`lib/prompt.js`, `lib/toolcalls.js`, `lib/threads.js`, `chrome-extension/markdown.js`): DOM-to-Markdown extraction preserving code fences & backslashes, multi-call parsing, **raw text sections** so whole files and plans need no JSON escaping, schema validation with **partial self-repair** — already-valid calls (`validCalls`) are preserved and deduplicated while only the broken blocks are sent back for fixing (`BRIDGE_TOOL_RETRIES`, default `2`) — per-conversation thread tracking (`--thread-mode auto`), `script` vs `protocol` prompt framing (script mode also carries placeholder-data rules: obvious placeholder names and zero-filled numbers in code, tests, commands and sample data, never realistic personal data), and fast single-DOM-update injection for large MCP tool lists. |
| **Secret Redaction** | Automatic redaction (`lib/redact.js`) of passwords, API keys, Bearer tokens, JWTs, PEM private keys, cloud/GitHub/Slack/Telegram tokens, URL credentials, and passwords in commands, SQL and connect calls in tool results and text attachments before reaching webchat, while leaving code identifiers and placeholders intact. Every value gets its own token and is put back in the reply, so the agent gets the files and commands it would have got had nothing been hidden. |
| **Reversible PII Vault (`lib/pii.js`)** | Complete vault masking before prompts reach the webchat: Thai 13-digit national/tax IDs (plain `XXXXXXXXXXXXX` or dashed `X-XXXX-XXXXX-XX-X`), dashed Thai bank accounts (`XXX-X-XXXXX-X`) and keyed undashed account numbers, Luhn-valid 14–19 digit payment cards, e-mail addresses (excluding `git@` and `noreply@` prefixes), Thai phone numbers (dashed, spaced, international, or plain mobile), and issuable US SSNs (`XXX-XX-XXXX` — never-issued area/group/serial ranges are skipped). Decimals printed to full precision that read as a card or ID number without their dot keep their first decimals and get a `PII_NUM_` token for the rest. Values become deterministic `PII_ID_` / `PII_ACCT_` / `PII_CARD_` / `PII_EMAIL_` / `PII_PHONE_` / `PII_SSN_` / `PII_NUM_` tokens and are restored exactly in the reply. On for Gemini Enterprise by default; `BRIDGE_MASK_PII=1` forces it everywhere, `=0` turns it off. |
| **Staged Enterprise Policy-Block Recovery** | Detects likely reply blocks from the captured partial reply text or from `BRIDGE_POLICY_RETRY_MIN_MS` timing, retries once in the **same thread** with a placeholder-values hint, and — if a continued thread stays blocked — falls back once to a **fresh thread** with risky credential lines and access-control/paywall function identifiers (`checkPaidAccess`, `getEncryptKey`, `decryptChapter`, `purchaseChapter`, `confirmBulkPurchase`) withheld; when the reply writes such a file back, the bridge puts the withheld lines back in. If the prompt is still blocked, a last retry leaves out the tool outputs the conversation had not accepted yet, so one rejected output does not block the rest of the session. Every blocked request is saved locally as a mode-`0600` audit file in `blocked/` in the [state folder](#state-folder) (newest 200 kept). |
| **Thread, Tab & Upload Resilience** | Automatic fresh-thread fallback when a saved thread points to an unreachable Enterprise `/cid/` app; fast HTTP 503 recovery for prompts orphaned by a tab reload/close via `BRIDGE_ORPHAN_GRACE_MS` (default `20000` ms, `90000` ms while navigating); waiting on busy tabs via `BRIDGE_BUSY_WAIT_MS` instead of failing; persistent `threads.json` across restarts; and staged-upload caps of 1 hour / 50 files / 200 MB. |
| **Prompt Composition Breakdown** | Per-request token breakdown by section — `system`, `tools`, `tool_results`, `conversation`, `framing` — exposed in `GET /v1/usage` totals and reported by `npm run usage` (`--days`, `--platform`, `--by-source`, `--file`, `--json`), split into full vs delta turns. |
| **Installable PWA Control Panel** | Live dashboard served at `http://localhost:8765/` (`pwa/`) with SSE status feed, prompt console, file attachment staging, activity feed, masked session indicator, and an MV3 background worker (`background.js`) with `ON`/`IDLE`/`OFF` toolbar badge and one-click tab focus/open. |
| **Paseo Planner–Coder Relay** | `npm run relay` (`scripts/relay.js`, `lib/relay.js`) automates a two-agent workflow: Gemini Enterprise plans in read-only mode (saved to `.bridge/plans/`), a fast coder agent implements in build mode, and an optional `--review` loop checks the diff and `--test` results. |
| **Docker + noVNC Headless Mode** | Always-on containerized Chromium + Xvfb + noVNC + supervisord (`deploy/`) with persistent profile (`deploy/chrome-data/`), multi-tab `BRIDGE_URLS`, optional `noVNC_PASSWORD`, and `npm run docker:reset` / `docker:test`. |
| **Background Service (macOS / Windows 11)** | `npm run service:install` runs the bridge in the background next to your own Chrome: a launchd LaunchAgent on macOS, a per-user Scheduled Task on Windows 11 (no admin, no NSSM). It starts at login, restarts after a crash, writes log files, and reads settings from an optional env file (`scripts/service/`). |
| **Automated Test Suite** | About 500 unit and integration tests under `test/` (`npm test`) covering routing, Anthropic API, Enterprise adapter, markdown extraction, secret redaction, thread management, tool-call parsing/repair, and relay workflows. |

---

## Architecture

```mermaid
flowchart TD
    OpenAI[OpenAI SDK / Cursor / OpenCode / OpenBot / Antigravity] -->|POST /v1/chat/completions| CLI[Bridge Server :8765]
    Anthropic[Claude Code / Anthropic SDK] -->|POST /v1/messages| CLI
    Relay[Paseo Relay CLI] -->|preflight & Paseo agents| CLI
    Terminal[Interactive CLI] -->|gemini-bridge>| CLI
    PWA[Control Panel PWA /] -->|/api/status, /api/events, /api/prompt| CLI
    BG[Extension background.js] -->|health poll + BRIDGE_TICK| CLI

    subgraph Core [cli.js + lib/]
        Route[Multi-Tab Routing & Queues]
        Threads[Thread Store & Delta Prompts]
        Redact[Secret Redaction]
        Repair[Tool-Call Parser & Self-Repair]
    end

    CLI --- Core

    subgraph Phone [Optional: Phone System 1 via ADB :8000]
        Risk[Safety Filter /risk]
        Prune[Token Pruner /prune]
    end

    CLI <-->|Optional Offload| Phone
    CLI <-->|WebSocket ws://localhost:8765| Ext[Chrome Extension content.js + markdown.js]

    subgraph Browsers [Active Chrome Tabs / PWA]
        Ent[Gemini Enterprise + enterprise-main.js]
        Gem[Google Gemini]
        GPT[ChatGPT]
        Cla[Claude]
    end

    Ext <-->|Shadow DOM & Main World| Ent
    Ext <-->|DOM Adapter| Gem
    Ext <-->|DOM Adapter| GPT
    Ext <-->|DOM Adapter| Cla

    CLI --> Tools[Local Tools: run_command, read_file, write_file]
```

---

## Quick Start

### Prerequisites
- **Node.js 18+** (uses built-in `node:test` runner for tests)
- **Google Chrome** (or Chromium-based browser)

### 1. Clone and Install
```bash
git clone https://github.com/astrathezero/gemini-enterprise-bridge.git
cd gemini-enterprise-bridge
npm install
```

### 2. Load the Chrome Extension (Visible Tab Mode — Recommended)
Using a normal, visible Chrome tab is the recommended setup: it uses your genuine signed-in session, real hardware fingerprint, and standard Manifest V3 content script with zero `navigator.webdriver` automation flags.

1. Open `chrome://extensions/` in Google Chrome.
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select the `chrome-extension/` directory.
4. Open one or more supported webchats and sign in:
   - **Gemini Enterprise**: `https://vertexaisearch.cloud.google/<…>/home/cid/<cid>`
   - **Google Gemini**: `https://gemini.google.com`
   - **ChatGPT**: `https://chatgpt.com`
   - **Claude**: `https://claude.ai`
5. Keep the browser window open (a secondary monitor or separate window works well; avoid hiding active tabs behind others for best speed).

> **Built-in Human Safety Mode (enabled by default):** Adds randomized paste jitter (1200–2400 ms), simulated pointer/mouse event sequences, a 1500 ms reading-pace pause between automated tool turns, and output capping in `tools.js` (50 lines / 2000 chars). Pass `--fast` to disable pacing delays.

### 3. Start the Bridge Server
```bash
npm start
# Or with custom options:
node cli.js --port 8765 --thread-mode auto
```

Once running:
- **Control Panel PWA**: `http://localhost:8765/`
- **OpenAI API Base URL**: `http://localhost:8765/v1`
- **Anthropic API Base URL**: `http://localhost:8765`
- **Interactive CLI**: type directly at the `gemini-bridge>` prompt

### Run the Bridge as a Background Service (macOS / Windows 11)

Instead of keeping `npm start` open in a terminal, install the bridge as a per-user service. It starts at login and restarts if it crashes. It runs next to your own Chrome, with no REPL. Stop any bridge you started by hand on the same port first: install refuses to take a port that is in use.

```bash
npm run service:install     # install + start, waits until /v1/models answers
npm run service:status      # state, pid, health check, last log lines
npm run service:restart
npm run service:logs        # follow the log
npm run service:uninstall   # remove the service (logs and env file are kept)
```

| | macOS | Windows 11 |
|---|---|---|
| Mechanism | launchd LaunchAgent `com.gemini-bridge` (`KeepAlive`, `RunAtLoad`) | Scheduled Task `GeminiBridge` at logon, hidden, no admin and no NSSM; a supervisor script restarts node after 5 s |
| Logs (local time on every line; over 10 MB moved to `*.1` at start) | `~/Library/Logs/gemini-bridge/bridge.log`, `bridge.err.log` | `%LOCALAPPDATA%\gemini-bridge\logs\bridge.log` |
| Env file (optional) | `~/.config/gemini-bridge/service.env` | `%APPDATA%\gemini-bridge\service.env` |
| Status | macOS: tested (install, restart after `kill`, uninstall) | Windows 11: written, not yet run on a Windows machine |

**Settings (env file).**
- The file holds `KEY=VALUE` lines: `PORT`, `BRIDGE_MASK_PII`, `BRIDGE_POLICY_BLOCK`, `BRIDGE_HOST` and the other variables under [Environment Variables](#environment-variables). Lines starting with `#` are ignored.
- Install creates it from [`scripts/service/service.env.example`](scripts/service/service.env.example) if it is missing, and never overwrites an existing one. The example sets `BRIDGE_TOOL_DESC_CHARS=200` and `BRIDGE_PARAM_DESC_CHARS=60` (instead of 500 and 120) to shorten the first prompt of a thread.
- The file is read each time the bridge starts. After editing it, run `npm run service:restart`.
- Set `GEMINI_BRIDGE_ENV_FILE` to use a file somewhere else.

**Good to know.**
- The macOS install records the absolute path of `node` (from `command -v node`, or `NODE_BIN`). After you switch Node versions (nvm/Homebrew), run `npm run service:install` again.
- **macOS privacy prompt:** if the repo is in OneDrive, iCloud Drive, Desktop or Documents, the first start blocks until you allow `node` to access that folder. Until you do, the logs stay empty and install times out. Allow it in the dialog, or under System Settings → Privacy & Security → Files & Folders, and the bridge comes up on its own. macOS asks again after a Node upgrade. A repo outside those folders avoids the prompt.
- **Windows:** the task runs `conhost.exe --headless` so no console window appears. If node exits, the supervisor (`run.ps1`) starts it again after 5 s; the log is rotated at 10 MB.
- The scripts live in [`scripts/service/`](scripts/service/). Docker users don't need any of this: see the next section.

### Alternative: Always-On Docker + noVNC Mode (No Desktop Browser Needed)

If you don't want to keep a Chrome window open on your desktop (or want to run Gemini Bridge 24/7 on a server), use the included **Docker + noVNC** container under [`deploy/`](deploy/README.md). It runs a real Chromium browser inside Xvfb with the extension preloaded and a persistent profile (`deploy/chrome-data/`), so you only sign in once via noVNC (`http://127.0.0.1:6080`) and close the viewer tab afterwards.

```bash
cp deploy/.env.example deploy/.env
# Edit deploy/.env to set BRIDGE_URLS (e.g. your Gemini Enterprise URL)

npm run docker:reset          # builds & starts container on 127.0.0.1:8765 & :6080
# 1. Open http://127.0.0.1:6080 in your browser and sign in once
# 2. Close the noVNC tab — the bridge & Chromium keep running in Docker
npm run docker:test           # verify /api/status, /v1/models, and a chat turn
```

See [`deploy/README.md`](deploy/README.md) for SSH tunneling, `noVNC_PASSWORD`, multi-tab `BRIDGE_URLS`, and troubleshooting.

<details>
<summary><strong>Legacy: Local Chrome Headless Script (Experimental)</strong></summary>

> **Warning:** Local `--headless` Chrome strips GPU contexts and exposes `navigator.webdriver`. Prefer **Docker + noVNC** (above) or Visible Tab Mode.

```bash
npm run headless:login
npm run headless
```
</details>

---

## Multi-Tab Routing & Gemini Enterprise Models

Multiple webchat tabs can stay connected at the same time. The requested **model ID** routes each request to its matching platform tab with its own independent queue:

| Model ID | Target Platform | Behavior |
| --- | --- | --- |
| `gemini-enterprise`, `vertex` | Gemini Enterprise | Uses whatever model is currently selected in the Enterprise tab |
| `gemini-enterprise-<variant>`, `vertex-<variant>` | Gemini Enterprise | Selects that model in `ucs-model-selector` before sending |
| `gemini-web` | Google Gemini | Routes to `gemini.google.com` tab |
| `chatgpt-web`, `gpt-*` | ChatGPT | Routes to `chatgpt.com` tab |
| `claude-web`, `claude-*`, `opus`, `sonnet`, `fable` | Claude | Routes to `claude.ai` tab (real `claude-*` IDs on `/v1/messages` fall back to the default tab if no Claude tab is open) |
| Unqualified / legacy aliases (`gemini-4-hydrogen`, `argon`, etc.) | Default tab | Uses `BRIDGE_DEFAULT_PLATFORM` if connected, else best visible/idle/recent tab |

- **No silent cross-platform fallback:** If an explicit platform has no tab open, the request fails with **HTTP 503** (and a hint URL to open). Requests never land in the wrong platform.
- **Per-platform queues:** One prompt in flight per tab — a slow tab never blocks other platforms.
- **Visible tabs preferred:** Routing picks idle visible tabs over hidden ones. If a request lands on a hidden tab, the bridge logs a warning and the background worker sends `BRIDGE_TICK` every 500 ms so throttled browser timers keep progressing.

### Gemini Enterprise Model Variants

Requesting a `gemini-enterprise-<variant>` ID automatically clicks the matching `md-menu-item` inside `ucs-model-selector` before injecting the prompt (skipped if already active). Unknown variants fail fast with the list of models available on the page, and threads are isolated per requested variant.

| Model ID | Selected in Gemini Enterprise Tab |
| --- | --- |
| `gemini-enterprise` | Current selection (no switch) |
| `gemini-enterprise-neon` | Gemini 4 Neon |
| `gemini-enterprise-carbon` | Gemini 4 Carbon |
| `gemini-enterprise-hydrogen` | Gemini 4 Hydrogen |
| `gemini-enterprise-argon` | Gemini 4 Argon |
| `gemini-enterprise-auto` | Auto |
| `gemini-enterprise-flash`, `gemini-enterprise-3.8-flash` | Gemini 3.8 Flash |
| `gemini-enterprise-3.5-flash` | Gemini 3.5 Flash |
| `gemini-enterprise-3.1-pro` | Gemini 3.1 Pro · Preview |

---

## API Usage

### OpenAI-Compatible API (`/v1/chat/completions`)

Works with Cursor, OpenCode, OpenBot, Continue.dev, Google Antigravity, and the OpenAI SDK.

- **Base URL**: `http://localhost:8765/v1`
- **API Key**: any non-empty string (e.g. `not-needed` — the local bridge does not verify it)
- **Models**: check `GET http://localhost:8765/v1/models`

```bash
curl http://localhost:8765/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gemini-enterprise-neon",
    "messages": [{ "role": "user", "content": "Summarize this repo architecture." }]
  }'
```

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://localhost:8765/v1",
    api_key="not-needed",
)

response = client.chat.completions.create(
    model="gemini-enterprise-carbon",
    messages=[{"role": "user", "content": "Write a short bash script to check disk usage."}],
)
print(response.choices[0].message.content)
```

### Anthropic Messages API (`/v1/messages`)

Clients that speak the Anthropic API go through the exact same pipeline (multi-tab routing, per-platform queues, threads, secret redaction, and tool-call self-repair).

- `POST /v1/messages` — supports system prompts (string or block array), `tools` (`input_schema`), `tool_choice`, `stop_sequences`, `tool_use`/`tool_result` history, base64 image blocks, and SSE streaming (`message_start`, `ping`, `content_block_*`, `message_delta`, `message_stop`). Server-side tools without `input_schema` (e.g. `web_search_*`) are skipped and logged.
- `POST /v1/messages/count_tokens` — returns `{ "input_tokens": <chars/4 estimate> }`.
- `GET /v1/models` and `GET /v1/models/{id}` — automatically return Anthropic format when an `anthropic-version` header is present.
- Errors use Anthropic's `{ "type": "error", "error": { "type", "message" } }` shape (`400 invalid_request_error`, `503 overloaded_error`, `500 api_error`).

**Claude Code / Anthropic SDK:**
```bash
export ANTHROPIC_BASE_URL=http://localhost:8765
export ANTHROPIC_API_KEY=not-needed
```

```bash
curl http://localhost:8765/v1/messages \
  -H "x-api-key: not-needed" \
  -H "anthropic-version: 2023-06-01" \
  -H "content-type: application/json" \
  -d '{
    "model": "gemini-enterprise-neon",
    "max_tokens": 1024,
    "messages": [{ "role": "user", "content": "Say hello" }]
  }'
```

---

## Agent Harnesses, Threads & Secret Redaction

### Tool-Call Round Trips
Webchats have no native function-calling API, so Gemini Bridge translates tool loops cleanly in text:

1. **Prompt serialization (`lib/prompt.js`):** Formats the offered `tools` schema and conversation history (including prior assistant tool calls and tool outputs). `BRIDGE_TOOL_STYLE=auto` uses plain "local script" wording for Gemini Enterprise tabs (which avoids agent-harness refusals) and protocol wording for other platforms. Script-mode prompts also carry placeholder-data rules — in code, tests, commands and sample data use obvious placeholders (a generic placeholder name, numbers written with zeros only, reserved example domains) and never realistic national/tax IDs, bank account, card or phone numbers; a test that needs a valid check digit calculates it — so the model's own reply does not trip Enterprise's data policy. They also say what the `PII_…`, `[REDACTED_…]` and `[HIDDEN_LINES_…]` placeholders are (private content that stays on your computer) and to copy them unchanged.
2. **Markdown extraction (`chrome-extension/markdown.js` & `enterprise-main.js`):** Reads replies directly from Gemini Enterprise's `ucs-summary.answer` data in the MAIN world (with DOM-to-Markdown fallback), keeping code fences and backslashes byte-exact and stripping internal `[[section:...]]` markers outside fences.
3. **Parsing & Partial Self-Repair (`lib/toolcalls.js`):** Converts `` ```tool_call `` blocks into OpenAI `tool_calls` or Anthropic `tool_use` blocks. Text with line breaks does not have to be escaped into the JSON; it can follow as raw sections that are used exactly as written (`<<<content:END` … `>>>content:END` when the text itself has a `>>>content` line):

   ````
   ```tool_call
   {"name": "write", "arguments": {"path": "digits.js"}}
   <<<content
   module.exports = /^\d+$/;
   >>>content
   ```
   ````

   Slips that leave only one way to read the call are accepted: a closing fence right behind the JSON, real line breaks or tabs inside a string, trailing commas, a closing brace too many, or one missing at the very end. For everything else repair is partial: calls that already validate are collected as `validCalls`, preserved and deduplicated, and only the broken blocks (invalid JSON, unknown tool name, missing required arguments, non-object arguments) are sent back to the webchat to fix (up to `BRIDGE_TOOL_RETRIES`, default `2`) — a single malformed call no longer discards the valid ones in the same reply.
4. **Large MCP prompts:** Prompts over 40 lines / 4,000 chars are injected in a single DOM update instead of `execCommand('insertText')`, preventing tab freezes even with 90+ MCP tools. Tool and parameter descriptions are capped via `BRIDGE_TOOL_DESC_CHARS` (default `500`) and `BRIDGE_PARAM_DESC_CHARS` (default `120`).

### Conversation Threads (`--thread-mode`)
- **`auto` (default):** Maps each harness conversation to its own webchat thread (`lib/threads.js`). The first turn (or an edited/side request) opens a new chat with the full transcript; subsequent turns switch back to that chat and send **only the new messages (delta)**.
- **`new`:** Opens a fresh webchat conversation for every request.
- **`current`:** Sends everything into whichever chat is currently open.
- **Persistent thread store:** Thread mappings are saved to `threads.json` in the [state folder](#state-folder) (`BRIDGE_THREADS_FILE`, `0`/empty disables) and restored after a bridge restart or service relaunch, so continuations still send only the delta instead of resending the full transcript.
- **Unreachable Enterprise app fallback:** If a saved thread's URL points to a Gemini Enterprise `/cid/` app that no ready tab is signed in to (another account, or a revoked app — opening it would only show a 403 page), the bridge drops the continuation automatically and starts a fresh thread with the full transcript.
- **Orphaned-prompt recovery:** If the tab answering a prompt is closed or its page reloads (extension reload, navigation), the prompt fails fast with a retryable HTTP 503 instead of holding its tab and thread lock until the full timeout. The grace period is `BRIDGE_ORPHAN_GRACE_MS` (default `20000` ms), extended to `90000` ms while the tab is navigating for a thread switch, after which a reattached page resumes the same prompt.
- **Busy-tab waiting (`lib/busywait.js`):** A `tab_busy` refusal happens before anything is typed, so the request waits for a tab to free up — the same tab only in `current` mode, any tab otherwise — for up to `BRIDGE_BUSY_WAIT_MS` (default `180000` ms; `0` fails fast as before) instead of erroring immediately.

### Secret Redaction & Policy Blocks (`lib/redact.js`)
Before any prompt reaches a webchat, the bridge redacts secrets inside tool results and attached text files, replacing each value with its own token, such as `[REDACTED_1a2b3c4d]`, while preserving keys and structure. The bridge keeps the values in memory and puts them back in the reply (`lib/pii.js`), after its tool calls are parsed: a file the model writes back is the same file byte for byte, and a command runs with the real password. What is redacted:
- Sensitive keys (`password`, `DB_PASS`, `secret`, `SECRET_KEY`, `token`, `api_key`, `authorization`, `cookie`, etc.) in JSON, `.env`, YAML, XML, PHP/Ruby pairs, `$db['password'] = '…'`, and nested string literals — whole-key matched, never mangling source-code identifiers, `process.env.*`, booleans, or `<placeholder>` / `${VAR}` templates.
- `Bearer` tokens, JWTs, PEM private key blocks, AWS/Google/GitHub/OpenAI/Slack/Telegram token patterns, and passwords in `scheme://user:pass@host` URLs.
- Passwords that no key names: in commands (`mysql -p…`, `sshpass -p`, `curl -u user:…`, `redis-cli -a`, `docker login -p`, `--password=…`, `echo … | sudo -S`), in SQL (`IDENTIFIED BY '…'`, `WITH PASSWORD '…'`, the password column of an `INSERT`), in calls (`define('DB_PASSWORD', '…')`, `new PDO`, `mysqli_connect`, `ftp_login`, `.login()`, `CURLOPT_USERPWD`), in `Basic` headers and `.netrc`, and password hashes (bcrypt, argon2, crypt).
- The same values wherever they turn up again. A command that got its real password back returns in the conversation history, so a value of 8 or more characters that is not a plain word or number is hidden in the whole prompt once it was redacted anywhere, your own messages included.
- For Gemini Enterprise only, redaction is stricter, because its DLP policy blocks the whole prompt over test fixtures: string literals compared against a sensitive name and every quoted username/password value are redacted too. `BRIDGE_REDACT_STRICT=0` turns this off, `1` applies it to every platform.
- Disable with `BRIDGE_REDACT_SECRETS=0`.
- Because values are put back, an answer that mentions a password shows the real one to the client, as with any model that reads the file directly.
- If Gemini Enterprise still blocks a prompt (`ucs-banned-answer` / `CUSTOMER_POLICY_VIOLATION` / security-policy refusal in English or Thai), the bridge fails fast instead of waiting for a timeout. By default (`BRIDGE_POLICY_BLOCK=reply`) it reports the block to the calling agent as a normal, successful reply — OpenAI `finish_reason: "content_filter"` / Anthropic `stop_reason: "refusal"`, with an `X-Bridge-Policy-Block: content_policy` header on non-streaming responses — carrying a notice that the organization's security policy rejected the prompt (likely personal data or credentials in a tool result) and advising narrower reads or asking the user, so the agent's model can change approach instead of surfacing an opaque API failure. Set `BRIDGE_POLICY_BLOCK=error` to restore the original behaviour: the request fails with **HTTP 400** (`content_policy`).
- **Staged Enterprise policy-block recovery (`lib/redact.js`, `lib/withhold.js`, `lib/blocked.js`):**
  1. **Prompt block (early):** if the block arrives quickly and there is no captured reply text, the prompt itself tripped the policy. When non-system messages contain credential-handling lines or access-control/paywall function identifiers (`checkPaidAccess`, `getEncryptKey`, `decryptChapter`, `purchaseChapter`, `confirmBulkPurchase`), the bridge resends **once in a new thread** with those risky lines withheld and replaced by a marker such as `[HIDDEN_LINES_1a2b3c4d: 3 lines]` (`BRIDGE_POLICY_WITHHOLD=0` disables this). The marker stands for those lines: a file the model writes back with the marker in it gets them back, indentation included.
  2. **Reply block (late):** a block is treated as likely thrown by the model's own reply when the extension captured partial reply text before Enterprise swapped in the banned card, **or** when the block arrives at least `BRIDGE_POLICY_RETRY_MIN_MS` (default `10000` ms) after sending. The bridge then retries **once in the same thread**, appending a placeholder-values hint (rewrite using only placeholder values — generic placeholder names, zero-filled numbers, reserved example domains — never realistic personal data). If a continued thread stays blocked after that retry, it falls back **once to a fresh thread** carrying the full transcript with risky credential lines and access-control/paywall function identifiers withheld, plus the same hint. (`BRIDGE_POLICY_RETRY=0` disables the reply-block retry.)
  3. **Last resort (still blocked, no reply text seen):** what trips the policy is then something the bridge does not recognise. It resends **once more in a new thread** with the tool outputs this conversation has not accepted yet replaced by a note (all tool outputs when it is not continuing a known conversation). The harness keeps resending those outputs, so the bridge remembers their call ids with the thread and leaves them out of every transcript it rebuilds; the model can ask for the specific lines it needs. `BRIDGE_POLICY_WITHHOLD=0` disables this too.
  4. **Audit trail:** a request that ends blocked, or that only passed without its tool outputs, is saved locally as one text file in `blocked/` in the [state folder](#state-folder) (`BRIDGE_BLOCKED_DIR`, `0` disables; newest 200 kept) with mode `0600` — header (time, platform, model, thread, reasons), every prompt exactly as sent (already redacted and PII-masked), and each blocked attempt with the reply text seen before the block, if any. Replies whose tool calls could not be used are kept the same way in `broken-calls/` next to it (newest 50).

**Oversized conversations (`PROMPT_TOO_LARGE`, `lib/compact.js`).** Gemini Enterprise rejects a turn when the webchat conversation grows past its maximum context size (`400 FAILED_PRECONDITION (PROMPT_TOO_LARGE)`). Instead of failing as a generic 502 the harness would retry verbatim forever, the bridge caps the conversation proactively (`BRIDGE_MAX_CONTEXT_CHARS`, default 480000 chars; `0` disables): over the limit it starts a new thread with a compacted transcript — old tool results trimmed (`BRIDGE_COMPACT_TOOL_RESULT_CHARS`, default 20000), oldest middle messages dropped with a `[gemini-bridge: N earlier messages were left out…]` note, down to `BRIDGE_COMPACT_CHARS` (default 240000). System prompts are never shortened, so when one is so large that a restart would free less than a quarter of the limit, the conversation stays in its thread instead of being resent in full at every step. If Enterprise still rejects a prompt as too large, the bridge retries once automatically in a new thread with a compacted transcript (shrinking a failed new-thread attempt further); a second rejection fails with HTTP 400 `invalid_request_error` / `context_length_exceeded` and a "Prompt is too long…" message so harnesses stop instead of resending the same oversized request.

**Reversible PII vault masking (`lib/pii.js`, `BRIDGE_MASK_PII`).** Complete, reversible masking replaces personal data with deterministic vault tokens (`PII_ID_` / `PII_ACCT_` / `PII_CARD_` / `PII_EMAIL_` / `PII_PHONE_` / `PII_SSN_` / `PII_NUM_` plus 8 hex chars of a hash) before the prompt reaches the webchat, and restores the exact originals in the model's reply so tool calls (e.g. an edit whose old text contains an ID) still work. The originals are kept in memory only; when a thread goes on after a bridge restart, the bridge finds them again in the conversation the client sends. The hash is keyed with a random key made on first use (`mask.key` in the [state folder](#state-folder), mode `0600`), so nobody can find a value by trying candidates against its token; secrets and withheld lines use the same store and key. Covered forms — illustrated with X-pattern masks only, no concrete digit examples:

- **Thai national/tax IDs:** plain 13-digit runs (`XXXXXXXXXXXXX`) and dashed form (`X-XXXX-XXXXX-XX-X`).
- **Thai bank accounts:** dashed form (`XXX-X-XXXXX-X`) and undashed 10–12 digit numbers when they appear under an account-like key (an `account`/`acct` key with a quoted value).
- **Payment cards:** plain or grouped (spaces/dots/dashes) 14–19 digit numbers, masked **only when Luhn-valid** — most other long digit runs (order numbers, timestamps) pass through untouched.
- **Decimals that read as a card or ID number:** a value printed to full precision (`XX.XXXXXXXXXXXXXX`, e.g. a quota percentage) whose digits match the card or 13-digit ID rule, with or without the part before the dot. It is sent as `XX.XXXX` followed by a `PII_NUM_` token, so the model can still read the value.
- **E-mail addresses:** dotted-domain addresses, except the `git@` SSH-remote prefix and `noreply@` / `no-reply@` system-sender prefixes, which are left alone.
- **Thai phone numbers:** dashed/spaced landline and mobile forms, the international country-code form, and plain mobile runs.
- **US SSNs:** dashed `XXX-XX-XXXX`, skipping ranges the SSA never issues (reserved/never-issued area, group, or serial ranges).

Masking is on by default only for Gemini Enterprise; set `BRIDGE_MASK_PII=1` to force it everywhere or `BRIDGE_MASK_PII=0` to turn it off. Values written with zeros only (the placeholder the prompt asks for) stay readable, and so do millisecond timestamps, unless their last digit happens to be the check digit of an ID. Any other standalone 13-digit run matches and round-trips through the same vault; the vault is capped (oldest entries evicted first) so a long-running bridge stays bounded.

---

## Control Panel (Installable PWA)

Served on the same port as the API at **`http://localhost:8765/`** (installable from Chrome's address bar).

| Layer | Role |
| --- | --- |
| `pwa/` | Dashboard UI: live status, prompt console, file attachment, activity feed (last 60 prompts) |
| `cli.js` | HTTP/WS server, routing, queues, OpenAI & Anthropic proxies, file staging |
| `chrome-extension/` | Content scripts, MAIN-world Enterprise reader, and MV3 background worker |

- **Real Chrome session, zero cookie copying:** `content.js` runs inside your signed-in Chrome profile and reports only `signedIn` plus a masked account label. Cookies and tokens are never read or stored by the server.
- **Toolbar badge (`background.js`):** Polls `/api/status` every 60 s via `chrome.alarms` and displays **`ON`** (bridge live), **`IDLE`** (server up, no tab), or **`OFF`** (server down). Clicking the icon opens the Control Panel.
- **Optional auto-reopen:** In `chrome://extensions` → **service worker** console, run `chrome.storage.local.set({ autoReopen: true, platform: 'Gemini' })`.
- **Automatic error / sign-in recovery + idle refresh:** The content script reports `pageError` (`http_error` / `sign_in_confirmation`, detected only when no chat input is present) and the background worker navigates the tab back to a clean webchat URL (the last healthy URL, or the stored Enterprise `/home/cid/...` home URL) when the title/page shows e.g. `Error 405` or a sign-in confirmation, or when a tracked auth tab (`accounts.google.com`, `auth.cloud.google`, `aipass.go.th`, `login.microsoftonline.com`, `auth0.com`) persists. Busy tabs, tabs with a usable input box (normal login/chat forms), and unsent user input are never interrupted; per-tab recovery uses a 60 s cooldown with exponential backoff (up to 8×). Idle, healthy, connected tabs with no unsent input are reloaded after `idleRefreshMinutes` (default `30`; `idleRefreshMs` overrides, `0` disables), at most one per 60 s. Settings live in `chrome.storage.local`: `autoRefreshOnError` (default `true`, set `false` to disable error recovery), `idleRefreshMinutes`, and `idleRefreshMs`. Per-tab health (`tabHealthState`: platform + last good URL) is kept in storage and pruned when a tab closes.
- **Regenerate icons:** `npm run icons`

**Control Panel JSON/SSE routes:**
`GET /api/status` · `GET /api/events` (SSE) · `POST /api/prompt` · `POST /api/open-tab` · `GET /api/activity` · `POST /api/activity/clear`

---

## Setting Up with Paseo (via OpenCode)

[Paseo](https://paseo.dev) discovers models through its built-in **`opencode`** provider. Once you register `gemini-bridge` in OpenCode's config (`~/.config/opencode/opencode.json`), every Gemini Bridge model becomes available in Paseo as `opencode/gemini-bridge/<model-id>` (for example `opencode/gemini-bridge/gemini-enterprise-neon`) — both for direct `paseo run` agents and for `npm run relay`.

### How Paseo, OpenCode, and Gemini Bridge connect

Think of the stack as a chain of handoffs. A request travels left to right; tool results travel back the same way.

```text
Paseo (daemon + CLI `paseo run` / Paseo UI)
  -> OpenCode `opencode` provider  (provider/model: opencode/gemini-bridge/<model-id>)
    -> OpenCode `gemini-bridge` provider in ~/.config/opencode/opencode.json
      -> http://localhost:8765/v1   (OpenAI-compatible API, apiKey "not-needed")
        -> Gemini Bridge server (cli.js on :8765: routing, redaction, queues)
          -> Chrome extension (content.js / enterprise-main.js over WebSocket)
            -> your signed-in webchat tab (Gemini Enterprise, Gemini, ChatGPT, or Claude)
```

- **Paseo side:** the Paseo daemon (and `paseo run` / the Paseo UI) starts an agent through its built-in `opencode` provider. Paseo does not talk to the bridge directly — it asks OpenCode for the `gemini-bridge/<model-id>` model.
- **OpenCode side:** the `gemini-bridge` entry in `~/.config/opencode/opencode.json` (full example below) points OpenCode at `http://localhost:8765/v1`. Every model must set `"tool_call": true`, or OpenCode will not send tool schemas through the bridge and the webchat model will answer as plain text instead of calling tools.
- **Bridge side:** `cli.js` receives the OpenAI-shaped request on `:8765`, routes it to the matching connected Chrome tab, redacts secrets/PII before the prompt leaves your machine, and returns the reply (including any `` ```tool_call `` blocks, which the bridge parses and repairs) to OpenCode.
- **Chrome side:** the extension (loaded unpacked from `chrome-extension/`, see [Step 2](#step-2-load-the-chrome-extension--connect-a-webchat-tab) below) types the prompt into your genuine signed-in tab and reads the answer back out of the DOM. No cookies, tokens, or API keys are copied anywhere.

> **Prerequisite for everything below:** the bridge must be running (`npm start`, check `curl -s http://localhost:8765/api/status`), the extension must be loaded, and at least one webchat tab must be signed in, visible, and attached (`ready: true`).

### ⭐ Recommended primary workflow: Paseo Lead Mode

> **Use Lead Mode first.** Gemini Enterprise through the bridge in Lead mode rarely hits webchat issues, because the Enterprise model never writes patches itself: it inspects read-only, plans in short plain prose, delegates every edit to a fast coding model, and only verifies the result. Keep the whole task to **3–5 webchat turns**.

**The Lead Engineer contract (6 steps)** — Gemini Enterprise acts strictly as the Lead Engineer and never edits a file itself:

1. **Inspect read-only.** Use only read-only inspection tools/commands (`git status`, `git diff`, `git log`, `ls`, `cat`/`head`/`tail`, `grep`/`rg`, `find`, file reads). No edits, no writes, no servers.
2. **Plan in short plain prose.** Write a brief plan — goal, files to touch, ordered steps, the exact test command — as plain text inside the delegated command. **No code patches, no diffs, no fenced mega-edits, and no realistic sample data** (placeholder names and zero-filled numbers only, per the script-mode placeholder-data rules). Short prose is what keeps Enterprise DLP happy and the prompts small.
3. **Delegate with one single blocking build run** — all file edits **and** all server/deploy commands go to a fast coding model in one `paseo run` command that waits for completion (`--wait-timeout 14m`), with the plan passed as a **direct quoted argument** (not a heredoc, not a `$(...)` subshell, no shell redirection). `--title "code: ..."` labels the run in Paseo, and `--cwd "<abs path>"` pins it to the target repo by absolute path:

   ```bash
   paseo run --mode build --provider opencode/opencode/deepseek-v4.1-flash-free --wait-timeout 14m --title "code: <short task name>" --cwd "/absolute/path/to/repo" "Implement exactly this plan: 1) <step>; 2) <step>; 3) run <test command> and report the modified files."
   ```

   Replace the provider/model with your fast coder if you use a different one (see `agent.coder` / `agent.build` below). Always start with the clean free opencode models in order: 1 primary `opencode/opencode/deepseek-v4.1-flash-free`, 2 `opencode/opencode/muse-ember-1.1-free`, 3 `opencode/opencode/flint-v1.1-free`, 4 `opencode/opencode/hy4-flash-free`, 5 `opencode/opencode/mimo-v2.6-flash-free` (skip a pool listed EXHAUSTED by `free-state.js status`), then `opencode/gemini-bridge/gemini-enterprise-hydrogen` while `free-state.js status` shows Hydrogen 24h usage below 4000000 sent tokens and not EXHAUSTED, then any Paid Go overflow. When using the daily free models, split large multi-file tasks into smaller 1 to 3 file rounds so each coder run stays small. Before choosing the Paid Go overflow, check the OpenCode Go quota: run `paseo usage --json`, read the `opencode-go` entry's `monthly` and `weekly` windows (`remainingPct`/`resetsAt`), compute `perDay` (monthly `remainingPct` divided by days until reset in Bangkok time) and the zone (red: weekly `remainingPct` below 25 with more than 1 day until weekly reset, or `perDay` below the burn rate, with the legacy `perDay` below 3 rule when there is no burn history; yellow: `perDay` below burn rate x 1.5; green: otherwise), and check Bangkok time (`date` under `TZ=Asia/Bangkok`): peak is Monday to Friday 08:00-11:00 and 13:00-17:00 Bangkok time; every other time, including Saturday and Sunday, is off-peak. Paid Go overflow by zone: red -> `opencode/opencode-go/muse-ember-1.1` (paid non-free), then `opencode/opencode-go/deepseek-v4.1-flash`; yellow -> the single time-based paid model (peak `opencode/opencode-go/muse-ember-1.1`, off-peak `opencode/opencode-go/deepseek-v4.1-flash`); green -> the full time-based paid chain (peak `opencode/opencode-go/muse-ember-1.1` then `opencode/opencode-go/deepseek-v4.1-flash`; off-peak `opencode/opencode-go/deepseek-v4.1-flash` then `opencode/opencode-go/muse-ember-1.1`). Each step runs only when the previous run itself fails before completion (nonzero exit, unavailable provider/model, quota/rate limit, or the agent never starts); test failures and verification findings are not fallback triggers and use the normal fix round instead. After the configured clean free -> Hydrogen -> Paid Go overflow chain fails, the Lead sweeps the clean free opencode tail one at a time with the identical plan, skipping exact ids already tried and never using jev, iceman, nemotron, or tidepool free models. On `Free usage limit reached`, the Lead skips the remaining free models of the same pool (`opencode` or `opencode-go`); that pool stays exhausted until 00:00 UTC (07:00 Bangkok), and a soft guard at 80% of the calibrated `opencode stats` limit can skip it earlier. The command above shows the clean free primary `opencode/opencode/deepseek-v4.1-flash-free`; when that pool is exhausted or soft-guarded for the UTC day, use Hydrogen while it is below its 24h soft cap, then start directly with the Paid Go overflow for the active zone/time instead.
4. **Verify itself.** After the coder returns, the Lead verifies on its own: it reads the modified files, runs `git status` and reads `git diff`, checks the coder's modified-files list, and checks the test command result (`<test command>` from the plan, e.g. `npm test`).
5. **Fix round (only if needed).** If verification fails, the Lead sends **one** corrective `paseo run --mode build ...` round (same flags, `--title "code: fix <...>") describing only what is wrong. It never fixes code itself — a second failure is reported to you instead of looping.
6. **Final summary.** The Lead closes with a short summary: what changed (modified files), the `git diff` in one or two lines, the test result, and pass/fail. Keep the whole task to **3–5 webchat turns**.

**Why this avoids the classic webchat failures:**

- **`PROMPT_TOO_LARGE`:** no giant patches, diffs, or file dumps round-trip through the webchat — only short inspections and a short plan, so turns stay far below the context cap (and the bridge's own compaction in `lib/compact.js` is only a safety net).
- **Malformed tool-call JSON on big edits:** a one-line `paseo run` bash call is trivial to serialize correctly, unlike a multi-hundred-line edit tool call in a `` ```tool_call `` block.
- **Enterprise DLP reply blocks:** the reply contains no credentials, no personal data, and no realistic sample values — just a placeholder-only plan — so the staged policy-block recovery in `lib/redact.js` rarely has anything to recover from.
- **Daily quota waste:** 3–5 small turns per task instead of dozens of edit/fix turns through the slow webchat saves your Gemini Enterprise daily quota for real planning work.

**Gemini Enterprise as the coder.** Gemini can also write the code itself, for example when the fast coders are out of quota: put `opencode/gemini-bridge/gemini-enterprise-neon` (or `-hydrogen`) behind `--provider` in the same `--mode build` command, or run `opencode run --agent build --model gemini-bridge/gemini-enterprise-neon "<plan>"`. Files, edits and long commands come back as raw text sections, so long code needs no JSON escaping.

**Start Lead Mode (pick any one):**

```bash
# Paseo CLI — Lead mode (--cwd pins the run to the repo by absolute path; --title labels it in Paseo)
paseo run --mode lead --provider opencode/gemini-bridge/gemini-enterprise-neon --wait-timeout 14m --title "lead: <goal>" --cwd "/absolute/path/to/repo" "Inspect this repo read-only, then write a short plain-prose plan to <goal>. Do not edit files yourself; delegate edits with one blocking paseo run --mode build command."

# OpenCode CLI — the same lead agent (--agent lead)
opencode --agent lead -m gemini-bridge/gemini-enterprise-neon "Inspect this repo read-only, then write a short plain-prose plan to <goal>. Do not edit files yourself; delegate edits with one blocking paseo run --mode build command."
```

**Paseo UI:** New agent → provider/model `opencode/gemini-bridge/gemini-enterprise-neon` → mode **Lead** → prompt it with the task (read-only inspection, short prose plan, one delegated build run). The Lead agent defined below appears as the `lead` mode/agent in both the Paseo UI and OpenCode.

**Direct plan/build modes (when you are driving, not the Lead):**

```bash
# Read-only planning through the bridge
paseo run --mode plan --provider opencode/gemini-bridge/gemini-enterprise-carbon "Summarize the architecture of this repo"

# Build mode with a fast coding model (direct quoted argument — no heredoc subshell)
paseo run --mode build --provider opencode/opencode-go/deepseek-v4.1-flash --wait-timeout 14m --title "code: <short task name>" --cwd "/absolute/path/to/repo" "Implement exactly: <short plan>. Run the tests and report the modified files."
```

> **Peak hours:** the direct build examples show the off-peak DeepSeek provider `opencode/opencode-go/deepseek-v4.1-flash`. During Bangkok peak (Monday–Friday 08:00–11:00 and 13:00–17:00), the on-peak primary is `opencode/opencode-go/muse-ember-1.1`; every other time, including weekends, stays off-peak with DeepSeek.

**Automated equivalent:** `npm run relay` (see [Relay](#relay-plannercoder-workflow-with-paseo) below) runs the same planner → coder → review loop unattended, with a `--test` command and review rounds.

### Complete `~/.config/opencode/opencode.json` (Lead + Coder)

**Copy-pasteable `~/.config/opencode/opencode.json`** — registers the `gemini-bridge` provider (all models, each with `"tool_call": true`), the read-only `lead` agent (write/edit/patch/task/subagent tools disabled, `"permission": { "edit": "deny", "task": "deny", ... }`, Lead Engineer prompt below, bash governed by **Option A** in [Command Permissions](#command-permissions)), and the fast `coder` / `build` agents (`opencode-go/deepseek-v4.1-flash`, the static off-peak primary; the quota rule and Bangkok peak rule are applied by the lead prompt and by relay). Merge the `provider`/`agent` keys into your existing file instead of overwriting your other providers:

```json
{
  "provider": {
    "gemini-bridge": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Gemini Web Bridge",
      "options": { "baseURL": "http://localhost:8765/v1", "apiKey": "not-needed" },
      "models": {
        "gemini-enterprise": { "name": "Gemini Enterprise (tab's current model)", "tool_call": true, "limit": { "context": 200000, "output": 32000 } },
        "gemini-enterprise-neon": { "name": "Gemini Enterprise · Gemini 4 Neon", "tool_call": true, "limit": { "context": 200000, "output": 32000 } },
        "gemini-enterprise-carbon": { "name": "Gemini Enterprise · Gemini 4 Carbon", "tool_call": true, "limit": { "context": 200000, "output": 32000 } },
        "gemini-enterprise-hydrogen": { "name": "Gemini Enterprise · Gemini 4 Hydrogen", "tool_call": true, "limit": { "context": 200000, "output": 32000 } },
        "gemini-enterprise-argon": { "name": "Gemini Enterprise · Gemini 4 Argon", "tool_call": true, "limit": { "context": 200000, "output": 32000 } },
        "gemini-enterprise-auto": { "name": "Gemini Enterprise · Auto", "tool_call": true, "limit": { "context": 200000, "output": 32000 } },
        "gemini-web": { "name": "Google Gemini Web", "tool_call": true, "limit": { "context": 200000, "output": 32000 } },
        "chatgpt-web": { "name": "ChatGPT Web", "tool_call": true, "limit": { "context": 200000, "output": 32000 } },
        "claude-web": { "name": "Claude Web", "tool_call": true, "limit": { "context": 200000, "output": 32000 } }
      }
    }
  },
  "agent": {
    "lead": {
      "description": "Gemini Enterprise Lead Engineer via gemini-bridge: read-only inspection, short plain-prose plans, delegates all edits to a fast build coder.",
      "mode": "primary",
      "model": "gemini-bridge/gemini-enterprise-neon",
      "prompt": "You are the Lead Engineer. 1) Inspect the repo read-only (git status, git diff, git log, ls, cat/head/tail, grep/rg, find, file reads). Never edit files yourself and never run servers or deploys. 2) Write a short plain-prose plan (goal, files, steps, test command) with no code patches, no diffs, and no realistic sample data (placeholder names and zero-filled numbers only). 3) Before delegating, always start with the clean free opencode models in order: step 1 primary opencode/opencode/deepseek-v4.1-flash-free, step 2 opencode/opencode/muse-ember-1.1-free, step 3 opencode/opencode/flint-v1.1-free, step 4 opencode/opencode/hy4-flash-free, step 5 opencode/opencode/mimo-v2.6-flash-free (skip a pool listed EXHAUSTED by free-state.js status), then opencode/gemini-bridge/gemini-enterprise-hydrogen while free-state.js status shows Hydrogen 24h usage below 4000000 sent tokens and not EXHAUSTED, then the Paid Go overflow by quota zone and Bangkok time. Check the OpenCode Go quota first: run paseo usage --json, find the entry with sourceId opencode-go, read the report.windows monthly and weekly remainingPct and resetsAt, keep the 2 percent monthly reserve floor (usablePct = max(0, monthly remainingPct - 2); monthly remainingPct at or below 2 percent forces red), compute perDay (usablePct divided by days until reset in Bangkok time) and the zone (red: monthly remainingPct at or below 2 percent, weekly remainingPct below 25 with more than 1 day until weekly reset, or perDay below burn rate, legacy perDay below 3 with no burn history; yellow: perDay below burn rate x 1.5; green: otherwise), then check Bangkok time with a date command using TZ Asia/Bangkok (for example TZ=Asia/Bangkok date '+%u %H:%M'); peak is Monday-Friday 08:00 inclusive to 11:00 exclusive, or 13:00 inclusive to 17:00 exclusive Bangkok time, and every other time including Saturday and Sunday is off-peak. Paid Go overflow: red -> opencode/opencode-go/muse-ember-1.1 (paid non-free), opencode/opencode-go/deepseek-v4.1-flash; yellow -> single time-based paid model (peak opencode/opencode-go/muse-ember-1.1, off-peak opencode/opencode-go/deepseek-v4.1-flash); green -> full time-based paid chain (peak opencode/opencode-go/muse-ember-1.1 then opencode/opencode-go/deepseek-v4.1-flash; off-peak opencode/opencode-go/deepseek-v4.1-flash then opencode/opencode-go/muse-ember-1.1). When using the daily free models, split large multi-file tasks into smaller 1 to 3 file rounds. Delegate every file edit and every server/deploy command to the fast coder with one blocking command, starting with the clean free primary unless that pool is exhausted until 00:00 UTC (07:00 Bangkok) or soft-guarded at 80 percent of its calibrated opencode stats limit, in which case use Hydrogen while it is below its 24h soft cap, then start with the Paid Go overflow: paseo run --mode build --provider opencode/opencode/deepseek-v4.1-flash-free --wait-timeout 14m --title \"code: <short task name>\" --cwd \"<absolute repo path>\" \"<plan as one direct quoted argument>\" — never a heredoc or subshell. Fallback rule: if the paseo run command itself fails before the coder completes (nonzero exit, unavailable provider or model, quota or rate limit, or the agent never starts), retry with the identical plan in the active chain order. Chain (every zone): 1 primary opencode/opencode/deepseek-v4.1-flash-free, 2 opencode/opencode/muse-ember-1.1-free, 3 opencode/opencode/flint-v1.1-free, 4 opencode/opencode/hy4-flash-free, 5 opencode/opencode/mimo-v2.6-flash-free, 6 opencode/gemini-bridge/gemini-enterprise-hydrogen while below its 4000000 sent tokens per 24h soft cap, then the Paid Go overflow above. Test failures and verification findings are not fallback triggers and use the normal fix round. After the configured chain, sweep the clean free opencode tail, one at a time with the identical plan in the same order, skipping exact ids already tried; never use jev, iceman, nemotron, or tidepool free models; on Free usage limit reached, skip the remaining free models of the same pool (opencode/opencode/... or opencode/opencode-go/...); stop and report when every model has failed. 4) Verify yourself: read the modified files, git status, git diff, and the test result. 5) If needed, send one corrective build round; never fix code yourself. 6) Finish with a short summary (modified files, test result, pass/fail). Keep the whole task to 3-5 turns.",
      "tools": { "write": false, "edit": false, "patch": false, "task": false, "subagent": false, "read": true, "grep": true, "glob": true, "list": true, "bash": true },
      "permission": {
        "edit": "deny",
        "task": "deny",
        "bash": {
          "*": "allow",
          "git status*": "allow",
          "git diff*": "allow",
          "git log*": "allow",
          "ls *": "allow",
          "cat *": "allow",
          "head *": "allow",
          "tail *": "allow",
          "grep *": "allow",
          "rg *": "allow",
          "find *": "allow",
          "wc *": "allow",
          "node *": "allow",
          "npm *": "allow",
          "npm test*": "allow",
          "paseo run*": "allow",
          "git commit*": "allow",
          "git push*": "allow",
          "node -e*": "deny",
          "python3 -c*": "deny",
          "python -c*": "deny",
          "perl -e*": "deny",
          "ruby -e*": "deny",
          "bash -c*": "deny",
          "sh -c*": "deny",
          "tee *": "deny",
          "* > *": "deny",
          "* >> *": "deny",
          "*>*": "deny",
          "*>>*": "deny",
          "git reset --hard*": "deny",
          "*ssh *": "deny",
          "*scp *": "deny",
          "*rsync *": "deny"
        }
      }
    },
    "coder": {
      "description": "Fast coding model that implements the Lead plan exactly (alias of build; use whichever name your workflow calls). Static model is opencode-go/deepseek-v4.1-flash (the off-peak paid primary); the clean free opencode models first, then Hydrogen up to 4000000 sent tokens per 24h, then the quota-zone and Bangkok peak/off-peak Paid Go overflow rule (off-peak DeepSeek then Ember, on-peak Ember then DeepSeek) is applied by the lead prompt and by relay.",
      "mode": "primary",
      "model": "opencode-go/deepseek-v4.1-flash",
      "prompt": "You are the fast build coder. Implement the approved Lead plan exactly as written, make no unrequested changes, run the stated test command, and report the modified files and test result. Replace this model with your own fast coder if you prefer a different one."
    },
    "build": {
      "description": "Fast coding model that implements the Lead plan exactly (used by Lead-mode delegation and npm run relay). Static model is opencode-go/deepseek-v4.1-flash (the off-peak paid primary); the clean free opencode models first, then Hydrogen up to 4000000 sent tokens per 24h, then the quota-zone and Bangkok peak/off-peak Paid Go overflow rule (off-peak DeepSeek then Ember, on-peak Ember then DeepSeek) is applied by the lead prompt and by relay.",
      "mode": "primary",
      "model": "opencode-go/deepseek-v4.1-flash",
      "prompt": "You are the fast build coder. Implement the approved Lead plan exactly as written, make no unrequested changes, run the stated test command, and report the modified files and test result. Replace this model with your own fast coder if you prefer a different one."
    }
  }
}
```

> **Static off-peak primary:** `agent.coder` and `agent.build` keep `"model": "opencode-go/deepseek-v4.1-flash"` as the static off-peak primary. During Bangkok peak (Monday–Friday 08:00–11:00 and 13:00–17:00) the Lead prompt selects `opencode/opencode-go/muse-ember-1.1` for delegated builds, and `npm run relay` chooses its default chain automatically from the current Bangkok time.

> Rule order in `permission.bash` matters (see [Command Permissions](#command-permissions) below). In the example above the Lead is Option A: `"*": "allow"` first, explicit allows next (`node`, `npm`, `paseo run*`, `git commit*`, `git push*`, inspection commands), then the denies last — inline evals (`node -e*`, `python3 -c*`, `bash -c*`, …), shell redirections (`* > *`, `* >> *`), and dangerous commands (`git reset --hard*`, `*ssh *`, `*scp *`, `*rsync *`) — so the denies win. `paseo run` waits by default; `--wait-timeout` sets the timeout and `--no-wait` opts out, so short smoke tests need no wait flag at all. The Lead prompt forbids `>`/heredoc in the delegated plan, so the plan text itself (one direct quoted argument) never needs a redirection. Regardless of the bash option you pick, the Lead's write/edit/patch/task/subagent tools stay disabled and `"permission": { "edit": "deny", "task": "deny" }` stays in place — that is what stops the Lead from editing files itself.

### Command Permissions

OpenCode evaluates `permission.bash` rules against the full command string and the **last matching rule wins**. Order your JSON keys accordingly: put broad rules first and specific `deny` rules after the `allow` rules they must override. If a delegated `paseo run ...` ever prompts or is denied, it is almost always a rule-order problem — check which rule matches last, not just whether an allow exists somewhere above.

**Option A — Recommended granular rules (used by the Lead example above):**

Starts with `"*": "allow"`, explicitly allows everyday development commands (`node *`, `npm *`, `paseo run*`, `git commit*`, `git push*`, plus read-only inspection), and then denies inline evals, shell file redirections, and dangerous commands:

```json
{
  "permission": {
    "edit": "deny",
    "task": "deny",
    "bash": {
      "*": "allow",
      "node *": "allow",
      "npm *": "allow",
      "paseo run*": "allow",
      "git commit*": "allow",
      "git push*": "allow",
      "node -e*": "deny",
      "python3 -c*": "deny",
      "bash -c*": "deny",
      "* > *": "deny",
      "* >> *": "deny",
      "git reset --hard*": "deny",
      "*ssh *": "deny",
      "*scp *": "deny",
      "*rsync *": "deny"
    }
  }
}
```

**Option B — Allow all commands (zero prompts):**

In `opencode.json` (top level, or under the agent you want prompt-free — e.g. `coder` / `build`):

```json
{ "permission": { "bash": { "*": "allow" } } }
```

…or, per run, skip prompts entirely with a Paseo bypass mode:

```bash
paseo run --mode bypassPermissions --provider opencode/opencode-go/deepseek-v4.1-flash --wait-timeout 14m --title "code: <short task name>" --cwd "/absolute/path/to/repo" "Implement exactly: <short plan>. Run the tests and report the modified files."
paseo run --mode full-access --provider opencode/opencode-go/deepseek-v4.1-flash --wait-timeout 14m --title "code: <short task name>" --cwd "/absolute/path/to/repo" "Implement exactly: <short plan>. Run the tests and report the modified files."
```

Both examples show the off-peak DeepSeek provider `opencode/opencode-go/deepseek-v4.1-flash`; during Bangkok peak (Monday–Friday 08:00–11:00 and 13:00–17:00) use the on-peak primary `opencode/opencode-go/muse-ember-1.1`.

> **Safety note for Option B:** allow-all removes the prompt, not the consequences — the agent can run any shell command in `--cwd`, including destructive or network commands the granular Option A denies. Use it only in a trusted, disposable, or version-controlled repo you can reset (`git status` / `git diff` afterwards), never against production, credentials, or a directory you cannot restore.

### Daily Usage Manual

Once the [One-Shot](#one-shot-setup-prompt-for-ai-agents) / [Manual Step-by-Step](#manual-step-by-step-setup-paseo--opencode) setup below is done and the bridge + tab are live, these are the commands you will actually type. Replace `/absolute/path/to/repo` with the real absolute path of the target repo every time — relative paths make delegated runs land in the wrong directory.

**Paseo CLI:**

```bash
# Lead Mode (recommended): Gemini Enterprise inspects read-only, plans in short plain prose,
# delegates one blocking build run, verifies (read / git status / git diff / tests), summarizes.
paseo run --mode lead --provider opencode/gemini-bridge/gemini-enterprise-neon --wait-timeout 14m --title "lead: <goal>" --cwd "/absolute/path/to/repo" "Inspect read-only and plan <goal> in short plain prose; delegate edits with one blocking paseo run --mode build command; verify with git status, git diff and <test command>; summarize."

# Plan mode: read-only planning through the bridge, no edits.
paseo run --mode plan --provider opencode/gemini-bridge/gemini-enterprise-carbon --cwd "/absolute/path/to/repo" "Summarize the architecture of this repo and list the files to touch for <goal>"

# Build mode: when YOU are driving, hand a short plan to the fast coder directly.
# Direct quoted argument only — no heredoc, no subshell, no redirection.
paseo run --mode build --provider opencode/opencode-go/deepseek-v4.1-flash --wait-timeout 14m --title "code: <short task name>" --cwd "/absolute/path/to/repo" "Implement exactly: <short plan>. Run <test command> and report the modified files."

# Zero-prompt run (Option B): trusted repos only — see the safety note under Command Permissions.
paseo run --mode bypassPermissions --provider opencode/opencode-go/deepseek-v4.1-flash --wait-timeout 14m --title "code: <short task name>" --cwd "/absolute/path/to/repo" "Implement exactly: <short plan>. Run <test command> and report the modified files."
```

> **Peak hours:** these build examples show the off-peak DeepSeek provider `opencode/opencode-go/deepseek-v4.1-flash`; during Bangkok peak (Monday–Friday 08:00–11:00 and 13:00–17:00) use the on-peak primary `opencode/opencode-go/muse-ember-1.1` instead.

**OpenCode CLI:**

```bash
# The same Lead agent, without Paseo in the loop (-m selects the bridge model)
opencode --agent lead -m gemini-bridge/gemini-enterprise-neon "Inspect this repo read-only, plan <goal> in short plain prose, delegate edits with one blocking paseo run --mode build command, then verify with git status, git diff and the tests."

# Drive the fast coder directly (agent.coder / agent.build default to this model)
opencode --agent coder "Implement exactly: <short plan>. Run <test command> and report the modified files."
```

**Paseo UI:**

1. Make sure the Paseo daemon is running and the bridge is up (`curl -s http://localhost:8765/api/status` shows a `ready: true` tab).
2. Create a new agent and pick provider/model **`opencode/gemini-bridge/gemini-enterprise-neon`**.
3. Pick the mode: **Lead** for the recommended workflow, **Plan** for read-only planning, **Build** to drive the fast coder yourself (off-peak DeepSeek `opencode/opencode-go/deepseek-v4.1-flash`; during Bangkok peak Monday–Friday 08:00–11:00 and 13:00–17:00 the on-peak primary is `opencode/opencode-go/muse-ember-1.1`), or **Bypass Permissions / Full Access** in a trusted repo when you want zero prompts (Option B). The `lead` agent from `opencode.json` appears here as the Lead mode/agent.
4. Set the working directory to the repo's absolute path (`--cwd` equivalent) and give the run a title such as `code: <short task name>`.
5. Paste a prompt that states the 6-step contract: read-only inspection, short plain-prose plan, one delegated build run, self-verification (`git status` / `git diff` / tests), at most one fix round, final summary. The coder chain runs the clean free opencode models first, then Hydrogen up to 4000000 sent tokens per 24h, then the Paid Go overflow picked by Bangkok time and quota zone (off-peak DeepSeek → Ember, on-peak Ember → DeepSeek), then the free tail sweep. Watch the run until the coder returns, then check `git diff` yourself before accepting.

### One-Shot Setup Prompt for AI Agents

Copy and paste this prompt into any coding agent (OpenCode, Claude Code, Cursor, Codex, or a Paseo agent) to perform the entire installation and verification automatically:

> **Copy-paste this prompt into your AI agent:**
> ```text
> Set up Gemini Bridge and connect it to Paseo (via OpenCode) on this machine. Follow every step carefully and do not overwrite any existing providers or secrets in my OpenCode config:
>
> 1. Preflight checks:
>    - Verify `node -v` (requires Node.js 18+), `opencode --version`, and `paseo --version`.
>    - If `opencode` or `paseo` is missing, stop and tell me how to install the missing binary before continuing.
>
> 2. Install Gemini Bridge:
>    - Clone https://github.com/astrathezero/gemini-enterprise-bridge.git (if not already present in the workspace) and run `npm install`.
>    - Run `node cli.js --test` to verify syntax and configuration.
>
> 3. Configure OpenCode (`~/.config/opencode/opencode.json`):
>    - Create `~/.config/opencode/` if it does not exist. If `opencode.json` already exists, back it up to `opencode.json.bak` and parse it cleanly; otherwise start from `{}`.
>    - Merge a `provider["gemini-bridge"]` entry (preserving all other keys and providers) with:
>      - `npm`: `"@ai-sdk/openai-compatible"`
>      - `name`: `"Gemini Web Bridge"`
>      - `options`: `{ "baseURL": "http://localhost:8765/v1", "apiKey": "not-needed" }`
>      - `models` (each with `"tool_call": true` and `"limit": { "context": 200000, "output": 32000 }`):
>        - `gemini-enterprise` ("Gemini Enterprise (tab's current model)")
>        - `gemini-enterprise-neon` ("Gemini Enterprise · Gemini 4 Neon")
>        - `gemini-enterprise-carbon` ("Gemini Enterprise · Gemini 4 Carbon")
>        - `gemini-enterprise-hydrogen` ("Gemini Enterprise · Gemini 4 Hydrogen")
>        - `gemini-enterprise-argon` ("Gemini Enterprise · Gemini 4 Argon")
>        - `gemini-enterprise-auto` ("Gemini Enterprise · Auto")
>        - `gemini-web` ("Google Gemini Web")
>        - `chatgpt-web` ("ChatGPT Web")
>        - `claude-web` ("Claude Web")
>    - Also merge the `agent.lead` entry from the complete example above (Gemini Enterprise Lead Engineer: write/edit/patch/task/subagent tools disabled, `"permission": { "edit": "deny", "task": "deny", "bash": ... }` set to Command Permissions **Option A** — `"*": "allow"` first, `node`/`npm`/`paseo run*`/`git commit*`/`git push*` allowed, then inline evals (`node -e*`, `python3 -c*`, `bash -c*`), redirections (`* > *`, `* >> *`) and dangerous commands (`git reset --hard*`, `*ssh *`, `*scp *`, `*rsync *`) denied, remembering last-matching-rule-wins; use Option B allow-all / `paseo run --mode bypassPermissions` only if I explicitly ask for zero prompts, with the safety note), paired with fast `agent.coder` / `agent.build` coder agents (`opencode-go/deepseek-v4.1-flash` as the static off-peak primary; the Bangkok peak rule — Monday-Friday 08:00-11:00 and 13:00-17:00 Bangkok time uses Ember primary then DeepSeek fallbacks, all other times including weekends use DeepSeek primary then Ember fallbacks — is applied by the lead prompt and by relay).
>    - Validate that `~/.config/opencode/opencode.json` is valid JSON.
>
> 4. Start Gemini Bridge:
>    - Check if port 8765 is already listening (`curl -sf http://localhost:8765/api/status`).
>    - If not running, start `npm start` in the background (or in a managed terminal) from the Gemini Bridge directory and wait until `http://localhost:8765/api/status` returns HTTP 200.
>
> 5. Pause for browser extension setup (human step):
>    - Print the exact absolute path to the `chrome-extension/` folder.
>    - Ask me to:
>      a) Open `chrome://extensions/` in Google Chrome, enable **Developer mode**, click **Load unpacked**, and select that `chrome-extension/` folder (or click **Reload** if already loaded).
>      b) Open my signed-in webchat tab — e.g. Gemini Enterprise (`https://vertexaisearch.cloud.google/...`), Gemini (`https://gemini.google.com`), ChatGPT (`https://chatgpt.com`), or Claude (`https://claude.ai`) — and keep it visible.
>    - Wait for me to confirm before continuing.
>
> 6. End-to-end verification:
>    - Call `curl -s http://localhost:8765/api/status` and confirm `tabs` contains at least one connected tab with `ready: true`.
>    - Call `curl -s http://localhost:8765/v1/models` and confirm the expected model IDs are listed.
>    - Verify Paseo sees OpenCode and the new provider by running:
>      `paseo run --provider opencode/gemini-bridge/gemini-enterprise "Reply with exactly: BRIDGE_OK"`
>      (or replace `gemini-enterprise` with the connected platform's model ID such as `gemini-web` / `chatgpt-web` / `claude-web`).
>    - Verify Lead mode resolves too: `paseo run --mode lead --provider opencode/gemini-bridge/gemini-enterprise "Reply with exactly: BRIDGE_OK"` (OpenCode equivalent: `opencode --agent lead`).
>    - Report the connected tab(s), available Paseo provider/model IDs, and the test result.
> ```

### Manual Step-by-Step Setup (Paseo + OpenCode)

#### Prerequisites
- **Node.js 18+** (`node -v`)
- **Google Chrome** with an active signed-in session on your target webchat
- **OpenCode CLI** installed (`opencode --version`)
- **Paseo** installed and daemon running (`paseo --version`), with the `opencode` provider enabled

#### Step 1: Clone, Install, and Start Gemini Bridge
```bash
git clone https://github.com/astrathezero/gemini-enterprise-bridge.git
cd gemini-enterprise-bridge
npm install
node cli.js --test
npm start
```
Confirm the server is up:
```bash
curl -s http://localhost:8765/api/status
```

#### Step 2: Load the Chrome Extension & Connect a Webchat Tab
1. Open `chrome://extensions/` in Google Chrome and turn on **Developer mode**.
2. Click **Load unpacked** and select `gemini-enterprise-bridge/chrome-extension/`.
3. Open your signed-in webchat tab (for example Gemini Enterprise at `https://vertexaisearch.cloud.google/<…>/home/cid/<cid>`) and keep it visible in its own window for full speed.
4. Confirm the tab is attached:
   ```bash
   curl -s http://localhost:8765/api/status | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.tabs)"
   ```

#### Step 3: Register `gemini-bridge` in OpenCode
Add (merge) the `gemini-bridge` entry under `"provider"` in **`~/.config/opencode/opencode.json`**:

```json
{
  "provider": {
    "gemini-bridge": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Gemini Web Bridge",
      "options": {
        "baseURL": "http://localhost:8765/v1",
        "apiKey": "not-needed"
      },
      "models": {
        "gemini-enterprise": {
          "name": "Gemini Enterprise (tab's current model)",
          "tool_call": true,
          "limit": { "context": 200000, "output": 32000 }
        },
        "gemini-enterprise-neon": {
          "name": "Gemini Enterprise · Gemini 4 Neon",
          "tool_call": true,
          "limit": { "context": 200000, "output": 32000 }
        },
        "gemini-enterprise-carbon": {
          "name": "Gemini Enterprise · Gemini 4 Carbon",
          "tool_call": true,
          "limit": { "context": 200000, "output": 32000 }
        },
        "gemini-enterprise-hydrogen": {
          "name": "Gemini Enterprise · Gemini 4 Hydrogen",
          "tool_call": true,
          "limit": { "context": 200000, "output": 32000 }
        },
        "gemini-enterprise-argon": {
          "name": "Gemini Enterprise · Gemini 4 Argon",
          "tool_call": true,
          "limit": { "context": 200000, "output": 32000 }
        },
        "gemini-enterprise-auto": {
          "name": "Gemini Enterprise · Auto",
          "tool_call": true,
          "limit": { "context": 200000, "output": 32000 }
        },
        "gemini-web": {
          "name": "Google Gemini Web",
          "tool_call": true,
          "limit": { "context": 200000, "output": 32000 }
        },
        "chatgpt-web": {
          "name": "ChatGPT Web",
          "tool_call": true,
          "limit": { "context": 200000, "output": 32000 }
        },
        "claude-web": {
          "name": "Claude Web",
          "tool_call": true,
          "limit": { "context": 200000, "output": 32000 }
        }
      }
    }
  }
}
```

> **Note:** Keep your existing `"provider"` entries in `opencode.json` — only add/update the `"gemini-bridge"` block. Setting `"tool_call": true` is required so OpenCode/Paseo sends tool schemas through the bridge. For the recommended Lead workflow, also add the `agent.lead`, `agent.coder`, and `agent.build` entries from the [complete example above](#-recommended-primary-workflow-paseo-lead-mode) (Lead: write/edit/patch/task/subagent tools disabled, `"permission": { "edit": "deny", "task": "deny", ... }`; bash per [Command Permissions](#command-permissions) — Option A recommended, Option B allow-all for zero prompts).

#### Step 4: Verify Through Paseo
Run a quick smoke test via Paseo (replace the model ID if you are using a different tab/variant):

```bash
# Using Gemini Enterprise (auto-selects Gemini 4 Neon in the tab)
paseo run --provider opencode/gemini-bridge/gemini-enterprise-neon "Reply with exactly: BRIDGE_OK"

# Using read-only plan mode
paseo run --provider opencode/gemini-bridge/gemini-enterprise-carbon --mode plan "Summarize the architecture of this repo"

# Recommended: Lead mode (Paseo CLI / UI mode "Lead"; OpenCode: opencode --agent lead)
paseo run --mode lead --provider opencode/gemini-bridge/gemini-enterprise-neon --wait-timeout 14m "Inspect read-only and plan <goal> in short plain prose; delegate edits with one paseo run --mode build"

# Direct build mode with a fast coder (plan as one direct quoted argument)
paseo run --mode build --provider opencode/opencode-go/deepseek-v4.1-flash --wait-timeout 14m --title "code: <short task name>" --cwd "/absolute/path/to/repo" "Implement exactly: <short plan>. Run the tests and report the modified files."
```

> **Peak hours:** the direct build command shows the off-peak DeepSeek provider `opencode/opencode-go/deepseek-v4.1-flash`; during Bangkok peak (Monday–Friday 08:00–11:00 and 13:00–17:00) the on-peak primary is `opencode/opencode-go/muse-ember-1.1`.

#### Troubleshooting Paseo Integration
| Symptom | Cause & Fix |
| --- | --- |
| `HTTP 503: no Gemini Enterprise tab connected` | Bridge is running, but no matching Chrome tab is attached. Open the target webchat URL and reload the extension in `chrome://extensions/`. |
| Paseo does not list `gemini-bridge/*` models | Check `~/.config/opencode/opencode.json` for JSON syntax errors (`node -e "JSON.parse(require('fs').readFileSync(process.env.HOME+'/.config/opencode/opencode.json','utf8'))"`) and confirm Paseo's `opencode` provider is available. |
| Agent responds without calling tools | Ensure `"tool_call": true` is set on every model entry in `opencode.json`. |
| Very slow responses on Enterprise | Chrome throttles hidden tabs. Keep the Gemini Enterprise tab visible (ideally in its own window). |
| Lead's delegated `paseo run ...` prompts or is denied | `permission.bash` is last-matching-rule-wins: check the rule that matches last, not just any allow. Use Command Permissions Option A (`paseo run*` allowed, redirections/evals/`git reset --hard`/`ssh`/`scp`/`rsync` denied after it), or Option B allow-all / `paseo run --mode bypassPermissions` in a trusted repo. |
| `PROMPT_TOO_LARGE` / malformed tool-call JSON / DLP reply block in Lead mode | The Lead sent a giant patch/diff or realistic sample data through webchat. Keep the Lead to the 6-step loop: read-only inspection, short plain-prose plan, one blocking `paseo run --mode build` with `--title "code: ..."` and `--cwd "<abs path>"`, self-verification, at most one fix round, final summary (3–5 turns). |

---

## Relay: Planner–Coder Workflow with Paseo

`npm run relay` automates the hand-off between two [Paseo](https://paseo.dev) agents — the same inspect → short-prose plan → delegated build → verify loop as [Paseo Lead Mode](#-recommended-primary-workflow-paseo-lead-mode), but unattended:
1. **Planner** (default: Gemini Enterprise through this bridge, in read-only `plan` mode) inspects the repo and writes a plan, saved to `.bridge/plans/<timestamp>.md`.
2. **Coder** (default: clean free opencode models -> Hydrogen (rolling 24h soft cap) -> Paid Go overflow; a fast coding model in `build` mode) implements the approved plan. Step 1 is `opencode/opencode/deepseek-v4.1-flash-free` (DeepSeek Free), step 2 is `opencode/opencode/muse-ember-1.1-free` (Ember Free), then `opencode/opencode/flint-v1.1-free`, `opencode/opencode/hy4-flash-free`, and `opencode/opencode/mimo-v2.6-flash-free`, then `opencode/gemini-bridge/gemini-enterprise-hydrogen` while its rolling 24h sent tokens stay below 4000000; only after Hydrogen does the Paid Go overflow run, chosen from the OpenCode Go quota zone and the current Bangkok time. Before choosing the overflow, relay runs `paseo usage --json` (best effort, never failing the run), reads the `opencode-go` entry's `monthly` and `weekly` windows (`remainingPct` and `resetsAt`), and keeps a local snapshot history of monthly `remainingPct` with timestamps in `RELAY_USAGE_STATE_FILE` (default `~/.cache/relay/opencode-go-usage.json`). Snapshots older than 7 days are dropped, and when `remainingPct` increases between snapshots (a monthly reset) every snapshot up to and including the last increase is dropped. Burn rate is the average monthly `remainingPct` drop per day over the last 7 days (fewer than two usable snapshots means no burn rate). A 2 percent monthly reserve floor is kept (`MONTHLY_RESERVE_PCT = 2`): `usablePct = max(0, monthly remainingPct - 2)`, monthly `remainingPct` at or below 2 percent is always red, and `perDay` is `usablePct` divided by days until monthly `resetsAt`. Zones (applied after the clean free models and Hydrogen): **red** when weekly `remainingPct` is below 25 and weekly `resetsAt` is more than 1 day away, monthly `remainingPct` is at or below 2 percent, or `perDay` is below the burn rate — Paid Go overflow: `opencode/opencode-go/muse-ember-1.1` (Muse Ember 1.1, paid non-free), then `opencode/opencode-go/deepseek-v4.1-flash` (DeepSeek V4.1 Flash), then the free tail; **yellow** when `perDay` is below 1.5x the burn rate — only the single time-based Paid Go model (peak `opencode/opencode-go/muse-ember-1.1`, off-peak `opencode/opencode-go/deepseek-v4.1-flash`), then the free tail; **green** otherwise — the full Bangkok time-based paid chain. With no burn rate history (fewer than two snapshots), the old 3 percent rule applies: red when `perDay` is below 3, green otherwise; no monthly quota is green. Comparisons are strict less-than, so `perDay` equal to the burn rate is yellow and `perDay` equal to 1.5x the burn rate is green. Peak is Monday to Friday 08:00-11:00 and 13:00-17:00 Bangkok time; every other time, including Saturday and Sunday, is off-peak. Green off-peak chain after the clean free models and Hydrogen: `opencode/opencode-go/deepseek-v4.1-flash`, then `opencode/opencode-go/muse-ember-1.1`. Green on-peak chain: `opencode/opencode-go/muse-ember-1.1`, then `opencode/opencode-go/deepseek-v4.1-flash`. If a coder run fails before completion, relay logs the failure and retries the next provider in the active chain order using the same prompt, title, mode, cwd, and timeout for every attempt. After the configured attempts fail, relay moves on to free opencode models: with the default `--coder-free-fallbacks auto` it discovers them by running `opencode models` (falling back to the built-in preferred list when that yields nothing), otherwise it uses the comma-separated list you pass. Jev, iceman, and nemotron free ids are always excluded from every free list (and the default tail contains no iceman, nemotron, jev, or tidepool ids). When an attempt reports `Free usage limit reached`, the rest of that opencode pool (`opencode` or `opencode-go`) is skipped for the rest of the UTC day (until 00:00 UTC, 07:00 Bangkok), the exhaustion and the pool usage seen in `opencode stats` are persisted (calibration history, latest 10 per metric) in `RELAY_FREE_STATE_FILE` (default `~/.cache/relay/opencode-free-state.json`, written only on a real limit error), and remaining models of the other pool are still tried. A soft guard can also skip a pool earlier: relay reads `opencode stats --days 0 --models --cost --json` (or `RELAY_OPENCODE_STATS_JSON` when set; empty or `{}` disables it) and skips a pool whose steps or non-cache tokens reach 80% of its calibrated limit (the average of its calibration history), or of `RELAY_FREE_STEP_LIMIT` / `RELAY_FREE_TOKEN_LIMIT` when those overrides are set. If every attempt fails, all providers and errors are reported together. `--coder-fallback off` (or `none`) and `--coder-fallbacks off` (or `none`) empty only the configured chain; `--coder-free-fallbacks off` (or `none`) empties only the free list. An explicit `--coder` is tried first and still gets the fallback chain from the current branch; explicit `--coder`, `--coder-fallback`, or `--coder-fallbacks` flags skip the automatic quota recomputation and never touch the snapshot state file. Set `RELAY_NOW_ISO` to an ISO timestamp (for example `2026-12-21T02:00:00Z`) to override the moment used for the default quota-aware time-based selection. Set `RELAY_USAGE_STATE_FILE` to move the snapshot history file (default `~/.cache/relay/opencode-go-usage.json`). Set `RELAY_OPENCODE_GO_USAGE_JSON` to raw `paseo usage --json` output to use it instead of running `paseo usage --json` (mainly for tests). Set `RELAY_FREE_STATE_FILE` to move the free-pool exhaustion/calibration file, `RELAY_OPENCODE_STATS_JSON` to raw `opencode stats` output for the soft guard, and `RELAY_FREE_STEP_LIMIT` / `RELAY_FREE_TOKEN_LIMIT` to override the calibrated step/token limits. The Hydrogen soft cap reads `BRIDGE_USAGE_LOG` (default `.bridge/usage.jsonl`; `0`/`off`/`false`/`no`/`none` disables it) and `RELAY_HYDROGEN_TOKEN_LIMIT` overrides the 4000000-token cap; at or over the cap Hydrogen is skipped to Paid Go, and a Hydrogen quota error (`quota_exceeded`) marks it exhausted in the free state until the next UTC midnight. `node scripts/free-state.js status` shows the Hydrogen 24h usage and whether it is AVAILABLE or EXHAUSTED (soft cap reached).
3. **Review loop (optional `--review`):** The planner reviews the `git diff` (and `--test` output) and sends fixes back to the coder until `APPROVED` or `--rounds` is reached.

```bash
# Plan only (read-only)
npm run relay -- "add a --json flag to the status command" --plan-only

# Plan with a specific Gemini Enterprise variant, then auto-approve coding
npm run relay -- "fix the flaky upload test" --planner opencode/gemini-bridge/gemini-enterprise-carbon --yes

# Full run with automated test & review loop
npm run relay -- "add dark mode" --review --rounds 2 --test "npm test"
```

| Flag | Default | Description |
| --- | --- | --- |
| `--cwd <dir>` | current directory | Target repository directory |
| `--planner <provider/model>` | `opencode/gemini-bridge/gemini-enterprise` | Planner agent (read-only plan mode) |
| `--coder <provider/model>` | Clean free -> Hydrogen (4000000 sent tokens per 24h) -> Paid Go: `opencode/opencode/deepseek-v4.1-flash-free`, then `opencode/opencode/muse-ember-1.1-free`, `opencode/opencode/flint-v1.1-free`, `opencode/opencode/hy4-flash-free`, `opencode/opencode/mimo-v2.6-flash-free`, then `opencode/gemini-bridge/gemini-enterprise-hydrogen`, then Paid Go overflow by quota zone and Bangkok time (red: `opencode/opencode-go/muse-ember-1.1`, `opencode/opencode-go/deepseek-v4.1-flash`; yellow: single time-based paid model; green off-peak: `opencode/opencode-go/deepseek-v4.1-flash`, `opencode/opencode-go/muse-ember-1.1`; green on-peak: `opencode/opencode-go/muse-ember-1.1`, `opencode/opencode-go/deepseek-v4.1-flash`) | Coder agent (build mode). Checks the OpenCode Go monthly and weekly quota and the local snapshot history first; keeps a 2 percent monthly reserve floor (`MONTHLY_RESERVE_PCT = 2`: `usablePct = max(0, monthly remainingPct - 2)`, monthly `remainingPct` at or below 2 percent forces red); peak is Monday-Friday 08:00-11:00 and 13:00-17:00 Bangkok time and every other time including weekends is off-peak |
| `--coder-fallback <provider/model>` | next model in the active clean free chain (`opencode/opencode/muse-ember-1.1-free` by default; the full chain then runs Hydrogen, then Paid Go overflow, with the 2 percent monthly reserve floor applied) | Single-entry fallback chain: retry coding once with this provider if the primary coder fails before completion; `off`/`none` empties the chain |
| `--coder-fallbacks <provider/model,...>` | active chain: clean free fallbacks `opencode/opencode/muse-ember-1.1-free`, `opencode/opencode/flint-v1.1-free`, `opencode/opencode/hy4-flash-free`, `opencode/opencode/mimo-v2.6-flash-free`, plus Hydrogen, plus the zone Paid Go overflow (green off-peak `opencode/opencode-go/deepseek-v4.1-flash,opencode/opencode-go/muse-ember-1.1`; green on-peak `opencode/opencode-go/muse-ember-1.1,opencode/opencode-go/deepseek-v4.1-flash`; yellow single time-based paid model; red `opencode/opencode-go/muse-ember-1.1,opencode/opencode-go/deepseek-v4.1-flash`) | Ordered fallback chain (comma-separated, tried in order) if the primary coder fails before completion; `off`/`none` disables the whole chain; the 2 percent monthly reserve floor applies to the quota zone (`remainingPct` at or below 2 percent forces red). If both flags appear, the last one wins |
| `--coder-free-fallbacks <list or auto>` | `auto` | Free opencode models tried after the configured coder chain fails. `auto` discovers them with `opencode models` (jev, iceman, and nemotron free ids are always excluded); a comma-separated list is used as given; `off`/`none` disables the free stage |
| `--bridge <url>` | `http://localhost:8765` | Bridge URL for `/api/status` preflight |
| `--yes` | off | Skip interactive plan approval |
| `--plan-only` | off | Stop after saving and printing the plan |
| `--review` | off | Run planner diff-review loop after coding |
| `--rounds <n>` | `1` | Max review rounds with `--review` |
| `--timeout <dur>` | `15m` | Paseo `--wait-timeout` per agent run |
| `--test "<cmd>"` | — | Command run in `--cwd` before each review |

> **Daily Free First quota rule (burn rate, zones, weekly cap):** Every branch starts with the clean free opencode models `opencode/opencode/deepseek-v4.1-flash-free`, `opencode/opencode/muse-ember-1.1-free`, `opencode/opencode/flint-v1.1-free`, `opencode/opencode/hy4-flash-free`, `opencode/opencode/mimo-v2.6-flash-free`, then Hydrogen `opencode/gemini-bridge/gemini-enterprise-hydrogen` up to 4000000 sent tokens per rolling 24h (from `BRIDGE_USAGE_LOG`, default `.bridge/usage.jsonl`; `RELAY_HYDROGEN_TOKEN_LIMIT` overrides), before any Paid Go overflow. Before selecting the overflow, relay checks the OpenCode Go quota with `paseo usage --json` (the `opencode-go` entry's `monthly` and `weekly` windows: `remainingPct` and `resetsAt`). It keeps a local snapshot history of monthly `remainingPct` with timestamps in `RELAY_USAGE_STATE_FILE` (default `~/.cache/relay/opencode-go-usage.json`); snapshots older than 7 days are dropped, and when `remainingPct` increases between snapshots (a monthly reset) every snapshot up to and including the last increase is dropped. Burn rate is the average monthly `remainingPct` drop per day over the last 7 days; fewer than two usable snapshots means no burn rate. `perDay` is monthly `remainingPct` divided by days until monthly `resetsAt`. Zones (after the clean free models and Hydrogen): **red** when weekly `remainingPct` is below 25 and weekly `resetsAt` is more than 1 day away, or when `perDay` is below the burn rate — Paid Go overflow `opencode/opencode-go/muse-ember-1.1`, `opencode/opencode-go/deepseek-v4.1-flash`, then the free tail; **yellow** when `perDay` is below 1.5x the burn rate — one paid attempt only, the time-based model (peak `opencode/opencode-go/muse-ember-1.1`, off-peak `opencode/opencode-go/deepseek-v4.1-flash`), then the free tail; **green** otherwise — the full Bangkok time-based paid chain (off-peak DeepSeek Go then Ember Go; on-peak Ember Go then DeepSeek Go). Comparisons are strict less-than, so `perDay` equal to the burn rate is yellow and `perDay` equal to 1.5x the burn rate is green. With no burn rate history (fewer than two snapshots), the older 3 percent rule applies: red when `perDay` is below 3, green otherwise; no monthly quota is green. The clean free opencode tail runs unchanged after the configured attempts; jev, iceman, and nemotron free ids are always excluded (the default tail list has no iceman, nemotron, jev, or tidepool ids). Free-pool exhaustion (`Free usage limit reached`) persists until 00:00 UTC (07:00 Bangkok) in `RELAY_FREE_STATE_FILE` (default `~/.cache/relay/opencode-free-state.json`), which also keeps per-pool calibration history (latest 10 step/token limits, recorded from `opencode stats` usage at the limit error). The soft guard skips a pool at 80% of its calibrated (or overridden) step/token limit using `opencode stats --days 0 --models --cost --json`. Set `RELAY_USAGE_STATE_FILE` to move the snapshot history file, `RELAY_OPENCODE_GO_USAGE_JSON` to raw `paseo usage --json` output to use it instead of the live call (mainly for tests), `RELAY_FREE_STATE_FILE` to move the free-pool state file, `RELAY_OPENCODE_STATS_JSON` to raw `opencode stats` output (empty or `{}` disables the soft guard lookup), and `RELAY_FREE_STEP_LIMIT` / `RELAY_FREE_TOKEN_LIMIT` to override the calibrated limits. Set `BRIDGE_USAGE_LOG` to move the bridge usage log read for the Hydrogen soft cap (`0`/`off`/`false`/`no`/`none` disables it) and `RELAY_HYDROGEN_TOKEN_LIMIT` to override the 4000000 Hydrogen cap.

---

## Native File & Binary Uploads

Attach local PDFs, images, spreadsheets, archives, or code files directly to active webchat sessions:

- **Interactive CLI:** `gemini-bridge> /upload ./report.pdf Summarize the key findings`
- **HTTP upload:** `curl -F "file=@./photo.png" "http://localhost:8765/upload?prompt=Describe+this"` (or stage via `POST /v1/files` / `POST /upload`)
- **OpenAI API:** Pass `extra_body={"files": ["/path/to/data.csv"]}` or standard multimodal `image_url` data URLs
- **Anthropic API:** Pass base64 `image` content blocks in `messages`
- **Control Panel PWA:** Attach files directly in the web console
- **Staged-upload caps:** Files staged in memory (`POST /v1/files` / `POST /upload`) expire after **1 hour**, with at most **50 files** and **200 MB** total retained — the oldest staged files are evicted first, so a long-running bridge cannot grow without bound.

---

## Additional Integrations

### Google Antigravity SDK & `/hydrogen` Skill
- Ready-to-run `LocalOpenAIAgentConfig` example in [`examples/antigravity_agent.py`](examples/antigravity_agent.py).
- Bundled `/hydrogen` slash command skill in [`skills/hydrogen/`](skills/hydrogen/) (`cp -r skills/hydrogen/* ~/.gemini/config/skills/hydrogen/`).

### Android Pocket Server Offload (Oorty / Laya)
Optionally offload System 1 log pruning (`/prune`) and destructive-command risk gating (`/risk`) to an Android phone running [Oorty](https://github.com/Sednium-Technologies/OORTY) (Laya server on port `8000`) or Termux (`bash phone-bridge/termux_setup.sh`), bridged via USB with `bash phone-bridge/adb_connect.sh`. If no phone server is reachable, the bridge bypasses it with zero delay.

---

## CLI Flags & Environment Variables

### CLI Flags (`node cli.js [options]`)
| Flag | Default | Description |
| --- | --- | --- |
| `-p, --port <number>` | `8765` | HTTP proxy, PWA, and WebSocket server port |
| `--safe` | enabled | Enable humanized pacing and jitter delays |
| `--fast` | off | Disable safety pacing delays (same as `BRIDGE_FAST=1`) |
| `--thread-mode <mode>` | `auto` | Conversation mapping: `auto`, `new`, or `current` |
| `--no-repl` | off | Disable the interactive CLI prompt (for Docker / daemons) |
| `-t, --test` | — | Verify syntax/config and exit |
| `-h, --help` | — | Show CLI help |

### Environment Variables
| Variable | Default | Description |
| --- | --- | --- |
| `PORT` / `WS_PORT` | `8765` | Server port (overridden by `--port`) |
| `BRIDGE_HOST` / `HOST` | _(all)_ | Bind interface (e.g. `0.0.0.0` in Docker) |
| `BRIDGE_FAST` | `0` (safe pacing on) | Set `1` to disable humanized pacing/jitter delays (same as `--fast`) |
| `BRIDGE_NO_REPL` | `0` | Set `1` to disable interactive CLI prompt (same as `--no-repl`) |
| `BRIDGE_DEFAULT_PLATFORM` | _(unset)_ | Default tab for unqualified model IDs (`Gemini`, `Gemini Enterprise`, `ChatGPT`, `Claude`) |
| `BRIDGE_THREAD_MODE` | `auto` | Same as `--thread-mode` (`auto`, `new`, `current`) |
| `BRIDGE_MAX_CONTEXT_CHARS` | `480000` | Conversation chars over which the bridge proactively starts a new thread with a compacted transcript instead of continuing the oversized webchat conversation, if that frees at least a quarter of this size (`0` disables the proactive cap) |
| `BRIDGE_COMPACT_CHARS` | `240000` | Target size of a compacted transcript after exceeding the context limit or a `PROMPT_TOO_LARGE` rejection |
| `BRIDGE_COMPACT_TOOL_RESULT_CHARS` | `20000` | Max chars kept from older tool results when compacting a transcript |
| `BRIDGE_TOOL_STYLE` | `auto` | Tool-call prompt wording: `auto` (`script` for Enterprise, `protocol` for others), `script`, or `protocol` |
| `BRIDGE_TOOL_RETRIES` | `2` | Self-repair attempts for malformed tool calls |
| `BRIDGE_TAB_WAIT_MS` | `10000` | Wait time for target tab to (re)connect before HTTP 503 |
| `BRIDGE_ORPHAN_GRACE_MS` | `20000` | Grace period before a prompt whose tab was closed/reloaded fails fast with HTTP 503 (`90000` ms while the tab is navigating for a thread switch) |
| `BRIDGE_START_TIMEOUT_MS` | `60000` | Timeout waiting for webchat to start answering |
| `BRIDGE_MAX_GENERATION_MS` | `600000` | Max wait for one complete answer (10 min for thinking models) |
| `BRIDGE_TOOL_DESC_CHARS` | `500` | Max chars per tool description in prompt (`0` = full) |
| `BRIDGE_PARAM_DESC_CHARS` | `120` | Max chars per parameter description in prompt (`0` = full) |
| `BRIDGE_REDACT_SECRETS` | `1` (on) | Redact secrets in tool results/attachments and put them back in the reply (`0` disables) |
| `BRIDGE_REDACT_STRICT` | on for Enterprise | Also redact literals compared to sensitive names and all username/password values in tool results (`0` off, `1` all platforms; old name `BRIDGE_REDACT_COMPARISONS`) |
| `BRIDGE_MASK_PII` | on for Enterprise only | Reversible PII vault masking (`lib/pii.js`): Thai IDs/bank accounts, Luhn-valid payment cards, decimals that read as one of those numbers, e-mails (except `git@`/`noreply@` prefixes), Thai phones, issuable US SSNs (`1` = on everywhere, `0` = off) |
| `BRIDGE_POLICY_BLOCK` | `reply` | Gemini Enterprise policy blocks: `reply` reports them to the agent as a normal `content_filter`/`refusal` reply, `error` fails with HTTP 400 `content_policy` |
| `BRIDGE_MAX_PARALLEL` | `0` (one per tab) | Most prompts in flight per platform at once (`1` = one at a time) |
| `BRIDGE_STATE_DIR` | `~/.local/state/gemini-bridge` | [State folder](#state-folder): where the bridge keeps threads, the usage log, blocked prompts and the masking key |
| `BRIDGE_USAGE_LOG` | `usage.jsonl` in the state folder | Per-request token usage log, one JSON line each (`0` disables) |
| `BRIDGE_BLOCKED_DIR` | `blocked/` in the state folder | One text file per prompt a policy blocked, as sent (redacted and PII-masked), newest 200 kept; replies with unusable tool calls go to `broken-calls` next to it, newest 50 (`0` disables both) |
| `BRIDGE_POLICY_RETRY` | on | Resend once when Gemini Enterprise blocks what is likely the model's own reply (the block arrives only after a full generation); `0` disables |
| `BRIDGE_POLICY_WITHHOLD` | `1` | On a policy block, resend once in a new thread with lines about credentials (client secret, refresh/access token, API key, password, private key, `.env`) and access-control/paywall function identifiers (`checkPaidAccess`, `getEncryptKey`, `decryptChapter`, `purchaseChapter`, `confirmBulkPurchase`) in non-system messages replaced by a marker that is turned back into those lines in the reply; if it is still blocked, once more without the tool outputs the conversation has not accepted yet (`0` disables both) |
| `BRIDGE_POLICY_RETRY_MIN_MS` | `10000` | How long after sending a block must arrive to count as a reply block (faster blocks are the prompt itself and are not retried) |
| `BRIDGE_THREADS_FILE` | `threads.json` in the state folder | Saved conversation threads restored after a restart, so continuations send only the delta (`0` disables) |
| `BRIDGE_BUSY_WAIT_MS` | `180000` | How long a request waits for a busy tab (`tab_busy`) to free up before failing (`0` fails fast) |
| `BRIDGE_QUOTA_COOLDOWN_MS` | `1800000` | After a Gemini Enterprise daily-quota error (HTTP 429 `quota_exceeded`), refuse new requests for this many ms without typing into the page (`0` = off) |
| `BRIDGE_SUGGESTIONS` | `question` | Gemini Enterprise follow-up chips after an answer: `question` (default, a `question` tool call when the harness offers one), `text` (plain list appended to the reply), or `off` |
| `BRIDGE_SUGGESTIONS_WAIT_MS` | `2500` | How long to wait for the follow-up chips to render after an answer (clamped to `0`–`10000` ms) |
| `PHONE_ENDPOINT` | `http://localhost:8000` | Optional Oorty/Laya phone offload URL |
| `PASEO_BIN` | `paseo` | Paseo executable path used by `npm run relay` |
| `RELAY_FREE_STATE_FILE` | `~/.cache/relay/opencode-free-state.json` | Persisted free-pool exhaustion (until 00:00 UTC, 07:00 Bangkok) and calibration state for `npm run relay`; written only on a real `Free usage limit reached` error |
| `RELAY_OPENCODE_STATS_JSON` | `opencode stats --days 0 --models --cost --json` | Raw stats output for the relay soft guard (80% of the calibrated limit); empty or `{}` disables it |
| `RELAY_FREE_STEP_LIMIT` | calibrated average | Override the free-pool step limit used by the relay soft guard |
| `RELAY_FREE_TOKEN_LIMIT` | calibrated average | Override the free-pool token limit used by the relay soft guard |
| `GEMINI_BRIDGE_ENV_FILE` | `~/.config/gemini-bridge/service.env` (macOS), `%APPDATA%\gemini-bridge\service.env` (Windows) | Env file the background service loads at each start |
| `GEMINI_BRIDGE_PROFILE` | `~/.config/gemini-bridge-profile` | Chrome user-data profile directory used by `launch-headless.sh` (`npm run headless` / `headless:login`) |
| `GEMINI_BRIDGE_DIR` | _(unset)_ | Bridge repo directory for `skills/hydrogen/scripts/query_hydrogen.py` (a candidate directory containing `cli.js` when auto-launching the bridge) |
| `NODE_BIN` | `command -v node` | macOS `service:install` only: the node binary the LaunchAgent runs |

### State folder

The bridge writes its own files to one folder per user, outside the checkout, so a repo that lies in OneDrive, iCloud or Dropbox does not upload them: `threads.json`, `usage.jsonl`, `blocked/`, `broken-calls/` and `mask.key`. The default is `~/.local/state/gemini-bridge` (Windows: `%LOCALAPPDATA%\gemini-bridge\state`; Docker: the `deploy/bridge-data` volume). `BRIDGE_STATE_DIR` picks another one; set it for the service and for the shell that runs `npm run usage` or the relay, which read the same usage log.

Earlier versions used `.bridge/` in the repo. To keep the saved threads and the usage history, stop the bridge and move those files over. Leave `mask.key` behind and delete it when the old folder was synced: a new one is made, and open conversations that hold masked values are sent once more in full.

### Follow-up suggestions

After an answer, Gemini Enterprise shows clickable follow-up chips (“คำแนะนำ”). The extension reads them from the latest answer's shadow DOM, and the bridge carries them to the harness: when the request offers a `question` tool (with a `questions` parameter, as in opencode/Paseo), the reply ends with a synthesized `question` tool call so the harness shows buttons; otherwise the chips are appended to the reply as a plain-text list. Set `BRIDGE_SUGGESTIONS=text` to always use the text list, or `off` to ignore the chips. The same machinery answers a quota cooldown: while blocked, a `question` tool gets a “Reset & retry now / Keep waiting” button instead of a 429, and picking reset clears the cooldown and resends the original request.

---

## API & WebSocket Reference

### HTTP Endpoints
- `GET /` — Installable Control Panel PWA
- `GET /v1/models`, `GET /v1/models/{id}` — Active models & variants (OpenAI shape, or Anthropic shape with `anthropic-version` header)
- `POST /v1/chat/completions` — OpenAI Chat Completions (tools, streaming SSE, `usage`, `X-Bridge-Thread` header)
- `POST /v1/messages` — Anthropic Messages API (tools, streaming SSE, Anthropic error shapes)
- `POST /v1/messages/count_tokens` — Token-count estimate (`chars / 4`)
- `GET /v1/usage` — Token totals since start, overall and per platform/model, including the prompt-composition breakdown (`system` / `tools` / `tool_results` / `conversation` / `framing` token totals)
- `POST /upload`, `POST /v1/files` — Stage or immediately send file attachments (staged files expire after 1 hour; caps of 50 files / 200 MB)
- `GET /api/status`, `GET /api/events`, `POST /api/prompt`, `POST /api/open-tab`, `GET /api/activity`, `POST /api/activity/clear` — Control Panel API

### Parallel requests

Open the same webchat (e.g. Gemini Enterprise) in several Chrome tabs and requests run side by side, one per tab:

- Each request leases one tab for its whole run (main prompt and tool-call fix prompts) and releases it at the end; when every tab is busy, requests wait in arrival order.
- Each harness session keeps its own webchat conversation (by URL). A conversation is locked while a request writes into it, so two requests never type into the same chat; a conversation is continued in the tab already showing it when possible.
- A tab that reports busy (e.g. you are typing in it) is skipped and the request retried on another tab.
- Requests fall back to one at a time when `--thread-mode current` is set or a tab runs an older extension without tab ids (reload the extension after updating).
- Keep each tab visible (its own window) for full speed; hidden tabs are throttled by Chrome.

### Token usage

Webchats report no token counts, so every number is an estimate (`chars / 4`). Each request records:

| Field | Meaning |
|---|---|
| `input_tokens` | Transcript tokens neither cached nor cache-written |
| `cache_read_input_tokens` | Transcript the webchat already held when the bridge continued a thread (sent as a delta, not again) |
| `cache_creation_input_tokens` | Transcript sent to open a new thread the bridge will continue later |
| `output_tokens` | Reply tokens, tool-call fix replies included |
| `sent_tokens` | What actually went to the webchat, fix prompts included |

The three input fields add up to the full transcript. Responses carry them in the API's own shape: Anthropic `usage` (also in the streaming `message_delta`), and OpenAI `usage.prompt_tokens_details.cached_tokens`. Every request is appended to `BRIDGE_USAGE_LOG`; in Docker it lands in `deploy/bridge-data/usage.jsonl`. Failed requests and quota events are logged too, and `npm run usage` summarises them by day and by quota window.

**Prompt composition breakdown.** Each logged request also records where its prompt characters went, converted to token estimates (`system_tokens`, `tools_tokens`, `tool_results_tokens`, `conversation_tokens`, `framing_tokens` — framing absorbs headers/separators and masking length changes). `GET /v1/usage` exposes the running totals as a `breakdown` object per total/platform/model, and `npm run usage` (from `scripts/usage-report.js`) reports average composition split into full vs delta turns per platform/model:

```bash
npm run usage                                            # all days, by day + quota window + composition
npm run usage -- --days 7                                # last 7 local days, today included
npm run usage -- --days 7 --platform "Gemini Enterprise" # case-insensitive platform substring
npm run usage -- --by-source                             # also group composition by source (openai/anthropic)
npm run usage -- --file /path/to/usage.jsonl --json      # explicit log file, machine-readable output
```

### WebSocket (`ws://localhost:8765`)
| Message | Direction | Purpose |
| --- | --- | --- |
| `HELLO` | Browser → CLI | Reports platform, model, URL, visibility/focus state, and `capabilities` (`threads`, `prompt-ids`) |
| `STATUS` | Browser → CLI | Model switch notifications, visibility updates, and extension log lines |
| `PROMPT` | CLI → Browser | `{ id, text, files, thread, desiredModel?, startTimeoutMs, maxWaitMs }` |
| `RESPONSE` | Browser → CLI | `{ id, text, url, model }` — finished markdown reply, conversation URL, and active model |
| `ERROR` | Browser → CLI | `{ id, message, code? }` — send failure, timeout, or `content_policy` block |

---

## Project Structure & Testing

```text
├── cli.js                    # HTTP/WebSocket server, OpenAI & Anthropic proxy, interactive CLI
├── tools.js                  # Local CLI tool runner (run_command, read_file, write_file)
├── lib/                      # 16 modules:
│   ├── anthropic.js          # Anthropic Messages API translator & SSE serializer
│   ├── blocked.js            # Blocked-prompt audit store (blocked/ in the state folder, mode 0600, newest 200)
│   ├── busywait.js           # Busy-tab waiting policy (BRIDGE_BUSY_WAIT_MS)
│   ├── compact.js            # Oversized-transcript compaction (PROMPT_TOO_LARGE recovery)
│   ├── pii.js                # Masks personal data (Thai IDs/accounts, Luhn cards, e-mails, phones, US SSNs); store that puts every hidden value back
│   ├── prompt.js             # Prompt builder (script & protocol styles, delta prompts, composition breakdown)
│   ├── redact.js             # Secret redaction engine & Enterprise policy-block detection/recovery
│   ├── relay.js              # Paseo planner–coder relay logic (npm run relay)
│   ├── routing.js            # Multi-tab router & Gemini Enterprise variant parser
│   ├── statedir.js           # Folder for the files the bridge writes (BRIDGE_STATE_DIR)
│   ├── suggestions.js        # Enterprise follow-up chips & quota-cooldown question tool calls
│   ├── tabpool.js            # Per-tab leases & per-conversation locks for parallel requests
│   ├── threads.js            # Conversation-to-webchat thread store (persisted to threads.json in the state folder)
│   ├── toolcalls.js          # Tool-call parser, validator & partial self-repair (validCalls preserved)
│   ├── usage.js              # Token accounting, prompt-composition breakdown, quota windows, BRIDGE_USAGE_LOG
│   └── withhold.js           # Withholds risky credential lines, then rejected tool outputs, on policy-block retries
├── chrome-extension/         # MV3 extension (manifest.json, background.js, content.js, markdown.js, enterprise-main.js)
├── deploy/                   # Always-on Docker + noVNC headless container (Dockerfile, compose, scripts)
├── pwa/                      # Installable Control Panel server & static assets
├── scripts/                  # relay.js, usage-report.js (npm run usage), make-pwa-icons.js, ask_hydrogen.py
│   ├── usage-report.js       # Usage report by day/quota window/composition (--days, --platform, --by-source, --file, --json)
│   └── service/              # Background service: launch.js, macos/ (launchd), windows/ (Scheduled Task)
├── test/                     # 329 unit & integration tests (node:test)
├── phone-bridge/             # Optional Android Termux / ADB offload scripts
├── skills/hydrogen/          # Google Antigravity /hydrogen skill
└── examples/                 # Antigravity SDK integration example
```

Run the full test suite:
```bash
npm test
```

---

## Credits & Attribution

- **Original Project & Creator:** **Bhoid** ([@CoderBhoid](https://github.com/CoderBhoid) · [bhoid.sednium.com](https://bhoid.sednium.com)) — creator of the original [**CoderBhoid/gemini-bridge**](https://github.com/CoderBhoid/gemini-bridge), which established the WebSocket webchat bridge, Chrome extension architecture, Human Safety Mode, file attachment simulation, Antigravity integration, and Android Oorty/Laya offload.
- **Fork Maintainer & Extensions:** **AstraTheZero** ([@astrathezero](https://github.com/astrathezero)) — [astrathezero/gemini-enterprise-bridge](https://github.com/astrathezero/gemini-enterprise-bridge) (Gemini Enterprise support, Anthropic Messages API, multi-tab routing, agent tool-call round trips, secret redaction, PWA Control Panel, Paseo relay, and test suite).

---

## Code of Conduct

This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md) v2.1.

---

## Disclaimer & Terms of Service

- **Educational & Research Use:** Gemini Bridge is an independent developer tool for exploring browser DOM adapters and local agent workflows, provided for educational and personal testing purposes.
- **Third-Party Terms of Service:** Automating webchat interfaces may conflict with the Terms of Service of Google (Gemini / Vertex AI Search), OpenAI (ChatGPT), or Anthropic (Claude). Use carries inherent risks including rate limits, CAPTCHAs, or account restrictions.
- **No Affiliation:** Not affiliated with, endorsed by, or supported by Google, OpenAI, or Anthropic.
- **Limitation of Liability:** Provided "as is" without warranty of any kind. You use this software entirely at your own risk.

---

## License

Licensed under the **MIT License** — see [LICENSE](LICENSE).

Original work Copyright (c) 2026 **Bhoid (CoderBhoid)**. Fork modifications Copyright (c) 2026 **AstraTheZero**.
