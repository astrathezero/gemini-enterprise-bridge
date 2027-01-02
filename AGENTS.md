# Gemini Bridge: start here

The one file to read first, for people and AI agents. It says what is where and which rules hold. Details live in the files it points to. Changed where something lives? Change this map in the same commit.

## What it is

A local Node server (`cli.js`, port 8765) that makes signed-in webchat tabs (Gemini Enterprise, Gemini, ChatGPT, Claude, AI Pass) usable as an OpenAI and Anthropic API. A Chrome extension types the prompt into the tab and reads the answer. On top of that: a media gateway (images, video), a control panel, and `relay`, where one model plans and another writes the code.

## Two repos, two services

| Repo | What it is | Service |
|---|---|---|
| This repo (local folder `astra_gemini-web-bridge`, renamed from `CoderBhoid-gemini-bridge`; origin `astrathezero/gemini-enterprise-bridge`) | Node bridge on `127.0.0.1:8765`. Serves the OpenAI and Anthropic chat APIs from signed-in webchat tabs via the Chrome extension, and hosts the media gateway routes, control panel, `relay` and free-state tooling. For image and video generation it calls the Media Worker over HTTP at `127.0.0.1:3199`; it runs no Python or browser automation itself. | LaunchAgent `com.gemini-bridge` |
| Sibling repo `google_flow_video` (origin `astrathezero/google_flow_video`) | Python Media Worker on `127.0.0.1:3199`. It alone drives Google Flow and Gemini Web in real Chrome, and owns profiles, pacing, `flow_lock` and unusual activity holds. Managed only from that folder with `npm run service:status`, `npm run service:restart`, `npm run service:logs` and `npm test`. | LaunchAgent `com.gemini-bridge.media-worker` |

- A change belongs to exactly one repo. Never commit across repos.
- Restart only the service whose code changed.
- Independence contract: each repo starts, stops and restarts on its own commands. Neither repo spawns, reads files of, or requires the other at startup; the only coupling is optional loopback HTTP calls when a feature needs the peer (`BRIDGE_MEDIA_WORKER_URL`, default `http://127.0.0.1:3199`). With the worker stopped, chat on 8765 is unaffected and media endpoints return `worker_unavailable`; with the bridge stopped, the worker still serves its own port.
- The folder rename changes only the local folder path, not the GitHub repo name, not the npm package name `gemini-bridge`, not the service label `com.gemini-bridge`, and not any port.

## Where to read more

| Question | File |
|---|---|
| Setup, API, environment variables, troubleshooting | [README.md](README.md) |
| What changed, why, and what is still open | [CHANGELOG.md](CHANGELOG.md) (Thai) |
| Images and video | [docs/MEDIA_GATEWAY_SETUP.md](docs/MEDIA_GATEWAY_SETUP.md) (Thai) |
| Docker | [deploy/README.md](deploy/README.md) |
| Every service setting | [scripts/service/service.env.example](scripts/service/service.env.example) |

## How a chat request flows

1. `cli.js` `start` → `handleRequest` checks who is calling (`lib/access.js`), then `handleChatCompletions` or `handleAnthropicMessages` (translated by `lib/anthropic.js`).
2. `completeChat` → `completeChatOnce`. Everything the steps share is in its `turn` object.
3. `leaseForTurn` picks the conversation (`lib/threads.js`), locks it, and leases a tab (`lib/tabpool.js`, `lib/accounts.js`).
4. `lib/prompt.js` builds the text; `lib/redact.js` and `lib/pii.js` hide secrets and personal data.
5. `sendTurn` → `sendOrWait` → `sendMain` → `sendPolicyAware` → `sendOnce` → `dispatchPrompt`: busy tab, prompt too large, policy block, send.
6. The extension's `content.js` `handlePrompt` types it and sends the answer back; `settlePending` matches it to the request.
7. `readToolCalls` (`lib/toolcalls.js`) reads tool calls and asks for a fix when one is unusable. Hidden values are put back before the caller gets the answer.

## To change this, edit that

| Change | Code | Test (`test/`) |
|---|---|---|
| Who may connect, local or every IP address | `lib/access.js` | `access` |
| HTTP routes, body limits | `cli.js` `handleRequest`, `lib/http-body.js` | `access`, `anthropic` |
| Model names, which platform gets a request | `lib/routing.js`, `cli.js` `selectTabFor` | `routing` |
| Several accounts, which tab may answer | `lib/accounts.js`, `cli.js` `leaseRules` | `accounts` |
| Parallel requests, waiting for a tab | `lib/tabpool.js`, `lib/busywait.js` | `parallel`, `busywait` |
| Continuing a conversation, saving it over a restart | `lib/threads.js` | `prompt-threads`, `threads-persist` |
| Prompt wording, attachments in messages | `lib/prompt.js` | `prompt`, `script-style`, `prompt-breakdown` |
| Reading and fixing tool calls | `lib/toolcalls.js`, `cli.js` `readToolCalls` | `toolcalls`, `roundtrip` |
| Hiding passwords and keys | `lib/redact.js` | `redact`, `restore` |
| Hiding personal data, putting it back | `lib/pii.js` | `pii`, `restore` |
| A tab closed or reloaded while answering | `cli.js` `orphanPendings`, `claimPending` | `orphan` |
| Policy blocks and their retries | `cli.js` `sendPolicyAware`, `lib/withhold.js`, `lib/blocked.js` | `policy-block`, `withhold`, `blocked` |
| Prompt too large | `cli.js` `sendMain`, `lib/compact.js` | `compact` |
| Daily quota per account | `lib/quota.js`, `cli.js` `quotaStop` | `quota`, `accounts` |
| Token counts, `npm run usage` | `lib/usage.js`, `scripts/usage-report.js` | `usage`, `usage-report` |
| Follow-up suggestion chips | `lib/suggestions.js` | `suggestions` |
| Anthropic API | `lib/anthropic.js`, `cli.js` `handleAnthropicMessages` | `anthropic` |
| File uploads | `cli.js` `resolveFileItem`, `lib/media-http.js` `parseMultipartForm` | `access`, `media-http` |
| Images and video: routes, choice of account, quota | `lib/media-http.js`, `lib/media-router.js`, `lib/media-quota.js` | `media-http`, `media-gateway` |
| Control panel | `pwa/server.js`, `pwa/public/` | `access` |
| Typing, attaching, reading answers in the page | `chrome-extension/content.js` (one adapter per webchat in `Adapters`) | `enterprise` |
| Answers as Markdown | `chrome-extension/markdown.js`, `chrome-extension/enterprise-main.js` | `markdown`, `enterprise` |
| Tab recovery, badge, extension reloading itself | `chrome-extension/background.js`, `cli.js` `reloadChangedExtension` | `enterprise`, `accounts` |
| Account chooser page | `chrome-extension/auth-select-session.js` | `enterprise` |
| Relay: running planner and coder, folder lock, review | `scripts/relay.js` | `relay` |
| Relay: choice of model, quota zones, reading a verdict | `lib/relay.js` | `relay` |
| Free model limits, `npm run free-state`, Hydrogen's daily use | `lib/free-state.js`, `scripts/free-state.js` | `relay` |
| Docker: browsers and accounts on a server | `deploy/start-browser.sh`, `deploy/supervisord.conf` | none, build it |
| Another model after a policy block in opencode | `scripts/opencode-block-fallback/` | `opencode-block-fallback` |
| Background service (macOS, Windows) | `scripts/service/` | `service-launch` |
| Where files are saved | `lib/statedir.js` | `statedir` |

Also here: `tools.js` (tools of the interactive CLI), `launch-headless.sh` (starts a browser with its own profile), `scripts/make-pwa-icons.js` (`npm run icons`), `deploy/` (Docker), `skills/hydrogen/` and `examples/` (Antigravity).

## Commands

```bash
npm test                                   # everything, a few minutes
node --test test/redact.test.js            # one file
PORT=28899 BRIDGE_STATE_DIR="$(mktemp -d)" BRIDGE_USAGE_LOG=off node cli.js --no-repl   # a second bridge to try changes on
npm run service:restart                    # the live bridge takes the new code, and browsers reload the extension
# Media Worker (127.0.0.1:3199) is not here: run its commands in ../google_flow_video
```

## Rules

- **The live bridge on port 8765 runs from this folder.** Try changes on another free port. Restart it only when the user agrees: running work is lost.
- **The Python Media Worker (`127.0.0.1:3199`) is not in this repo.** It lives at `../google_flow_video`; see "Two repos, two services" above.
- **Whatever is hidden must come back exactly.** After a change to masking, write a file through it and compare every byte.
- **A policy block never ends the work.** It retries, then goes on with another model.
- **Never reload the extension in a browser without Developer mode.** Chrome switches it off instead.
- **No password protects the bridge.** Keep `127.0.0.1` the default, and check who is calling before reading a local file.
- New logic gets a test in the file named above. A fix goes into the shared function, not into one caller.
- Push to `origin` only. No pull requests or pushes to `upstream`.
- No account names, keys or customer data in code, tests, docs or commits.
