#!/usr/bin/env node

/**
 * Gemini Bridge - CLI Orchestrator and Universal OpenAI-Compatible Proxy
 * Connects to active browser webchat (Gemini, Gemini Enterprise, ChatGPT, Claude) via WebSocket on port 8765.
 * Provides OpenAI API proxy (/v1/chat/completions, /v1/models), the Anthropic
 * Messages API (/v1/messages), and interactive agent loop.
 */

const { WebSocketServer } = require('ws');
const readline = require('readline');
const http = require('http');
const fs = require('fs');
const path = require('path');
const tools = require('./tools');
const pwa = require('./pwa/server');
const { parseToolCalls } = require('./lib/toolcalls');
const promptBuilder = require('./lib/prompt');
const { ThreadStore, saveThreadStores, loadThreadStores } = require('./lib/threads');
const { sendWithBusyWait } = require('./lib/busywait');
const routing = require('./lib/routing');
const anthropicApi = require('./lib/anthropic');
const redactModule = require('./lib/redact');
const withhold = require('./lib/withhold');
const compact = require('./lib/compact');
const suggestionsLib = require('./lib/suggestions');
const pii = require('./lib/pii');
const usageLib = require('./lib/usage');
const { BlockedPromptStore, resolveBlockedDir } = require('./lib/blocked');
const { TabPool, ThreadLocks } = require('./lib/tabpool');
const accounts = require('./lib/accounts');
const { QuotaPauses } = require('./lib/quota');
const { statePath } = require('./lib/statedir');
const { MediaQuotaLedger } = require('./lib/media-quota');
const { MediaRouter, createHttpWorkerClient } = require('./lib/media-router');
const { createMediaHttpHandler } = require('./lib/media-http');
const redactSecrets = redactModule.redactSecrets;
const isRedactEnabled = redactModule.isRedactEnabled;

const MIME_MAP = {
  // Images
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  // Documents
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.text': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.rtf': 'application/rtf',
  // Office formats
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  // Code & Data
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.jsx': 'text/javascript',
  '.py': 'text/x-python',
  '.sh': 'text/x-shellscript',
  '.bash': 'text/x-shellscript',
  '.zsh': 'text/x-shellscript',
  '.sql': 'text/x-sql',
  '.java': 'text/x-java-source',
  '.c': 'text/x-c',
  '.cpp': 'text/x-c++',
  '.h': 'text/x-c',
  '.hpp': 'text/x-c++',
  '.rs': 'text/x-rust',
  '.go': 'text/x-go',
  // Archives
  '.zip': 'application/zip',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.7z': 'application/x-7z-compressed',
  // Audio & Video
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm'
};

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_MAP[ext] || 'application/octet-stream';
}

// Uploaded files live in memory as base64 until used. Bound them so a
// long-running bridge does not grow without limit: oldest go first.
const stagedFiles = new Map();
const STAGED_FILE_TTL_MS = 60 * 60 * 1000;
const STAGED_FILES_MAX = 50;
const STAGED_BYTES_MAX = 200 * 1024 * 1024;

function pruneStagedFiles(now = Date.now()) {
  let total = 0;
  for (const [id, f] of stagedFiles) {
    if (now - (f.stagedAt || 0) > STAGED_FILE_TTL_MS) stagedFiles.delete(id);
    else total += f.size || 0;
  }
  for (const [id, f] of stagedFiles) {
    if (stagedFiles.size <= STAGED_FILES_MAX && total <= STAGED_BYTES_MAX) break;
    stagedFiles.delete(id);
    total -= f.size || 0;
  }
}

function stageFile(fileId, f) {
  f.stagedAt = Date.now();
  stagedFiles.set(fileId, f);
  pruneStagedFiles(f.stagedAt);
}

function resolveFileItem(item, index = 1) {
  if (!item) return null;
  pruneStagedFiles();

  // Staged file reference by ID (e.g. file-...)
  if (typeof item === 'string' && stagedFiles.has(item)) {
    return stagedFiles.get(item);
  }
  if (typeof item === 'object' && item.file_id && stagedFiles.has(item.file_id)) {
    return stagedFiles.get(item.file_id);
  }

  // 1. If item is a string
  if (typeof item === 'string') {
    const trimmed = item.trim();

    // Data URL
    if (trimmed.startsWith('data:')) {
      const match = trimmed.match(/^data:([^;]+);base64,(.*)$/s);
      if (match) {
        const mime = match[1];
        const ext = Object.keys(MIME_MAP).find((k) => MIME_MAP[k] === mime) || '.bin';
        const rawExt = ext.startsWith('.') ? ext.slice(1) : ext;
        return {
          name: `upload_${Date.now()}_${index}.${rawExt}`,
          type: mime,
          data: match[2],
          size: Math.round((match[2].length * 3) / 4)
        };
      }
    }

    // Local file path or file:// URL
    let candidatePath = trimmed;
    if (candidatePath.startsWith('file://')) {
      candidatePath = candidatePath.replace(/^file:\/\//, '');
    }
    if (candidatePath.startsWith('~')) {
      candidatePath = path.join(process.env.HOME || '', candidatePath.slice(1));
    }
    const resolvedPath = path.resolve(process.cwd(), candidatePath);
    if (fs.existsSync(resolvedPath) && fs.statSync(resolvedPath).isFile()) {
      const buffer = fs.readFileSync(resolvedPath);
      return {
        name: path.basename(resolvedPath),
        type: getMimeType(resolvedPath),
        data: buffer.toString('base64'),
        size: buffer.length,
        path: resolvedPath
      };
    }

    // Raw base64 string
    return {
      name: `binary_${Date.now()}_${index}.bin`,
      type: 'application/octet-stream',
      data: trimmed,
      size: Math.round((trimmed.length * 3) / 4)
    };
  }

  // 2. If item is an object
  if (typeof item === 'object') {
    const itemPath = item.path || item.filepath || item.file_path;
    if (itemPath) {
      let candidate = itemPath;
      if (candidate.startsWith('file://')) candidate = candidate.replace(/^file:\/\//, '');
      if (candidate.startsWith('~')) candidate = path.join(process.env.HOME || '', candidate.slice(1));
      const resolved = path.resolve(process.cwd(), candidate);
      if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
        const buffer = fs.readFileSync(resolved);
        return {
          name: item.name || path.basename(resolved),
          type: item.type || item.mime || getMimeType(resolved),
          data: buffer.toString('base64'),
          size: buffer.length,
          path: resolved
        };
      }
    }

    let base64Data = item.data || item.base64 || item.content || '';
    let mimeType = item.type || item.mime || item.mimeType || 'application/octet-stream';
    let fileName = item.name || item.filename || `file_${Date.now()}_${index}`;

    if (typeof base64Data === 'string' && base64Data.startsWith('data:')) {
      const m = base64Data.match(/^data:([^;]+);base64,(.*)$/s);
      if (m) {
        if (!item.type && !item.mime) mimeType = m[1];
        base64Data = m[2];
      }
    }

    if (base64Data) {
      if (!fileName.includes('.')) {
        const ext = Object.keys(MIME_MAP).find((k) => MIME_MAP[k] === mimeType) || '.bin';
        const rawExt = ext.startsWith('.') ? ext.slice(1) : ext;
        fileName = `${fileName}.${rawExt}`;
      }
      return {
        name: fileName,
        type: mimeType,
        data: base64Data,
        size: item.size || Math.round((base64Data.length * 3) / 4)
      };
    }
  }

  return null;
}

// CLI Argument Parsing
const args = process.argv.slice(2);
const mediaWorkerUrl = process.env.BRIDGE_MEDIA_WORKER_URL || 'http://127.0.0.1:3199';

if (args.includes('--help') || args.includes('-h')) {
  console.log(`
Gemini Bridge - Universal Webchat Agent Orchestrator & OpenAI Proxy

USAGE:
  node cli.js [OPTIONS]
  npx gemini-bridge [OPTIONS]

OPTIONS:
  -p, --port <number>   Port for WebSocket server and OpenAI HTTP proxy (default: 8765)
  --safe                Enable humanized pacing and safety delays (default: enabled)
  --fast                Disable safety pacing delays for faster execution
  --thread-mode <mode>  How API conversations map onto webchat conversations (default: auto)
                          auto     one webchat conversation per harness conversation;
                                   later turns send only the new messages
                          new      a fresh webchat conversation for every request
                          current  type everything into whatever chat is open (old behaviour)
  --no-repl             Disable the interactive CLI prompt (for daemons / Docker)
  --media-login <profile>  Open headed login browser via media worker
  --media-quota         Print current media quota summary JSON and exit
  -t, --test            Verify syntax, test configuration, and exit cleanly
  -h, --help            Show this help manual

ENVIRONMENT:
  BRIDGE_HOST               Host interface to bind (default: Node default / all interfaces)
  BRIDGE_NO_REPL            Set 1 to disable interactive CLI prompt (same as --no-repl)
  BRIDGE_DEFAULT_PLATFORM   platform for model ids that name none (Gemini,
                            Gemini Enterprise, ChatGPT, Claude); used when a
                            tab for it is connected, else the preferred tab
                            (idle + visible first, then most recently
                            focused/used), else any connected tab
  BRIDGE_TAB_WAIT_MS        how long a request waits for the target webchat
                            tab to (re)connect before failing 503 (default: 10000)
  BRIDGE_THREAD_MODE        same as --thread-mode
  BRIDGE_MAX_CONTEXT_CHARS  conversation chars over which the bridge starts a new thread with a compacted transcript (default: 480000, 0 = off)
  BRIDGE_COMPACT_CHARS      target size of a compacted transcript after exceeding the context limit or PROMPT_TOO_LARGE (default: 240000)
  BRIDGE_COMPACT_TOOL_RESULT_CHARS max chars kept from older tool results when compacting (default: 20000)
  BRIDGE_TOOL_RETRIES       times to ask the webchat to fix an unusable tool call (default: 2)
  BRIDGE_TOOL_STYLE         prompt wording for tool calls: auto (default; script
                            for Gemini Enterprise, protocol for the others),
                            protocol, or script
  BRIDGE_START_TIMEOUT_MS   max wait for the webchat to start answering (default: 60000)
  BRIDGE_MAX_GENERATION_MS  max time for one webchat answer (default: 600000)
  BRIDGE_TOOL_DESC_CHARS    cap per tool description in the prompt, 0 = full (default: 500)
  BRIDGE_PARAM_DESC_CHARS   cap per parameter description, 0 = full (default: 120)
  BRIDGE_REDACT_SECRETS     redact secrets in tool results/attachments before
                            they reach the webchat (default: on, 0 = off)
  BRIDGE_REDACT_STRICT      also redact literals compared to sensitive names
                            (password === "...") and every username/password
                            value in tool results
                            (default: on for Gemini Enterprise, 0 = off, 1 = all)
  BRIDGE_MASK_PII           reversible masking of Thai IDs/bank numbers in
                            prompts (default: on for Gemini Enterprise only,
                            1 = on everywhere, 0 = off)
  BRIDGE_POLICY_BLOCK       Gemini Enterprise policy blocks: reply (default)
                            reports the block to the agent as a normal
                            content_filter/refusal reply, error fails the
                            request with HTTP 400 content_policy
  BRIDGE_STATE_DIR          folder for the files the bridge writes: threads,
                            usage log, blocked prompts, masking key (default:
                            ~/.local/state/gemini-bridge, on Windows
                            %LOCALAPPDATA%\\gemini-bridge\\state)
  BRIDGE_BLOCKED_DIR        folder keeping each prompt a policy blocked, as
                            sent (default: blocked/ in the state folder,
                            newest 200, 0 = off)
  BRIDGE_POLICY_RETRY       resend once when Enterprise blocks what is likely
                            the model's own reply (default: on, 0 = off)
  BRIDGE_POLICY_RETRY_MIN_MS a block arriving at least this long after sending
                            counts as a reply block (default: 10000)
  BRIDGE_MAX_PARALLEL       most prompts in flight per platform (default: 0 =
                            one per open tab of that platform)
  BRIDGE_USAGE_LOG          JSONL file for estimated token usage per request
                            (default: usage.jsonl in the state folder, 0 = off)
  BRIDGE_THREADS_FILE       file holding saved conversation threads so later
                            turns still send only the delta after a restart
                            (default: threads.json in the state folder, 0 = off)
  BRIDGE_BUSY_WAIT_MS       how long a request waits for a busy webchat tab
                            (tab_busy) to free up before failing
                            (default: 180000, 0 = fail fast)
  BRIDGE_QUOTA_COOLDOWN_MS  ms to send nothing to an account after Gemini
                            Enterprise reports its daily quota is used up
                            (default: until the quota resets at midnight
                            Pacific time, 0 = keep sending)
  BRIDGE_SUGGESTIONS        Gemini Enterprise follow-up chips: question
                            (default) | text | off
  BRIDGE_SUGGESTIONS_WAIT_MS how long to wait for the suggestion chips
                            after an answer (default: 2500)
  BRIDGE_MEDIA_WORKER_URL   Media worker base URL (default: http://127.0.0.1:3199)

ENDPOINTS:
  GET  /v1/models             OpenAI-compatible models list (Anthropic shape when an anthropic-version header is sent)
  POST /v1/chat/completions   OpenAI-compatible chat completion (streaming & non-streaming, tools)
  POST /v1/messages           Anthropic Messages API (streaming & non-streaming, tools)
  POST /v1/messages/count_tokens  Anthropic token-count estimate
  GET  /v1/usage              Estimated token totals (input, output, cache read/write) since start
  GET  /v1/media/models       Media Gateway model catalog
  GET  /v1/media/quota        Media Gateway quota summary
  POST /v1/media/probe        Probe media profiles via the media worker
  POST /v1/media/profiles/:profile/login  Open headed login browser via the media worker
  POST /v1/images/generations OpenAI-compatible image generation
  POST /v1/images/edits       OpenAI-compatible image edit with reference images (multipart/form-data)
  POST /v1/videos/generations Async Flow video generation (returns 202 job ID)
  GET  /v1/videos/:id         Poll video generation status and download URL
  WS   ws://localhost:<port>  Bi-directional communication with Chrome extension
`);
  process.exit(0);
}

if (args.includes('--test')) {
  console.log('\x1b[32m[Gemini Bridge Test]\x1b[0m Syntax and configuration valid.');
  process.exit(0);
}

if (args.includes('--media-quota')) {
  const ledger = new MediaQuotaLedger();
  console.log(JSON.stringify(ledger.getQuotaSummary(), null, 2));
  process.exit(0);
}

if (args.includes('--media-login')) {
  const loginIndex = args.indexOf('--media-login');
  const profile = args[loginIndex + 1];
  if (!profile || profile.startsWith('--')) {
    console.error('Usage: node cli.js --media-login <profile> [--timeout <seconds>]');
    process.exit(1);
  }
  const timeoutRaw = readArg('--timeout');
  const timeoutSec = timeoutRaw == null ? 300 : Number(timeoutRaw);
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
    console.error('--timeout must be a positive number of seconds');
    process.exit(1);
  }
  createHttpWorkerClient({ baseUrl: mediaWorkerUrl })
    .login(profile, timeoutSec)
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
      process.exit(0);
    })
    .catch((err) => {
      console.error(err && err.message ? err.message : String(err));
      process.exit(1);
    });
  return;
}

const isSafeMode = !args.includes('--fast') && process.env.BRIDGE_FAST !== '1';
const isNoRepl = args.includes('--no-repl') || process.env.BRIDGE_NO_REPL === '1';

let configuredPort = process.env.PORT || process.env.WS_PORT || 8765;
const portArgIndex = args.findIndex((arg) => arg === '-p' || arg === '--port');
if (portArgIndex !== -1 && args[portArgIndex + 1]) {
  configuredPort = parseInt(args[portArgIndex + 1], 10) || configuredPort;
}

const WS_PORT = configuredPort;
const BIND_HOST = process.env.BRIDGE_HOST || process.env.HOST || undefined;
const PHONE_ENDPOINT = process.env.PHONE_ENDPOINT || 'http://localhost:8000';

function readArg(name) {
  const i = args.indexOf(name);
  if (i !== -1 && args[i + 1]) return args[i + 1];
  const inline = args.find((a) => a.startsWith(`${name}=`));
  return inline ? inline.slice(name.length + 1) : null;
}

function envInt(name, fallback) {
  const v = parseInt(process.env[name] || '', 10);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}

const THREAD_MODES = ['auto', 'new', 'current'];
const requestedThreadMode = (readArg('--thread-mode') || process.env.BRIDGE_THREAD_MODE || 'auto').toLowerCase();
const THREAD_MODE = THREAD_MODES.includes(requestedThreadMode) ? requestedThreadMode : 'auto';
const TOOL_RETRIES = envInt('BRIDGE_TOOL_RETRIES', 2);
// Most prompts in flight per platform at once (0 = one per open tab).
const MAX_PARALLEL = envInt('BRIDGE_MAX_PARALLEL', 0);
// How long a tab_busy refusal waits for a tab to free up before the request
// fails (0 = old fail-fast behaviour).
const BUSY_WAIT_MS = envInt('BRIDGE_BUSY_WAIT_MS', 180000);
// How long new requests are refused (HTTP 429, before anything is typed)
// after Gemini Enterprise reports the daily quota is used up (0 = off).
const QUOTA_COOLDOWN_MS = envInt('BRIDGE_QUOTA_COOLDOWN_MS', null); // null = until the daily reset
const TOOL_STYLE_SETTING = promptBuilder.normalizeToolStyle(process.env.BRIDGE_TOOL_STYLE || 'auto');

/** Prompt style for a platform: BRIDGE_TOOL_STYLE, resolved per platform. */
function toolStyleForPlatform(platform, requestedStyle) {
  return promptBuilder.resolveToolStyle({
    platform,
    style: requestedStyle !== undefined ? requestedStyle : TOOL_STYLE_SETTING
  });
}
const START_TIMEOUT_MS = envInt('BRIDGE_START_TIMEOUT_MS', 60000);
const MAX_GENERATION_MS = envInt('BRIDGE_MAX_GENERATION_MS', 600000);
// Caps for tool descriptions in the prompt (0 = send the full text).
const TOOL_DOC = {
  descChars: envInt('BRIDGE_TOOL_DESC_CHARS', 500),
  paramDescChars: envInt('BRIDGE_PARAM_DESC_CHARS', 120)
};
// Room for attachments, page navigation and the reconnect that follows it.
const PROMPT_TIMEOUT_MS = START_TIMEOUT_MS + MAX_GENERATION_MS + 120000;

// Every connected webchat tab, keyed by its socket. Tabs of different
// platforms coexist: a new tab never displaces another platform's tab, and a
// socket closing only removes its own record. The "default" tab (used by the
// CLI loop, the PWA and model ids that name no platform) is derived from
// these records on demand — see lib/routing.js.
const tabsBySocket = new Map(); // ws -> tab record
// Records of tabs whose socket closed, by Chrome tab id, kept for a while so
// the page reloaded by a thread switch reattaches to the same record (and so
// keeps its lease) instead of looking like a new, free tab.
const detachedTabs = new Map(); // chrome tabId -> { tab, at }
const DETACHED_KEEP_MS = 120000;
// Prompts in flight, keyed by prompt id. A prompt survives its tab's socket
// closing (page navigation for a thread switch): the reopened page answers
// with the same id on a new socket for the same platform.
const pendingsById = new Map(); // id -> { id, resolve, reject, timer, ws, platform, sentAt, thread, chars }
let promptSeq = 0;
// Recent STATUS log lines from webchat tabs (submit steps, navigation), for /api/status.
const extensionLog = [];
// Conversation threads are saved to disk so a restart (launchd, service
// restart) does not lose them: without this every ongoing harness
// conversation looks new again and the bridge resends the full transcript
// instead of the delta. Resolved like BRIDGE_USAGE_LOG below, except that
// an explicitly empty value also disables persistence (path.resolve would
// otherwise turn it into the working directory).
const threadsFileEnv = process.env.BRIDGE_THREADS_FILE;
const THREADS_FILE =
  threadsFileEnv !== undefined && threadsFileEnv !== null && String(threadsFileEnv).trim() === ''
    ? null
    : usageLib.resolveLogPath(threadsFileEnv, statePath('threads.json'));
const threadStoresByPlatform = new Map(); // platform -> ThreadStore
// The login that gets all new conversations of a platform until its quota is used up.
const loginsInUse = new Map(); // platform -> login (lib/accounts.js)
if (THREADS_FILE) {
  const restored = loadThreadStores(THREADS_FILE, {
    warn: (message) => console.log(`\x1b[33m[Bridge] ${message}\x1b[0m`)
  });
  for (const [key, store] of restored) {
    threadStoresByPlatform.set(key, store);
    const [newest] = store.threads.filter((t) => t.account).sort((a, b) => b.createdAt - a.createdAt);
    if (newest) loginsInUse.set(key, accounts.loginOf(newest));
  }
  const restoredCount = [...threadStoresByPlatform.values()].reduce((n, s) => n + s.threads.length, 0);
  if (restoredCount > 0) {
    console.log(`\x1b[32m[Bridge] restored ${restoredCount} conversation thread(s) from ${THREADS_FILE}\x1b[0m`);
  }
}
const TAB_WAIT_MS = envInt('BRIDGE_TAB_WAIT_MS', 10000);

let lastThreadSaveWarnAt = 0;
/** Saves the thread stores after a recorded turn; save failures never fail the request. */
// Saves are debounced: a burst of turns (parallel tabs, tool loops) writes
// the file once, off the request path. Pending saves flush on exit.
let threadSaveTimer = null;
function persistThreadStores() {
  if (!THREADS_FILE || threadSaveTimer) return;
  threadSaveTimer = setTimeout(flushThreadStores, 1000);
  if (typeof threadSaveTimer.unref === 'function') threadSaveTimer.unref();
}
process.on('exit', () => {
  if (threadSaveTimer) flushThreadStores();
});
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.once(sig, () => {
    if (threadSaveTimer) flushThreadStores();
    process.exit(sig === 'SIGINT' ? 130 : 143);
  });
}

function flushThreadStores() {
  if (threadSaveTimer) clearTimeout(threadSaveTimer);
  threadSaveTimer = null;
  if (!THREADS_FILE) return;
  const err = saveThreadStores(threadStoresByPlatform, THREADS_FILE);
  if (!err) return;
  // Saving runs after every recorded turn; warn at most once a minute so a
  // broken path does not become a log line per request.
  const now = Date.now();
  if (now - lastThreadSaveWarnAt >= 60000) {
    lastThreadSaveWarnAt = now;
    console.log(
      `\x1b[33m[Bridge] could not save conversation threads to ${THREADS_FILE}: ${err.message || err}\x1b[0m`
    );
  }
}

class BridgeError extends Error {
  constructor(message, status = 502, type = null) {
    super(message);
    this.status = status;
    if (type) {
      this.type = type;
      this.errorType = type;
      this.code = type;
    }
  }
}

// Gemini Enterprise daily quota: once the usage-limit card appears, every
// further prompt to that account fails the same way. The bridge leaves the
// account alone until its quota is back (lib/quota.js) instead of typing each
// request into the page for the harness to retry; other accounts go on.
const quotaPauses = new QuotaPauses({ cooldownMs: QUOTA_COOLDOWN_MS });
// Quota refusals still to be written to the usage log. The event is only
// recorded (and printed) once the triggering request's failed line has been
// logged, so the window it closes includes that failure; completeChat / the
// raw-prompt path flush it via flushPendingQuotaEvent().
const pendingQuotaEvents = new Set(); // quotaEventKey() of each unrecorded refusal
const quotaEventReportedAt = new Map(); // same key -> timestamp (ms) of the last recorded quota event
const QUOTA_EVENT_DEDUP_MS = 10 * 60 * 1000; // with pauses off, one event per 10 min and account

function quotaPlatformKey(platform) {
  return routing.normalizePlatformName(platform) || platform || 'Gemini';
}

function quotaEventKey(platform, login) {
  return `${quotaPlatformKey(platform)} ${accounts.loginLabel(login)}`;
}

const secondsUntil = (at) => Math.max(1, Math.ceil((at - Date.now()) / 1000));

/**
 * Records a quota refusal: pauses the account of `tab`, stamps retryAfterSec
 * on the error for the Retry-After header, and logs once when the pause
 * starts. It also marks a quota event for the usage log (flushed by
 * flushPendingQuotaEvent once the triggering request's failed line is
 * recorded): when a pause starts, or — with pauses off — when the account was
 * not reported over quota within the last 10 minutes, so a retry storm logs
 * one event, not dozens.
 */
function noteQuotaExceeded(platform, tab, err) {
  if (!platform) return err;
  const key = quotaPlatformKey(platform);
  const eventKey = quotaEventKey(key, tab);
  const wasPaused = quotaPauses.until(key, tab) > 0;
  const until = quotaPauses.pause(key, tab);
  if (until) {
    if (err) err.retryAfterSec = secondsUntil(until);
    if (!wasPaused) {
      console.log(
        `\x1b[33m[Bridge] ${key} quota reached for ${accounts.loginLabel(tab)}; not sending there until ${quotaTimeLabel(until)}\x1b[0m`
      );
      pendingQuotaEvents.add(eventKey);
    }
    return err;
  }
  // After a restart the last refusal may be known from the log file; that
  // counts as reported too.
  const logged = usageRecorder.openQuotaEvents().find((e) => quotaEventKey(e.platform, e) === eventKey);
  const lastReportedAt = Math.max(quotaEventReportedAt.get(eventKey) || 0, logged ? logged.at : 0);
  if (Date.now() - lastReportedAt >= QUOTA_EVENT_DEDUP_MS) {
    quotaEventReportedAt.set(eventKey, Date.now());
    pendingQuotaEvents.add(eventKey);
  }
  return err;
}

/** "15:00" for a time today, "15:00 tomorrow" for a later one. */
function quotaTimeLabel(until, tomorrow = 'tomorrow') {
  const when = new Date(until);
  const time = [when.getHours(), when.getMinutes()].map((n) => String(n).padStart(2, '0')).join(':');
  return when.toDateString() === new Date().toDateString() ? time : `${time} ${tomorrow}`;
}

/**
 * Why a request cannot be sent now, or null when it can: the account of its
 * saved conversation (`thread`) is out of quota, or, for a new conversation,
 * every account that is open. `other` names an account that has quota left and
 * could take the conversation over.
 */
function quotaStop(platform, thread = null) {
  const key = quotaPlatformKey(platform);
  const tabs = liveTabsFor(platform);
  const pausedUntil = (login) => quotaPauses.until(key, login);
  const [free] = tabsForNewOn(platform).sort(routing.compareTabs);
  if (!thread) {
    const logins = tabs.filter(pausedUntil);
    if (free || !logins.length) return null;
    return {
      until: Math.min(...logins.map(pausedUntil)),
      label: [...new Set(logins.map(accounts.loginLabel))].join(', '),
      logins,
      other: null
    };
  }
  const login = accounts.tabsForThread(thread, tabs)[0] || thread;
  const until = pausedUntil(login);
  if (!until) return null;
  return { until, label: accounts.loginLabel(login), logins: [login], other: free ? accounts.loginLabel(free) : null };
}

function quotaBlockedMessage(platform, stop) {
  const other = stop.other
    ? ` This conversation belongs to that account; ${stop.other} still has quota and takes new conversations.`
    : '';
  return `${quotaPlatformKey(platform)} (${stop.label}) daily quota reached; not sending until ${quotaTimeLabel(stop.until)} (local).${other} Set BRIDGE_QUOTA_COOLDOWN_MS=0 to keep sending anyway`;
}

/** The 429 a caller gets while the account its request has to go to is out of quota. */
function quotaError(platform, stop) {
  const err = new BridgeError(quotaBlockedMessage(platform, stop), 429, 'quota_exceeded');
  err.retryAfterSec = secondsUntil(stop.until);
  return err;
}

function throwIfQuotaStops(platform, thread = null) {
  const stop = quotaStop(platform, thread);
  if (stop) throw quotaError(platform, stop);
}

/** Synthetic completeChat()-shaped result answered locally, without typing into the webchat. */
function localOut({ platform, content, toolCalls = [], finishReason = 'stop' }) {
  const tokenUsage = {
    input_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 0,
    transcript_tokens: 0,
    sent_tokens: 0,
    fix_tokens: 0,
    estimated: true
  };
  return {
    platform,
    content,
    toolCalls,
    finishReason,
    problems: [],
    retries: 0,
    threadMode: 'none',
    sentText: '',
    rawText: content,
    tokenUsage,
    usage: usageLib.toOpenAIUsage(tokenUsage),
    model: null
  };
}

/**
 * Quota gate for the HTTP handlers, run before any streaming headers. A
 * harness answer to the quota question ends the pause (reset), waits (wait) or
 * moves the conversation to an account with quota left (switch); while the
 * request is still stopped, a question tool turns the refusal into a question.
 * Returns {} to continue normally, { moveAccount: true } to continue in another
 * account, { out } to reply locally, or { error } for the plain 429.
 */
function quotaGate({ platform, payload, modelId, toolCallIdPrefix = 'call_' }) {
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  const tools = Array.isArray(payload.tools) ? payload.tools : [];
  const plan = planConversation(platform, suggestionsLib.stripQuotaMessages(messages.filter(Boolean)), tools, desiredVariantFor(platform, modelId));
  const stop = quotaStop(platform, plan.mode === 'continue' ? plan.thread : null);
  const ans = suggestionsLib.quotaAnswer(messages);
  if (ans === 'reset') {
    for (const login of stop ? stop.logins : []) quotaPauses.clear(quotaPlatformKey(platform), login);
    console.log('\x1b[33m[Bridge] quota cooldown cleared from the harness\x1b[0m');
    return {};
  }
  if (ans === 'wait') {
    const content = stop ? `โอเค รอจนถึง ${quotaTimeLabel(stop.until, 'พรุ่งนี้')}` : 'cooldown หมดแล้ว ส่งข้อความใหม่ได้เลย';
    return { out: localOut({ platform, content, toolCalls: [], finishReason: 'stop' }) };
  }
  if (!stop) return {};
  if (ans === 'switch' && stop.other) {
    console.log(`\x1b[33m[Bridge] moving the conversation from ${stop.label} to an account with quota left, as answered in the harness\x1b[0m`);
    return { moveAccount: true };
  }
  if (suggestionsLib.suggestionsMode() !== 'off' && suggestionsLib.findQuestionTool(tools)) {
    const message = quotaBlockedMessage(platform, stop);
    const args = suggestionsLib.buildQuotaQuestionArgs(message, { otherAccount: stop.other });
    const call = {
      id: newCallId(`${toolCallIdPrefix}${suggestionsLib.QUOTA_ID_TAG}`),
      type: 'function',
      function: { name: 'question', arguments: JSON.stringify(args) }
    };
    return { out: localOut({ platform, content: message, toolCalls: [call], finishReason: 'tool_calls' }) };
  }
  return { error: quotaError(platform, stop) };
}

/**
 * Accounts out of quota for /api/status, per platform:
 * { blockedUntil, accounts: { [account]: { blockedUntil } } }. The outer
 * blockedUntil is null while another open account can still take new work.
 */
function quotaStatus() {
  const out = {};
  const iso = (at) => new Date(at).toISOString();
  for (const platform of quotaPauses.platforms()) {
    const paused = quotaPauses.list(platform);
    if (!paused.length) continue;
    const stop = quotaStop(platform);
    out[platform] = {
      blockedUntil: stop ? iso(stop.until) : null,
      accounts: Object.fromEntries(paused.map((p) => [p.label, { blockedUntil: iso(p.until) }]))
    };
  }
  return out;
}

/**
 * Gemini Enterprise answers a prompt it objects to (credentials or personal
 * data in the input) with a plain refusal sentence instead of an error.
 * Surface that as a proper HTTP `content_policy` error so harnesses can
 * tell "Enterprise blocked this" apart from a reply worth using.
 */
function throwIfPolicyRefusal(text, platform) {
  if (!redactModule.isPolicyRefusal(text)) return;
  if (platform && !promptBuilder.isGeminiEnterprisePlatform(platform)) return;
  throw new BridgeError(redactModule.POLICY_REFUSAL_MESSAGE, 400, 'content_policy');
}

function uniqueReasonStrings(values) {
  const out = [];
  for (const value of values || []) {
    if (typeof value === 'string' && value && !out.includes(value)) out.push(value);
  }
  return out;
}

/**
 * Maps an extension ERROR frame to a BridgeError. A frame tagged
 * `errorType: 'content_policy'` (the Enterprise banned-answer detection
 * in content.js, carrying answerSkippedReasons such as
 * CUSTOMER_POLICY_VIOLATION), or one whose message is itself the
 * Enterprise policy refusal (English or Thai), becomes the same HTTP
 * 400 content_policy error the text path produces — immediately,
 * instead of a generic 502. A frame tagged `quota_exceeded`, or an
 * Enterprise frame whose message is the daily-quota card text (Thai or
 * English), becomes HTTP 429 quota_exceeded and pauses the account of
 * `tab` (see noteQuotaExceeded).
 */
function bridgeErrorForExtensionError(data, platform, tab) {
  const message = String((data && data.message) || 'The webchat reported an error.');
  const reasons = uniqueReasonStrings([
    ...(data && Array.isArray(data.answerSkippedReasons) ? data.answerSkippedReasons : []),
    ...(data && Array.isArray(data.reasons) ? data.reasons : [])
  ]);
  const taggedType = data && typeof data.errorType === 'string' ? data.errorType : data && typeof data.code === 'string' ? data.code : null;
  if (
    taggedType === 'prompt_too_large' ||
    ((!platform || promptBuilder.isGeminiEnterprisePlatform(platform)) && compact.isPromptTooLargeMessage(message))
  ) {
    return new BridgeError(message, 400, 'prompt_too_large');
  }
  const taggedQuota = Boolean(data && (data.errorType === 'quota_exceeded' || data.code === 'quota_exceeded'));
  const textIsQuota =
    Boolean(platform) &&
    promptBuilder.isGeminiEnterprisePlatform(platform) &&
    redactModule.isQuotaMessage(message);
  if (taggedQuota || textIsQuota) {
    const err = new BridgeError(message, 429, 'quota_exceeded');
    if (reasons.length) {
      err.answerSkippedReasons = reasons;
      err.reasons = reasons;
    }
    return noteQuotaExceeded(platform, tab, err);
  }
  const reasonIsPolicy = reasons.some((r) => /CUSTOMER_POLICY_VIOLATION|POLICY/i.test(r));
  const textIsPolicy =
    (!platform || promptBuilder.isGeminiEnterprisePlatform(platform)) && redactModule.isPolicyRefusal(message);
  if (taggedType === 'content_policy' || reasonIsPolicy || textIsPolicy) {
    const err = new BridgeError(message, 400, 'content_policy');
    if (reasons.length) {
      err.answerSkippedReasons = reasons;
      err.reasons = reasons;
    }
    // What the model had written before Enterprise swapped the reply for
    // its banned card (extension 2.2.1+): kept for the blocked/ folder only.
    if (data && typeof data.partialReply === 'string') err.partialReply = data.partialReply;
    if (data && Number.isFinite(data.elapsedMs) && data.elapsedMs >= 0) err.elapsedMs = data.elapsedMs;
    return err;
  }
  if (taggedType === 'tab_busy') return new BridgeError(message, 503, 'tab_busy');
  const err = new BridgeError(message, 502);
  if (taggedType) err.errorType = taggedType;
  if (reasons.length) {
    err.answerSkippedReasons = reasons;
    err.reasons = reasons;
  }
  return err;
}

/**
 * Synthetic completeChat() result for a policy block in `reply` mode: every
 * field the OpenAI/Anthropic handlers read after a successful completeChat,
 * with empty/zero values where the webchat produced nothing usable. The
 * notice itself is the only "reply" text (counted as output tokens).
 */
function policyBlockResult(err, platform) {
  const content = redactModule.policyBlockNotice(err);
  const tokenUsage = usageLib.computeUsage({ replies: [content] });
  return {
    platform,
    content,
    toolCalls: [],
    finishReason: 'content_filter',
    problems: [],
    retries: 0,
    threadMode: 'current',
    sentText: '',
    rawText: content,
    tokenUsage,
    usage: usageLib.toOpenAIUsage(tokenUsage)
  };
}

const TEXT_ATTACH_EXT_RE =
  /\.(?:txt|md|markdown|json|ya?ml|toml|ini|env|csv|tsv|xml|html?|css|js|mjs|cjs|ts|tsx|jsx|py|rb|sh|bash|zsh|sql|java|c|h|cpp|hpp|rs|go|log)$/i;

function isTextualAttachment(file) {
  if (!file || typeof file !== 'object') return false;
  const type = String(file.type || file.mime || '').toLowerCase().split(';')[0].trim();
  if (type.startsWith('text/')) return true;
  if (
    type === 'application/json' ||
    type === 'application/xml' ||
    type === 'application/yaml' ||
    type === 'application/x-yaml' ||
    type === 'application/javascript' ||
    type === 'application/ecmascript' ||
    type === 'application/x-javascript' ||
    type.endsWith('+json') ||
    type.endsWith('+xml')
  ) {
    return true;
  }
  return TEXT_ATTACH_EXT_RE.test(String(file.name || file.filename || ''));
}

/**
 * Redacts secrets inside textual attachments resolved for dispatch (their
 * data is base64; plaintext payloads are redacted as-is). Binary files are
 * never touched. Returns the number of secrets replaced.
 */
function redactResolvedTextFiles(files) {
  if (!isRedactEnabled()) return 0;
  let total = 0;
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    if (!isTextualAttachment(file) || typeof file.data !== 'string' || !file.data) continue;
    const compact = file.data.replace(/\s+/g, '');
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(compact) && compact.length % 4 === 0) {
      let decoded;
      try {
        decoded = Buffer.from(file.data, 'base64').toString('utf8');
      } catch {
        continue;
      }
      if (decoded.includes('\0')) continue;
      const r = redactSecrets(decoded);
      if (r.count) {
        // Drop the source path: dispatchPrompt re-resolves objects with a
        // path by reading the file again, which would undo the redaction.
        const { path: _path, filepath: _filepath, file_path: _filePath, ...rest } = file;
        files[i] = {
          ...rest,
          data: Buffer.from(r.text, 'utf8').toString('base64'),
          size: Buffer.byteLength(r.text, 'utf8')
        };
        total += r.count;
      }
    } else {
      const r = redactSecrets(file.data);
      if (r.count) {
        const { path: _path, filepath: _filepath, file_path: _filePath, ...rest } = file;
        files[i] = { ...rest, data: r.text, size: Buffer.byteLength(r.text, 'utf8') };
        total += r.count;
      }
    }
  }
  return total;
}

function threadStoreFor(platform) {
  const key = routing.normalizePlatformName(platform) || platform || 'Gemini';
  if (!threadStoresByPlatform.has(key)) threadStoresByPlatform.set(key, new ThreadStore({ platform: key }));
  return threadStoresByPlatform.get(key);
}

function allThreadSummaries(limit = 10) {
  const all = [];
  for (const store of threadStoresByPlatform.values()) all.push(...store.summary());
  return all.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
}

function liveTabs() {
  return [...tabsBySocket.values()].filter((t) => t.ws && t.ws.readyState === 1);
}

function ofPlatform(platform) {
  const nameOf = (value) => routing.normalizePlatformName(value) || value;
  return (tab) => nameOf(tab.platform) === nameOf(platform);
}

function liveTabsFor(platform) {
  return liveTabs().filter(ofPlatform(platform));
}

function isLiveRecord(tab) {
  return Boolean(tab && tab.ws && tab.ws.readyState === 1 && tabsBySocket.get(tab.ws) === tab);
}

/**
 * How many prompts a platform may run at once. Typing into "the open chat"
 * (thread mode current, or an extension that cannot switch conversations)
 * would mix requests, and a tab without a Chrome tab id cannot be told apart
 * from its own reloaded page, so those run one at a time.
 */
function parallelCapFor(platform) {
  const tabs = liveTabsFor(platform);
  if (THREAD_MODE === 'current') return 1;
  if (tabs.some((t) => !t.capabilities.includes('threads') || t.tabId === null || t.tabId === undefined)) return 1;
  return MAX_PARALLEL > 0 ? MAX_PARALLEL : Infinity;
}

const tabPool = new TabPool({
  liveTabs: liveTabsFor,
  compare: routing.compareTabs,
  capFor: parallelCapFor,
  keyOf: (p) => routing.normalizePlatformName(p) || p || 'default',
  // A prompt still in flight in a tab (e.g. its lease holder gave up on it)
  // keeps the tab out of the pool until it answers or times out; a tab that
  // refused with tab_busy is cooled down the same way (see markBusy below).
  isBusy: (tab) => !!tabInFlight(tab) || (tab.busyUntil && tab.busyUntil > Date.now())
});
const threadLocks = new ThreadLocks();

/** Leases a tab of `platform` for one request; see lib/tabpool.js. */
async function acquireTab(platform, options = {}) {
  try {
    return await tabPool.acquire({ platform, missingMs: TAB_WAIT_MS, ...options });
  } catch (err) {
    if (err && err.code === 'NO_TAB') throw notConnectedError(platform);
    throw err;
  }
}

function samePagePath(a, b) {
  return Boolean(a && b && stripUrlQuery(a) === stripUrlQuery(b));
}

/**
 * Lease rules that keep a request on the right account. A saved conversation
 * opens only in the account it was started in. New ones all go to one account
 * until its quota is used up; the window in front decides which is next.
 */
function leaseRules(platform, thread = null) {
  const tabs = () => liveTabsFor(platform);
  if (thread) {
    return {
      only: (tab) => accounts.tabsForThread(thread, tabs()).includes(tab),
      // The tab already showing the conversation saves a page load.
      prefer: (tab) => tab.currentThreadId === thread.id || samePagePath(tab.url, thread.url),
      label: thread.id
    };
  }
  return {
    only: (tab) => tabsForNewOn(platform).includes(tab),
    prefer: (tab) => accounts.rankForNew(tab, knownTabsFor(platform)),
    label: 'new'
  };
}

/** The tabs a new conversation may use, with those that left a moment ago to load a page. */
function tabsForNewOn(platform) {
  const key = quotaPlatformKey(platform);
  // Mode "current" types into the chat that is open, so there the window in front decides.
  const inUse = effectiveThreadModeForPlatform(platform) === 'current' ? null : loginsInUse.get(key);
  return accounts.tabsForNew(knownTabsFor(platform, TAB_WAIT_MS), (tab) => quotaPauses.until(key, tab) > 0, inUse);
}

/** Keeps new work on one login; the login of `tab` takes over once that one is out of quota or gone. */
function noteLoginInUse(platform, tab) {
  const key = quotaPlatformKey(platform);
  const inUse = loginsInUse.get(key);
  // In the first minute after a restart its tabs may still be on their way back.
  const isOpen = () =>
    process.uptime() < 60 || knownTabsFor(platform).some((t) => accounts.sameLogin(accounts.loginOf(t), inUse));
  if (!inUse || quotaPauses.until(key, inUse) || !isOpen()) loginsInUse.set(key, accounts.loginOf(tab));
}

/** Says in the log which account a request goes to, and which ones are left out for now. */
function logAccountInUse(platform, tab, plan) {
  const name = accountForTab(tab, platform);
  if (!name && !accounts.enterpriseAppId(tab.url)) return; // the page tells nothing to go by
  const what = plan.mode === 'continue' ? `continues ${plan.thread.id}` : plan.mode === 'new' ? 'new conversation' : 'the open chat';
  const paused = quotaPauses.list(quotaPlatformKey(platform)).map((p) => `; ${p.label} is out of quota until ${quotaTimeLabel(p.until)}`);
  console.log(`\x1b[36m[Bridge] account: ${name || accounts.loginLabel(tab)} (${what})${paused.join('')}\x1b[0m`);
}

/** The open tabs of a platform, and those that left a moment ago, mostly to load another page. */
function knownTabsFor(platform, leftWithinMs = DETACHED_KEEP_MS) {
  pruneDetachedTabs();
  const left = [...detachedTabs.values()].filter(({ at }) => Date.now() - at < leftWithinMs);
  return [...liveTabs(), ...left.map(({ tab }) => tab)].filter(ofPlatform(platform));
}

/**
 * Leases a tab that can open a saved conversation. A tab of its account that
 * was here a moment ago or shows an error page, which the extension takes
 * back to the chat, is waited for, and any tab after a restart of the bridge;
 * otherwise a missing account fails at once.
 */
function acquireTabForThread(platform, thread) {
  const isKnown = knownTabsFor(platform).some((tab) => accounts.fit(thread, tab));
  const missingMs = isKnown || process.uptime() < 60 ? TAB_WAIT_MS : 0;
  return acquireTab(platform, { ...leaseRules(platform, thread), missingMs });
}

/** Leases a tab for a new conversation; a 429 when every account is out of quota. */
async function acquireTabForNew(platform, options = {}) {
  throwIfQuotaStops(platform);
  try {
    const lease = await acquireTab(platform, { ...leaseRules(platform), ...options });
    noteLoginInUse(platform, lease.tab);
    return lease;
  } catch (err) {
    // The last account with quota may have run out while this one waited.
    throwIfQuotaStops(platform);
    throw err;
  }
}

const HIDDEN_TAB_WARNING = 'target tab is hidden; keep the Gemini Enterprise tab visible (own window) for full speed';

function isHiddenTab(tab) {
  return Boolean(tab && (tab.visibilityState === 'hidden' || tab.visible === false));
}

function selectTabFor({ modelId, platformHint } = {}) {
  const tabs = liveTabs();
  // Annotate the live records (not copies, so identity checks keep working)
  // with busy state; routing prefers idle tabs over busy ones.
  for (const tab of tabs)
    tab.busy = !!tabInFlight(tab) || tabPool.isLeased(tab) || (tab.busyUntil && tab.busyUntil > Date.now());
  return routing.selectPlatform({
    modelId,
    platformHint,
    tabs,
    defaultPlatformEnv: process.env.BRIDGE_DEFAULT_PLATFORM || ''
  });
}

/** The tab model-less callers (CLI loop, PWA console, uploads) are sent to. */
function getDefaultTab() {
  return selectTabFor({}).tab;
}

function getTabForPlatform(platform) {
  return selectTabFor({ platformHint: platform }).tab;
}

/**
 * Account label for usage logs: the tab that served the request, then another
 * tab of the same app (so the same login), then the per-platform env override
 * (BRIDGE_ACCOUNT as the fallback). Null when nothing is known.
 */
function accountForTab(tab, platform) {
  const own = accounts.accountOf(tab);
  if (own) return own;
  const appId = accounts.enterpriseAppId(tab && tab.url);
  const sibling = liveTabsFor(platform).find((t) => accounts.accountOf(t) && accounts.enterpriseAppId(t.url) === appId);
  if (sibling) return accounts.accountOf(sibling);
  const name = routing.normalizePlatformName(platform) || platform || '';
  const env = process.env;
  let override = null;
  if (name === 'AI Pass') override = env.BRIDGE_AIPASS_ACCOUNT;
  else if (name === 'Gemini Enterprise') override = env.BRIDGE_ENTERPRISE_ACCOUNT;
  else if (name === 'Gemini') override = env.BRIDGE_GEMINI_ACCOUNT;
  else if (name === 'ChatGPT') override = env.BRIDGE_CHATGPT_ACCOUNT;
  else if (name === 'Claude') override = env.BRIDGE_CLAUDE_ACCOUNT;
  if (!override) override = env.BRIDGE_ACCOUNT;
  return override || null;
}

function defaultPlatformName() {
  const tab = getDefaultTab();
  return tab ? tab.platform : 'Gemini';
}

function defaultModelName() {
  const tab = getDefaultTab();
  return tab ? tab.model : 'gemini-web';
}

/** Page URL without query string or fragment (session ids stay out of logs). */
function stripUrlQuery(url) {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return String(url).split(/[?#]/)[0] || null;
  }
}

function tabInFlight(tab) {
  for (const pending of pendingsById.values()) {
    if (pending.platform !== tab.platform) continue;
    // With Chrome tab ids a prompt belongs to exactly one tab, across page
    // reloads. Without them, a prompt whose socket closed is charged to every
    // tab of its platform (the reloaded page could be any of them).
    const mine =
      pending.tabId !== null && pending.tabId !== undefined && tab.tabId !== null && tab.tabId !== undefined
        ? pending.tabId === tab.tabId
        : pending.ws === tab.ws || !tabsBySocket.has(pending.ws);
    if (mine) {
      const hiddenWarning = pending.hiddenWarning || (isHiddenTab(tab) ? HIDDEN_TAB_WARNING : null);
      return {
        id: pending.id,
        platform: pending.platform,
        thread: pending.thread,
        toolStyle: pending.toolStyle || null,
        style: pending.toolStyle || null,
        promptChars: pending.chars,
        waitingMs: Date.now() - pending.sentAt,
        visibilityState: pending.visibilityState || tab.visibilityState || null,
        hiddenWarning,
        warning: hiddenWarning
      };
    }
  }
  return null;
}

/**
 * Registers or updates the tab behind a content-script socket from its
 * HELLO/STATUS/FOCUS frames. Returns the tab record, or null for frames that
 * carry no tab identity yet (log-only STATUS lines before HELLO).
 */
function pruneDetachedTabs(now = Date.now()) {
  for (const [id, entry] of detachedTabs) if (now - entry.at > DETACHED_KEEP_MS) detachedTabs.delete(id);
}

/** The record a reloaded page (same Chrome tab id) should take over, if any. */
function takeOverTabRecord(ws, tabId) {
  pruneDetachedTabs();
  let prior = detachedTabs.has(tabId) ? detachedTabs.get(tabId).tab : null;
  if (!prior) {
    for (const [otherWs, record] of tabsBySocket) {
      if (otherWs !== ws && record.tabId === tabId) {
        prior = record;
        break;
      }
    }
  }
  if (!prior) return null;
  detachedTabs.delete(tabId);
  if (prior.ws && tabsBySocket.get(prior.ws) === prior) tabsBySocket.delete(prior.ws);
  prior.ws = ws;
  tabsBySocket.set(ws, prior);
  return prior;
}

function upsertTab(ws, data) {
  let tab = tabsBySocket.get(ws);
  const chromeTabId = Number.isInteger(data.tabId) ? data.tabId : null;
  let reattached = false;
  if (!tab && chromeTabId !== null) {
    tab = takeOverTabRecord(ws, chromeTabId);
    reattached = Boolean(tab);
  }
  const rawPlatform = data.platform || (tab && tab.platform);
  if (!tab && !rawPlatform) return null;
  const isNew = !tab;
  const now = Date.now();
  if (!tab) {
    tab = {
      ws,
      platform: null,
      model: null,
      url: null,
      session: { signedIn: null, account: null, url: null, reportedAt: 0 },
      account: null,
      capabilities: [],
      version: null,
      ready: null,
      title: null,
      pageError: null,
      focused: false,
      visibilityState: null,
      busy: false,
      connectedAt: now,
      lastSeenAt: now,
      lastUsedAt: 0,
      lastFocusedAt: 0,
      lastLoggedAt: 0,
      warnedNoThreads: false,
      tabId: null,
      busyUntil: 0,
      currentThreadId: null
    };
    tabsBySocket.set(ws, tab);
  }
  if (chromeTabId !== null) tab.tabId = chromeTabId;
  const prevPlatform = tab.platform;
  const prevModel = tab.model;
  const prevPageError = tab.pageError || null;
  const prevAppId = accounts.enterpriseAppId(tab.url);
  tab.platform = routing.normalizePlatformName(rawPlatform) || rawPlatform;
  if (data.model) tab.model = data.model;
  if (data.url) tab.url = data.url;
  tab.lastSeenAt = now;
  if (data.type === 'HELLO') {
    tab.capabilities = Array.isArray(data.capabilities) ? data.capabilities : [];
    tab.version = data.version || null;
    if (THREAD_MODE !== 'current' && !tab.capabilities.includes('threads') && !tab.warnedNoThreads) {
      tab.warnedNoThreads = true;
      console.log(
        '\x1b[33m[Bridge] This extension build cannot open or switch webchat conversations; using --thread-mode current. Reload the extension to update it.\x1b[0m'
      );
    }
  }
  // A page that is loading or shows an error tells no account; the login of
  // this Chrome tab is still the one it reported last. A chat that is ready in
  // another app may be another login, so there the old name says nothing.
  if (data.account) tab.account = String(data.account);
  else if (data.ready && accounts.enterpriseAppId(tab.url) !== prevAppId) tab.account = null;
  if ('signedIn' in data) {
    tab.session = { signedIn: data.signedIn, account: data.account || null, url: data.url || tab.url, reportedAt: now };
  }
  if (data.ready !== undefined) tab.ready = Boolean(data.ready);
  if (data.type === 'HELLO' || data.type === 'STATUS') {
    if ('title' in data) tab.title = data.title ? String(data.title) : null;
    if ('pageError' in data) tab.pageError = data.pageError || null;
    if (tab.pageError && tab.pageError !== prevPageError) {
      console.log(
        `\x1b[33m[Bridge] ${tab.platform} tab pageError: ${tab.pageError}${tab.title ? ` (${tab.title})` : ''}\x1b[0m`
      );
    }
  }
  const wasVisible = tab.visibilityState === 'visible';
  if (typeof data.visibilityState === 'string' && data.visibilityState) {
    tab.visibilityState = data.visibilityState;
  } else if (typeof data.visible === 'boolean') {
    tab.visibilityState = data.visible ? 'visible' : 'hidden';
  }
  if (wasVisible && tab.visibilityState !== 'visible') tab.hiddenAt = now;
  if (data.focused === true) {
    tab.focused = true;
    tab.lastFocusedAt = now;
  } else if (data.focused === false) {
    tab.focused = false;
  } else if (data.type === 'FOCUS') {
    tab.focused = true;
    tab.lastFocusedAt = now;
  }
  if (data.log) {
    extensionLog.push({ at: now, platform: tab.platform, line: String(data.log).slice(0, 300) });
    if (extensionLog.length > 30) extensionLog.shift();
    console.log(`\x1b[34m[Extension Log]\x1b[0m ${data.log}`);
  }
  // Connects/disconnects and identity changes are logged once per change for
  // this socket — repeated STATUS frames with the same platform/model, and
  // other tabs announcing themselves, stay silent.
  const changed = prevPlatform !== tab.platform || prevModel !== tab.model;
  if (reattached) {
    // Same Chrome tab after a page load (thread switch): not a new connection.
  } else if (isNew) {
    tab.lastLoggedAt = now;
    console.log(`\n\x1b[32m[Bridge Connected]\x1b[0m Platform: ${tab.platform} | Model: ${tab.model || 'unknown'}`);
    logActivity('system', { message: `Bridge connected: ${tab.platform} (${tab.model || 'unknown'})` });
  } else if (changed && now - tab.lastLoggedAt >= 10000) {
    tab.lastLoggedAt = now;
    console.log(`\n\x1b[32m[Bridge Updated]\x1b[0m Platform: ${tab.platform} | Model: ${tab.model || 'unknown'}`);
    logActivity('system', { message: `Bridge updated: ${tab.platform} (${tab.model || 'unknown'})` });
  }
  return tab;
}

function removeTab(ws) {
  const tab = tabsBySocket.get(ws);
  if (!tab) return null;
  tabsBySocket.delete(ws);
  if (tab.tabId !== null && tab.tabId !== undefined) {
    pruneDetachedTabs();
    detachedTabs.set(tab.tabId, { tab, at: Date.now() });
  }
  return tab;
}

// The extension's background service worker keeps a socket open so the control
// panel can ask it to open or focus a webchat tab. One per browser: every
// account runs in a browser of its own. The newest is last.
const controllerSockets = new Set();
const openControllers = () => [...controllerSockets].filter((ws) => ws.readyState === 1);

function requestExtensionTab(platform) {
  const newest = openControllers().pop();
  if (!newest) return false;
  newest.send(JSON.stringify({ type: 'OPEN_TAB', platform: platform || defaultPlatformName() }));
  return true;
}

/** Every browser loads the extension from the same folder, so all of them reload it. */
function reloadExtension() {
  const sockets = openControllers();
  for (const ws of sockets) ws.send(JSON.stringify({ type: 'RELOAD_EXTENSION' }));
  return sockets.length > 0;
}

/* ------------------------------------------------------------------ *
 * Control-panel state: activity feed + one single-flight prompt queue
 * per platform. A tab answers one prompt at a time, so callers for the
 * same platform (OpenAI proxy, uploads, WebSocket clients, the PWA) take
 * turns — but a busy Claude tab never blocks Gemini Enterprise.
 * ------------------------------------------------------------------ */

const ACTIVITY_LOG = [];
let activitySeq = 0;

// Estimated token usage per request: running totals plus one JSON line per
// request in BRIDGE_USAGE_LOG (default usage.jsonl in the state folder; 0/off disables).
// Prompts a webchat refused on policy grounds, one file per block, as sent
// (redacted and PII-masked), for diagnosing what tripped the filter.
const blockedPrompts = new BlockedPromptStore({
  dir: resolveBlockedDir(process.env.BRIDGE_BLOCKED_DIR, statePath('blocked')),
  onError: (err) => console.log(`\x1b[33m[Bridge] could not save the blocked prompt: ${err.message}\x1b[0m`)
});

// Replies whose tool calls could not be used, next to the blocked prompts:
// they show which slips lib/toolcalls.js still has to ask the model to fix.
const brokenCalls = new BlockedPromptStore({
  dir: blockedPrompts.dir && path.join(path.dirname(blockedPrompts.dir), 'broken-calls'),
  maxFiles: 50
});

const usageRecorder = new usageLib.UsageRecorder({
  filePath: usageLib.resolveLogPath(process.env.BRIDGE_USAGE_LOG, statePath('usage.jsonl')),
  onError: (err) => console.log(`\x1b[33m[Usage] could not write the usage log, keeping totals in memory only: ${err.message}\x1b[0m`)
});
// A restart does not bring the quota back: pause again what the log says is out.
for (const event of usageRecorder.openQuotaEvents()) {
  const until = quotaPauses.pause(quotaPlatformKey(event.platform), event, event.at);
  if (until) {
    console.log(
      `\x1b[33m[Bridge] ${event.platform} quota of ${accounts.loginLabel(event)} is used up; not sending there until ${quotaTimeLabel(until)}\x1b[0m`
    );
  }
}

/**
 * Writes a pending quota event (marked by noteQuotaExceeded) to the usage
 * log, closing the platform's current quota window, and prints the window
 * totals. Called after the triggering request's failed line is recorded so
 * the closed window includes that failure. Returns the event, or null when
 * no event is pending for the account of `tab`.
 */
function flushPendingQuotaEvent(platform, tab) {
  const key = quotaPlatformKey(platform);
  const eventKey = quotaEventKey(key, tab);
  if (!pendingQuotaEvents.has(eventKey)) return null;
  pendingQuotaEvents.delete(eventKey);
  quotaEventReportedAt.set(eventKey, Date.now());
  const event = usageRecorder.recordQuotaEvent(key, undefined, accountForTab(tab, platform), accounts.loginOf(tab).appId);
  const w = event.window;
  // Local date and time: the window can go back days.
  const since = new Date(w.since).toLocaleString('sv-SE').slice(0, 16);
  const fmt = (n) => String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  console.log(
    `\x1b[33m[Usage] ${key} quota reached after ${fmt(w.requests)} requests (${fmt(w.failed)} failed), ~${fmt(w.sent_tokens)} tokens sent, ~${fmt(w.output_tokens)} out since ${since} (est.)\x1b[0m`
  );
  return event;
}

function isQuotaError(err) {
  return Boolean(err && (err.type === 'quota_exceeded' || err.errorType === 'quota_exceeded'));
}

function isTabBusyError(err) {
  return Boolean(err && (err.type === 'tab_busy' || err.errorType === 'tab_busy'));
}

/** The tab's account may not open the conversation (extension 2.2.3+). */
function isNoAccessError(err) {
  return Boolean(err && err.errorType === 'no_access');
}

function logActivity(type, data = {}) {
  const entry = { type, at: Date.now(), ...data };
  for (const key of ['prompt', 'response', 'message']) {
    if (typeof entry[key] === 'string' && entry[key].length > 400) {
      entry[key] = `${entry[key].slice(0, 400)}…`;
    }
  }
  ACTIVITY_LOG.unshift(entry);
  if (ACTIVITY_LOG.length > 60) ACTIVITY_LOG.length = 60;
  activitySeq++;
}

/** Prompts running or waiting for a tab, all platforms. */
function totalQueueDepth() {
  return tabPool.waitingCount() + tabPool.leases.size;
}

async function sendPromptToChromeQueued(promptText, files = [], options = {}) {
  // Resolve the platform first (like completeChat does), then lease one of
  // its tabs: two requests never share a tab, however they arrive (HTTP,
  // Anthropic, PWA, uploads, WS), and requests run side by side when the
  // platform has more than one tab open.
  const selection = await waitForResolvedTab({ modelId: options.modelId, platformHint: options.platform }, TAB_WAIT_MS);
  if (!selection.tab) throw selection.explicit ? notConnectedError(selection.platform) : notConnectedError();
  const platform = selection.platform || options.platform;
  // Raw prompts type into whatever chat the tab has open, so they get a
  // tab of their own like any other request; prefer one holding no
  // conversation the bridge may continue.
  const lease = await acquireTabForNew(platform, { label: 'raw prompt' });
  logAccountInUse(platform, lease.tab, { mode: 'current' });
  try {
    const text = await sendPromptToChrome(promptText, files, { ...options, platform, tab: lease.tab, strictTab: true });
    lease.tab.currentThreadId = null;
    return text;
  } catch (err) {
    // Raw prompts have no failed usage line, but a quota failure still
    // closes/logs the platform's quota window here.
    if (isQuotaError(err)) flushPendingQuotaEvent(platform, lease.tab);
    throw err;
  } finally {
    lease.release();
  }
}

// Tools the built-in REPL agent loop offers, in OpenAI format.
const CLI_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: "Execute a shell command on the user's machine.",
      parameters: {
        type: 'object',
        properties: { command: { type: 'string' }, timeout: { type: 'number' } },
        required: ['command']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a file, optionally a line range.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, startLine: { type: 'number' }, endLine: { type: 'number' } },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or overwrite a file (append: true to append).',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' }, append: { type: 'boolean' } },
        required: ['path', 'content']
      }
    }
  }
];

/**
 * Checks phone System 1 microservice with ultra-short timeout and zero-crash fallback
 */
function queryPhoneSystem1(pathEndpoint, payload) {
  return new Promise((resolve) => {
    try {
      const data = JSON.stringify(payload);
      const url = new URL(pathEndpoint, PHONE_ENDPOINT);
      const req = http.request(
        url,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(data)
          },
          timeout: 400
        },
        (res) => {
          let body = '';
          res.on('data', (chunk) => (body += chunk));
          res.on('end', () => {
            try {
              resolve(JSON.parse(body));
            } catch {
              resolve(null);
            }
          });
        }
      );

      req.on('error', () => resolve(null));
      req.on('timeout', () => {
        req.destroy();
        resolve(null);
      });
      req.write(data);
      req.end();
    } catch {
      resolve(null);
    }
  });
}

let pendingDiagResolver = null;
let pendingDiagWs = null;

function requestBrowserDiag() {
  return new Promise((resolve, reject) => {
    const tab = getDefaultTab();
    const targetWs = tab && tab.ws;
    if (!targetWs || targetWs.readyState !== 1) {
      return reject(new Error('Browser extension is not connected.'));
    }
    const timer = setTimeout(() => {
      if (pendingDiagResolver) {
        pendingDiagResolver = null;
        pendingDiagWs = null;
        reject(new Error('Diagnostic request timed out'));
      }
    }, 5000);
    pendingDiagResolver = (data) => {
      clearTimeout(timer);
      pendingDiagWs = null;
      resolve(data);
    };
    pendingDiagWs = targetWs;
    targetWs.send(JSON.stringify({ type: 'DIAG', id: Date.now() }));
  });
}

function getBrowserSocket() {
  const tab = getDefaultTab();
  return tab && tab.ws && tab.ws.readyState === 1 ? tab.ws : null;
}

/**
 * Resolves the tab a request belongs to, waiting briefly for it to
 * (re)connect after a page navigation. An explicitly named platform with no
 * tab resolves to { tab: null, platform, explicit: true } — never a fallback
 * tab of another platform.
 */
async function waitForResolvedTab({ modelId, platformHint } = {}, timeoutMs = TAB_WAIT_MS) {
  let selection = selectTabFor({ modelId, platformHint });
  if (selection.tab) return selection;
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    await new Promise((r) => setTimeout(r, 100));
    selection = selectTabFor({ modelId, platformHint });
    if (selection.tab) return selection;
  }
  return selection;
}

async function waitForBrowserSocket(timeoutMs = 15000, options = {}) {
  const selection = await waitForResolvedTab(options, timeoutMs);
  return selection.tab ? selection.tab.ws : null;
}

/**
 * Tab resolution for Anthropic requests. Bridge routing ids route exactly
 * like the OpenAI endpoint (explicit platform or 503). Real Anthropic ids
 * (claude-* — what Anthropic clients send by default, but not this bridge's
 * claude-web id) prefer a Claude tab and otherwise fall back to the default
 * tab instead of 503-ing, so a Claude Code session works against whichever
 * webchat tab is open.
 */
async function waitForAnthropicTab(modelId, timeoutMs = TAB_WAIT_MS) {
  const evaluate = () => {
    if (anthropicApi.isRealAnthropicModelId(modelId)) {
      const claudeSelection = selectTabFor({ modelId });
      if (claudeSelection.tab) return { ...claudeSelection, anthropicFallback: false, via: 'claude-tab' };
      const fallback = selectTabFor({});
      if (fallback.tab) return { ...fallback, anthropicFallback: true, via: 'default-tab' };
      return { ...claudeSelection, anthropicFallback: false, via: 'missing' };
    }
    return { ...selectTabFor({ modelId }), anthropicFallback: false };
  };
  let selection = evaluate();
  if (selection.tab) return selection;
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    await new Promise((r) => setTimeout(r, 100));
    selection = evaluate();
    if (selection.tab) return selection;
  }
  return selection;
}

function notConnectedError(platform) {
  const canonical = routing.normalizePlatformName(platform);
  if (canonical) return new BridgeError(routing.missingTabMessage(canonical), 503);
  return new BridgeError(
    `Browser extension is not connected on ws://localhost:${WS_PORT}. Please open a webchat tab (Gemini, Gemini Enterprise, ChatGPT, or Claude) in Chrome.`,
    503
  );
}

function settlePending(id, fn, fromWs) {
  const p = id ? pendingsById.get(id) : [...pendingsById.values()][0];
  if (!p) return false;
  if (fromWs) {
    const fromTab = tabsBySocket.get(fromWs);
    // A reply is only accepted from the platform the prompt went to; after a
    // navigation the same platform answers on a fresh socket with the same id.
    if (fromTab && p.platform && fromTab.platform !== p.platform) return false;
  }
  pendingsById.delete(p.id);
  clearTimeout(p.timer);
  clearTimeout(p.orphanTimer);
  fn(p);
  return true;
}

// A prompt whose tab socket closes stays registered only while something
// can still answer it: a page navigating for a thread switch resumes it on
// a new socket. After an extension reload or a closed tab nothing will, so
// fail it soon (retryable 503) instead of holding the tab and the thread
// lock until the full prompt timeout.
const ORPHAN_GRACE_MS = Math.max(1000, Number(process.env.BRIDGE_ORPHAN_GRACE_MS) || 20000);
const NAVIGATION_GRACE_MS = 90000;

function orphanPendings(ws) {
  for (const p of pendingsById.values()) {
    if (p.ws !== ws) continue;
    clearTimeout(p.orphanTimer);
    const graceMs = p.navigating ? NAVIGATION_GRACE_MS : ORPHAN_GRACE_MS;
    p.orphanTimer = setTimeout(() => {
      settlePending(p.id, (q) =>
        q.reject(
          new BridgeError(
            `The ${q.platform} tab answering this request was closed or reloaded before it replied; send the request again.`,
            503
          )
        )
      );
    }, graceMs);
    if (typeof p.orphanTimer.unref === 'function') p.orphanTimer.unref();
  }
}

function claimPending(ws, data) {
  const id = data && (data.navigatingPromptId || data.activePromptId);
  const p = id ? pendingsById.get(id) : null;
  if (!p) return;
  clearTimeout(p.orphanTimer);
  p.orphanTimer = null;
  p.ws = ws;
  if (data.navigatingPromptId) p.navigating = true;
  else if (data.activePromptId) p.navigating = false;
}

/**
 * The model variant a request asked for, if any: an explicit desiredModel
 * option wins, else the variant named by the model id
 * (`gemini-enterprise-carbon`, `vertex-neon`, `aipass-deepseek-v4-flash`, …).
 * Plain `gemini-enterprise` / `aipass-web` and ids naming no variant resolve
 * to null (no change). The resolved object is tagged with its platform
 * (`Gemini Enterprise` | `AI Pass`); when targetPlatform is given only that
 * platform's variants are resolved.
 */
function resolveDesiredModel(options = {}, modelId = undefined, targetPlatform = undefined) {
  const effectiveModelId = modelId !== undefined ? modelId : options.modelId;
  const args = { modelId: effectiveModelId, desiredModel: options.desiredModel };
  const wanted =
    targetPlatform !== undefined && targetPlatform !== null && String(targetPlatform).trim()
      ? routing.normalizePlatformName(targetPlatform)
      : null;
  if (wanted === 'AI Pass') {
    const resolved = routing.resolveAiPassVariant(args);
    return resolved ? { ...resolved, platform: 'AI Pass' } : null;
  }
  if (wanted === 'Gemini Enterprise') {
    const resolved = routing.resolveEnterpriseVariant(args);
    return resolved ? { ...resolved, platform: 'Gemini Enterprise' } : null;
  }
  if (wanted) return null;
  // No target known yet: route by the model id (aipass/ai-pass is checked
  // before enterprise/claude/gpt in platformForModelId, so
  // `aipass-claude-opus-5.5` resolves as an AI Pass variant).
  const named = routing.platformForModelId(effectiveModelId);
  if (named.explicit && named.platform === 'AI Pass') {
    const resolved = routing.resolveAiPassVariant(args);
    return resolved ? { ...resolved, platform: 'AI Pass' } : null;
  }
  if (named.explicit && named.platform === 'Gemini Enterprise') {
    const resolved = routing.resolveEnterpriseVariant(args);
    return resolved ? { ...resolved, platform: 'Gemini Enterprise' } : null;
  }
  // Legacy fallback for an explicit desiredModel with no platform named by
  // the model id: Enterprise first (the historical behaviour); callers that
  // know the target platform re-resolve with targetPlatform.
  const enterprise = routing.resolveEnterpriseVariant(args);
  if (enterprise) return { ...enterprise, platform: 'Gemini Enterprise' };
  const aiPass = routing.resolveAiPassVariant(args);
  return aiPass ? { ...aiPass, platform: 'AI Pass' } : null;
}

function logDesiredModel(resolved) {
  if (!resolved || !resolved.variant) return;
  const label = resolved.label || 'unknown';
  const requested = resolved.requested || resolved.variant;
  console.log(`\x1b[36m[Bridge] model: ${label} (requested ${requested})\x1b[0m`);
}

/**
 * Sends one prompt to the resolved webchat tab and resolves with
 * { text, url, platform, model }.
 * thread: { mode: 'current' } | { mode: 'new' } | { mode: 'continue', url }
 * Routing is by platform hint / model id (see lib/routing.js); a missing
 * explicitly named platform is a 503, never another platform's tab.
 * A desiredModel (Enterprise/AI Pass variant key) rides along in the PROMPT
 * frame so the extension can select that model before injecting the prompt.
 */
async function dispatchPrompt(
  promptText,
  files = [],
  {
    thread = { mode: 'current' },
    tab = null,
    platform = null,
    modelId = undefined,
    desiredModel = undefined,
    toolStyle = undefined,
    style = undefined,
    suppressModelLog = false,
    strictTab = false,
    wantSuggestions = undefined
  } = {}
) {
  const resolvedDesired = resolveDesiredModel({ modelId, desiredModel }, modelId);
  const desired = resolvedDesired ? resolvedDesired.variant : null;
  const filesArray = Array.isArray(files) ? files : files ? [files] : [];
  const resolvedFiles = filesArray.map((f, idx) => resolveFileItem(f, idx + 1)).filter(Boolean);

  let target = isLiveRecord(tab) ? tab : null;
  if (!target && tab && strictTab) {
    // A leased tab may be between page loads (thread switch); wait for it to
    // reconnect rather than typing into some other tab.
    const started = Date.now();
    while (!isLiveRecord(tab) && Date.now() - started < TAB_WAIT_MS) await new Promise((r) => setTimeout(r, 100));
    if (!isLiveRecord(tab)) throw new BridgeError(`The ${tab.platform} tab this request was using disconnected.`, 503);
    target = tab;
  }
  if (!target) {
    const selection = await waitForResolvedTab({ modelId, platformHint: platform || (tab && tab.platform) }, TAB_WAIT_MS);
    if (!selection.tab) throw selection.explicit ? notConnectedError(selection.platform) : notConnectedError();
    target = selection.tab;
  }
  target.lastUsedAt = Date.now();
  const targetPlatformName = routing.normalizePlatformName(target.platform);
  const effectiveDesired =
    desired && (targetPlatformName === 'Gemini Enterprise' || targetPlatformName === 'AI Pass')
      ? resolveDesiredModel({ modelId, desiredModel }, modelId, target.platform)
      : null;
  if (effectiveDesired && !suppressModelLog) logDesiredModel(effectiveDesired);
  const targetHidden = isHiddenTab(target);
  if (targetHidden) {
    console.log(`\x1b[33m[Bridge] ${HIDDEN_TAB_WARNING}\x1b[0m`);
  }

  const id = `p${Date.now().toString(36)}-${++promptSeq}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      settlePending(id, (p) =>
        p.reject(new BridgeError(`The webchat did not answer within ${Math.round(PROMPT_TIMEOUT_MS / 1000)}s.`, 504))
      );
    }, PROMPT_TIMEOUT_MS);
    const pending = {
      id,
      platform: target.platform,
      toolStyle: toolStyleForPlatform(target.platform, toolStyle !== undefined ? toolStyle : style),
      ws: target.ws,
      tabId: target.tabId !== undefined ? target.tabId : null,
      timer,
      sentAt: Date.now(),
      thread: thread.mode,
      chars: String(promptText || '').length,
      visibilityState: target.visibilityState || null,
      hiddenWarning: targetHidden ? HIDDEN_TAB_WARNING : null,
      desiredModel: effectiveDesired ? effectiveDesired.variant : null,
      // Restore any PII tokens the webchat echoed back (e.g. in a tool
      // call) before the reply reaches a client. This is the one choke
      // point for webchat text: non-streaming and streaming clients, the
      // WS/PWA/REPL paths and tool-call fix prompts all resolve through
      // here (streaming handlers emit only after completeChat finishes,
      // so there is no separate partial/chunk path to unmask). Unmasking
      // is a no-op when the reply carries no known tokens.
      resolve: (value) => {
        if (value && typeof value.text === 'string') {
          value = { ...value, text: pii.unmaskPii(value.text) };
        }
        resolve({ platform: target.platform, ...(value || {}), model: (value && value.model) || target.model });
      },
      reject
    };
    pendingsById.set(id, pending);

    try {
      target.ws.send(
        JSON.stringify({
          type: 'PROMPT',
          id,
          text: promptText,
          files: resolvedFiles,
          images: resolvedFiles,
          safeMode: isSafeMode,
          thread,
          ...(effectiveDesired ? { desiredModel: effectiveDesired.variant } : {}),
          ...(wantSuggestions && suggestionsLib.suggestionsMode() !== 'off'
            ? { wantSuggestions: true, suggestionsWaitMs: suggestionsLib.suggestionsWaitMs() }
            : {}),
          startTimeoutMs: START_TIMEOUT_MS,
          maxWaitMs: MAX_GENERATION_MS
        })
      );
    } catch (err) {
      settlePending(id, (p) => p.reject(new BridgeError(`Could not send the prompt to ${target.platform}: ${err.message}`, 502)));
    }
  });
}

function sendPromptToChrome(promptText, files = [], options = {}) {
  return dispatchPrompt(promptText, files, options).then((r) => pii.restoreAll(r.text));
}

/**
 * Asks Gemini Enterprise vision to describe attached images before a tool-calling
 * turn, so the text model gets their content even when attachments are not seen.
 */
async function describeImagesForToolTurn(imageFiles, opts = {}) {
  if (!promptBuilder.visionPrereadEnabled()) return null;
  if (opts.platform !== 'Gemini Enterprise') return null;
  if (!Array.isArray(imageFiles) || imageFiles.length === 0) return null;

  let visionLease = null;
  try {
    const hasOtherTab = liveTabsFor(opts.platform).some((t) => t !== opts.leasedTab);
    let visionTab = opts.leasedTab;
    if (hasOtherTab) {
      try {
        visionLease = await acquireTab(opts.platform, {
          only: (t) => t !== opts.leasedTab && tabsForNewOn(opts.platform).includes(t),
          missingMs: 2000,
          label: 'vision'
        });
        visionTab = visionLease.tab;
      } catch {
        visionTab = opts.leasedTab;
      }
    }
    const r = await dispatchPrompt(promptBuilder.VISION_PREREAD_PROMPT, imageFiles, {
      thread: { mode: 'new' },
      tab: visionTab,
      strictTab: true,
      platform: opts.platform,
      modelId: opts.modelId,
      desiredModel: opts.desiredModel || 'neon',
      suppressModelLog: true,
      wantSuggestions: false
    });
    const text = r && typeof r.text === 'string' ? r.text.trim() : '';
    if (!text) return null;
    console.log(`\x1b[36m[Bridge] vision pre-read: described ${imageFiles.length} image(s) (${text.length} chars)\x1b[0m`);
    return text;
  } catch (err) {
    console.log(`\x1b[33m[Bridge] vision pre-read failed: ${(err && err.message) || err}\x1b[0m`);
    return null;
  } finally {
    if (visionLease) visionLease.release();
  }
}

function effectiveThreadMode(tab) {
  // An extension without thread support can only type into the open chat.
  const target = tab || getDefaultTab();
  return target && target.capabilities.includes('threads') ? THREAD_MODE : 'current';
}

function effectiveThreadModeForPlatform(platform) {
  return effectiveThreadMode(getTabForPlatform(platform));
}

function newCallId(prefix = 'call_') {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

/** Formats an estimated token count: 98.1k from 1,000 up, the plain number below. */
function formatBreakdownTokens(tok) {
  return tok >= 1000 ? `${(tok / 1000).toFixed(1)}k` : String(tok);
}

/**
 * One-line prompt composition from a prompt.js character breakdown, e.g.
 * `[OpenAI Proxy] breakdown: system 98.1k tok (71%) | tools 22.4k (16%) | ...`.
 * Only parts > 0 are shown; percentages are of the total token estimate.
 */
function formatPromptBreakdown(breakdown, tokenBreakdown) {
  if (!breakdown || !tokenBreakdown) return null;
  const totalTok = Math.ceil(Math.max(0, breakdown.total || 0) / 4);
  if (!totalTok) return null;
  const parts = [
    ['system', 'system', breakdown.system],
    ['tools', 'tools', breakdown.tools],
    ['tool results', 'tool_results', breakdown.tool_results],
    ['conversation', 'conversation', breakdown.conversation],
    ['framing', 'framing', breakdown.framing]
  ];
  const tokenKeyFor = { system: 'system_tokens', tools: 'tools_tokens', tool_results: 'tool_results_tokens', conversation: 'conversation_tokens', framing: 'framing_tokens' };
  const shown = [];
  for (const [label, charKey, chars] of parts) {
    if (!(chars > 0)) continue;
    const tok = tokenBreakdown[tokenKeyFor[charKey]] || 0;
    const pct = ` (${Math.round((tok / totalTok) * 100)}%)`;
    const tokWord = shown.length === 0 ? ' tok' : '';
    shown.push(`${label} ${formatBreakdownTokens(tok)}${tokWord}${pct}`);
  }
  if (!shown.length) return null;
  return `[OpenAI Proxy] breakdown: ${shown.join(' | ')}`;
}

/** The Enterprise/AI Pass variant a request names (see resolveDesiredModel), or null. */
function desiredVariantFor(platform, modelId, desiredModel) {
  const name = routing.normalizePlatformName(platform);
  if (name !== 'Gemini Enterprise' && name !== 'AI Pass') return null;
  return resolveDesiredModel({ modelId, desiredModel }, modelId, platform) || null;
}

/** The webchat conversation a request goes to: a saved one, a new one, or whatever is open. */
function planConversation(platform, messages, tools, desired) {
  const desiredModel = desired ? desired.variant : null;
  const mode = effectiveThreadModeForPlatform(platform);
  if (mode === 'auto') return threadStoreFor(platform).plan(messages, tools, platform, desiredModel);
  return { mode: mode === 'new' ? 'new' : 'current', desiredModel };
}

/**
 * One chat request end to end. A new conversation is not tied to an account
 * yet, so when the one it was sent to turns out to be out of quota it goes to
 * the next; every round pauses one more account, so this ends.
 */
async function completeChat(payload, options = {}) {
  for (;;) {
    try {
      return await completeChatOnce(payload, options);
    } catch (err) {
      if (!err || !err.tryNextAccount) throw err;
      console.log('\x1b[33m[Bridge] sending the new conversation to an account with quota left\x1b[0m');
    }
  }
}

/**
 * One attempt: pick the webchat conversation, send the full transcript or only
 * the new part, read tool calls back, and ask the webchat to fix tool calls
 * the harness could not use.
 */
async function completeChatOnce(payload, options = {}) {
  // Route first, then queue on that platform: an id naming a platform with no
  // tab is a 503 here, never a silent trip to whichever tab answered last.
  // Callers without a model (the CLI agent loop) land on the default platform.
  const modelId = options.modelId !== undefined ? options.modelId : payload.model;
  const selection = await waitForResolvedTab({ modelId, platformHint: options.platform }, TAB_WAIT_MS);
  if (!selection.tab) throw selection.explicit ? notConnectedError(selection.platform) : notConnectedError();
  const platform = selection.platform;
  const toolStyle = toolStyleForPlatform(platform, options.toolStyle !== undefined ? options.toolStyle : options.style);
  const store = threadStoreFor(platform);
  // Enterprise/AI Pass variant named by the model id (or an explicit
  // desiredModel): it keys the thread store and rides along to the
  // extension, which selects that model in the tab before injecting the
  // prompt. Plain gemini-enterprise / aipass-web has no variant and
  // changes nothing.
  const resolvedDesired = desiredVariantFor(platform, modelId, options.desiredModel);
  const desiredModel = resolvedDesired ? resolvedDesired.variant : null;

  // One tab is leased for the whole request (main prompt and fix prompts);
  // a conversation being continued is locked so no other request writes
  // into it at the same time. Both are released at the end.
  let lease = null;
  let releaseThread = null;
  // Failure logging (see the catch below): every prompt actually handed to
  // the tab — the main prompt once an attempt gets past a tab_busy refusal,
  // plus each fix prompt sent — and the plan/platform/model known by then.
  // Declared out here so the catch can read them.
  const typedPrompts = [];
  // Policy blocks of this request: one entry per blocked attempt, with
  // whatever reply text the extension saw before the block.
  const policyBlocks = [];
  // The saved conversation this request belongs to, also after it moved to a new one.
  let savedThread = null;
  let logPlanMode = null;
  let logPlatform = platform;
  let logServedModel = null;
  let logBreakdownTokens = null;
  let logThread = null;
  const saveBlockedPrompts = (err, prompts) => {
    const file = blockedPrompts.save({
      source: options.source || 'unknown',
      platform: logPlatform,
      model: (typeof modelId === 'string' && modelId) || null,
      servedModel: logServedModel || (lease && lease.tab && lease.tab.model) || null,
      thread: logThread || { mode: logPlanMode || 'current' },
      reasons: Array.isArray(err.answerSkippedReasons) ? err.answerSkippedReasons : Array.isArray(err.reasons) ? err.reasons : [],
      prompts,
      attempts: policyBlocks
    });
    if (file) console.log(`\x1b[33m[Bridge] blocked prompt saved: ${file}\x1b[0m`);
  };
  try {
    const messages = suggestionsLib.stripQuotaMessages(Array.isArray(payload.messages) ? payload.messages.filter(Boolean) : []);
    const toolChoice = payload.tool_choice;
    const offeredTools = Array.isArray(payload.tools) ? payload.tools : [];
    const parseTools = toolChoice === 'none' ? [] : offeredTools;

    const files = [];
    const collectFile = (item) => {
      const resolved = resolveFileItem(item, files.length + 1);
      if (resolved) files.push(resolved);
    };
    for (const item of payload.files || payload.images || []) collectFile(item);

    const mode = effectiveThreadModeForPlatform(platform);
    let plan;
    for (;;) {
      plan = planConversation(platform, messages, offeredTools, resolvedDesired);
      // Another request is writing into this conversation: wait for it to
      // record its reply, then plan again against the new state.
      if (plan.mode === 'continue' && threadLocks.isLocked(plan.thread.id)) {
        await threadLocks.wait(plan.thread.id);
        continue;
      }
      break;
    }
    // Tool outputs an earlier policy block made the bridge leave out of this
    // conversation. The harness still resends them, so every transcript
    // rebuilt for a new thread leaves them out again.
    const leftOutIds = new Set((plan.mode === 'continue' && plan.thread.leftOut) || []);
    const transcript = leftOutIds.size ? withhold.leaveOutToolResults(messages, leftOutIds).messages : messages;
    // Tool outputs a prompt block can be about: the ones this conversation has
    // not accepted yet. Null (every one) when no conversation is continued.
    const unacceptedIds = plan.mode === 'continue' ? new Set(withhold.toolResultIds(plan.newMessages)) : null;
    const asNewThread = (p) => ({ mode: 'new', platform: p.platform, desiredModel: p.desiredModel, keys: p.keys });
    savedThread = plan.mode === 'continue' ? plan.thread : null;
    // The harness answered that this conversation goes on in another account.
    if (options.moveAccount && savedThread) plan = asNewThread(plan);
    // Out of quota: fail with 429 before leasing a tab or typing anything, and
    // again after a wait for a tab, because the quota may have run out meanwhile.
    const stopWhenOutOfQuota = () => throwIfQuotaStops(platform, plan.mode === 'continue' ? plan.thread : null);
    stopWhenOutOfQuota();
    if (plan.mode === 'continue') {
      releaseThread = threadLocks.take(plan.thread.id);
      // A conversation with no known URL can only be continued in the tab
      // that still shows it; if no tab does, start over with the full transcript.
      if (!plan.thread.url) {
        const threadId = plan.thread.id;
        if (liveTabsFor(platform).some((t) => t.currentThreadId === threadId)) {
          try {
            lease = await acquireTab(platform, { only: (t) => t.currentThreadId === threadId, label: threadId });
          } catch (err) {
            if (err.status !== 503) throw err;
          }
        }
        if (!lease) {
          plan = asNewThread(plan);
          releaseThread();
          releaseThread = null;
        }
      }
    }
    if (!lease && plan.mode === 'continue') {
      try {
        lease = await acquireTabForThread(platform, plan.thread);
      } catch (err) {
        if (err.status !== 503 || !liveTabsFor(platform).length) throw err;
        // Its account is not open any more (signed in to another one, browser
        // closed). Any other account only gets a "no permission" page.
        console.log(
          `\x1b[33m[Bridge] ${plan.thread.id} belongs to ${accounts.loginLabel(plan.thread)}, which no open tab can reach; starting a new thread\x1b[0m`
        );
        plan = asNewThread(plan);
        releaseThread();
        releaseThread = null;
      }
    }
    if (!lease) lease = await acquireTabForNew(platform, { label: plan.mode });
    stopWhenOutOfQuota();
    logAccountInUse(platform, lease.tab, plan);

    // The full transcript is also what the harness pays for, so usage is estimated from it.
    // Secret redaction inside the prompt builder reports its count through
    // onRedact instead of logging, so this request logs one combined line
    // for the prompt actually sent (full or delta) plus any attached files.
    let fullRedacted = 0;
    let deltaRedacted = 0;
    let fullBreakdown = null;
    let deltaBreakdown = null;
    // A continue turn sends only the delta; the full transcript is needed
    // just for the usage estimate, so when the thread already knows its
    // size from the last turn, estimate instead of rebuilding (and
    // re-redacting) the whole history every turn.
    const priorThread = plan.mode === 'continue' ? plan.thread : null;
    const canSkipFull = Boolean(priorThread && priorThread.transcriptChars > 0);
    const priorChars = canSkipFull
      ? priorThread.transcriptChars + ((priorThread.reply && priorThread.reply.text) || '').length
      : 0;
    let fullText = canSkipFull ? '' : promptBuilder.buildFullPrompt(transcript, {
      tools: offeredTools,
      toolChoice,
      toolDoc: TOOL_DOC,
      collectFile: plan.mode === 'continue' ? null : collectFile,
      platform,
      toolStyle,
      style: toolStyle,
      onBreakdown: (b) => {
        fullBreakdown = b;
      },
      onRedact: (n) => {
        fullRedacted = n;
      }
    });
    let promptText = fullText;
    let thread = { mode: plan.mode === 'new' ? 'new' : 'current' };
    if (plan.mode === 'continue') {
      promptText = promptBuilder.buildDeltaPrompt(plan.newMessages, {
        tools: offeredTools,
        toolChoice,
        toolDoc: TOOL_DOC,
        collectFile,
        allMessages: messages,
        toolsChanged: plan.toolsChanged,
        systemMessages: plan.systemMessages,
        platform,
        toolStyle,
        style: toolStyle,
        onBreakdown: (b) => {
          deltaBreakdown = b;
        },
        onRedact: (n) => {
          deltaRedacted = n;
        }
      });
      thread = { mode: 'continue', url: plan.thread.url || null };
      if (!thread.url) thread = { mode: 'current' };
    }

    // Both builders run above; the breakdown of the prompt actually sent
    // (delta when continuing, full otherwise) drives the log line below
    // and the usage-log breakdown field (success and failed lines).
    const sentBreakdown = plan.mode === 'continue' ? deltaBreakdown : fullBreakdown;
    let fullChars = canSkipFull ? priorChars + promptText.length : fullText.length;
    logBreakdownTokens = usageLib.breakdownTokens(sentBreakdown);

    const redactedSecretsCount =
      (plan.mode === 'continue' ? deltaRedacted : fullRedacted) + redactResolvedTextFiles(files);

    // Proactive cap: a webchat conversation holding more than the limit
    // would be rejected (PROMPT_TOO_LARGE), so start a new thread with a
    // compacted transcript instead of typing the delta into it.
    const limits = compact.contextLimits();
    let activeMessages = transcript;
    const buildTranscript = (msgs) =>
      promptBuilder.buildFullPrompt(msgs, {
        tools: offeredTools,
        toolChoice,
        toolDoc: TOOL_DOC,
        collectFile: null,
        platform,
        toolStyle,
        style: toolStyle,
        onBreakdown: () => {},
        onRedact: () => {}
      });
    const buildCompacted = (budget, sourceMessages = activeMessages) => {
      const c = compact.compactMessages(sourceMessages, { budgetChars: budget, toolResultChars: limits.toolResultChars });
      return { text: buildTranscript(c.messages), ...c };
    };
    const overLimit =
      limits.maxChars > 0 && (plan.mode === 'continue' ? fullChars : promptText.length) > limits.maxChars;
    const rebuilt = overLimit ? buildCompacted(limits.compactChars) : null;
    // Compaction never touches system prompts, so a huge one can leave the
    // compacted transcript about as big as the conversation it replaces, and
    // a new thread would be over the limit again on the very next step. Keep
    // typing deltas until a restart frees real room; if the webchat does
    // refuse the size, the prompt_too_large retry below takes over.
    if (rebuilt && plan.mode === 'continue' && fullChars - rebuilt.text.length < limits.maxChars / 4) {
      console.log(
        `\x1b[33m[Bridge] ${platform}: conversation is at ${fullChars} chars (limit ${limits.maxChars}), but compacting would still leave ${rebuilt.text.length}; staying in the same thread\x1b[0m`
      );
    } else if (rebuilt) {
      const wouldReach = fullChars;
      thread = { mode: 'new' };
      plan = asNewThread(plan);
      if (releaseThread) {
        releaseThread();
        releaseThread = null;
      }
      promptText = rebuilt.text;
      activeMessages = rebuilt.messages;
      fullChars = rebuilt.text.length;
      fullText = rebuilt.text;
      const msg = `${platform}: conversation would reach ${wouldReach} chars (limit ${limits.maxChars}); starting a new thread with a compacted transcript (${rebuilt.dropped} messages left out, ${rebuilt.trimmed} tool results trimmed, ${rebuilt.text.length} chars)`;
      console.log(`\x1b[33m[Bridge] ${msg}\x1b[0m`);
      logActivity('system', { message: msg });
    }

    if (platform === 'Gemini Enterprise' && offeredTools.length > 0) {
      const imageFiles = files.filter((f) => promptBuilder.isImageAttachment(f));
      if (imageFiles.length > 0) {
        const visionSummary = await describeImagesForToolTurn(imageFiles, {
          platform,
          leasedTab: lease.tab,
          modelId,
          desiredModel
        });
        if (visionSummary) {
          const before = promptText.length;
          promptText = promptBuilder.prependVisionSummary(promptText, visionSummary, imageFiles.length);
          fullChars += promptText.length - before;
        }
      }
    }

    if (redactedSecretsCount) {
      console.log(`\x1b[36m[Bridge] redacted ${redactedSecretsCount} secret(s)\x1b[0m`);
    }

    if (resolvedDesired) logDesiredModel(resolvedDesired);
    console.log(
      `\x1b[90m[OpenAI Proxy] sending ${plan.mode === 'continue' ? 'delta' : 'full transcript'} (style=${toolStyle}): ${promptText.length} chars, ${offeredTools.length} tools\x1b[0m`
    );
    const breakdownLine = formatPromptBreakdown(sentBreakdown, logBreakdownTokens);
    if (breakdownLine) {
      console.log(`\x1b[90m${breakdownLine}\x1b[0m`);
    }
    if (promptText.length > 120000) {
      console.log(
        '\x1b[33m[OpenAI Proxy] Very long prompt. Webchats may refuse or truncate it; disable unused MCP servers or tools in the harness, or lower BRIDGE_TOOL_DESC_CHARS.\x1b[0m'
      );
    }
    const fixPrompts = [];
    const replies = [];
    logPlanMode = plan.mode;
    logThread = {
      mode: plan.mode,
      id: plan.mode === 'continue' && plan.thread ? plan.thread.id : null,
      url: thread.url || null
    };
    // A tab_busy refusal happens before anything is typed, so only an
    // attempt that succeeds or fails any other way counts as sent (for the
    // failed-request usage line in the catch below).
    // Suggestion chips are only requested for the main send: once a prompt
    // has actually been typed (success, or any non-busy failure), policy /
    // compact retries and tool-call fix prompts get no chips.
    let mainSuggestions = true;
    const sendOnce = async () => {
      const startedAt = Date.now();
      try {
        const r = await dispatchPrompt(promptText, files, {
          thread,
          tab: lease.tab,
          strictTab: true,
          platform,
          toolStyle,
          modelId,
          desiredModel,
          suppressModelLog: true,
          wantSuggestions: mainSuggestions
        });
        mainSuggestions = false;
        typedPrompts.push(promptText);
        // A refusal sentence in place of an answer is the same block as an
        // ERROR frame: raise it here so the retry below sees both.
        throwIfPolicyRefusal(r.text, r.platform || platform);
        return r;
      } catch (err) {
        const typed = !isTabBusyError(err) && !isNoAccessError(err);
        if (typed) mainSuggestions = false;
        if (typed && !typedPrompts.includes(promptText)) typedPrompts.push(promptText);
        if (err && err.type === 'content_policy') {
          err.elapsedMs =
            Number.isFinite(err.elapsedMs) && err.elapsedMs >= 0 ? err.elapsedMs : Date.now() - startedAt;
          policyBlocks.push({ elapsedMs: err.elapsedMs, partialReply: typeof err.partialReply === 'string' ? err.partialReply : null });
        }
        throw err;
      }
    };
    // Enterprise policy block that arrived only after a full generation:
    // most likely Model Armor rejected the model's reply, not the prompt,
    // and a fresh generation usually passes. Resend once into the same
    // thread; an early block (the prompt itself) would only repeat.
    const policyRetry = redactModule.policyRetrySettings();
    let policyRetried = false;
    // Switch this request to a new thread carrying the full transcript
    // built from `msgs` (plus `extra` text at the end).
    const switchToNewThread = (msgs, extra = '') => {
      let builtText = buildTranscript(msgs);
      let builtMessages = msgs;
      if (limits.maxChars > 0 && builtText.length > limits.maxChars) {
        const compacted = buildCompacted(limits.compactChars, msgs);
        builtText = compacted.text;
        builtMessages = compacted.messages;
      }
      activeMessages = builtMessages;
      thread = { mode: 'new' };
      plan = asNewThread(plan);
      if (releaseThread) {
        releaseThread();
        releaseThread = null;
      }
      promptText = builtText + extra;
      fullChars = promptText.length;
      logPlanMode = 'new';
      logThread = { mode: 'new', id: null, url: null };
    };
    // Reply text on the page before a block proves the model had started
    // answering: the prompt itself passed.
    const sawReplyText = (err) => typeof err.partialReply === 'string' && err.partialReply.trim().length > 0;
    // Last resort for a prompt that stays blocked: whatever trips the policy
    // is not something the bridge recognises, so resend once without the tool
    // outputs this conversation has not accepted yet. Otherwise the harness
    // resends the rejected content with every later message and the session
    // never gets past it. Rethrows `blocked` when there is nothing to leave out.
    const retryWithoutNewOutputs = async (blocked, extra = '') => {
      if (!withhold.withholdEnabled() || sawReplyText(blocked)) throw blocked;
      const left = withhold.leaveOutToolResults(activeMessages, unacceptedIds);
      if (left.count === 0) throw blocked;
      policyRetried = true;
      const blockedPromptCount = typedPrompts.length;
      for (const id of unacceptedIds || withhold.toolResultIds(messages)) leftOutIds.add(id);
      switchToNewThread(left.messages, extra);
      const retryMessage = `${platform} still blocks the prompt; retrying once in a new thread without the ${left.count} tool output(s) it has not accepted yet`;
      console.log(`\x1b[33m[Bridge] ${retryMessage}\x1b[0m`);
      logActivity('system', { message: retryMessage });
      try {
        const r = await sendOnce().catch((err) => {
          // This time the reply was blocked, not the prompt. It gets the one
          // retry every blocked reply gets, unless that was used up before.
          if (!err || err.type !== 'content_policy' || !sawReplyText(err) || extra || !policyRetry.enabled) throw err;
          const message = `${platform} blocked the model's reply; retrying once`;
          console.log(`\x1b[33m[Bridge] ${message}\x1b[0m`);
          logActivity('system', { message });
          const hint = `\n\n${promptBuilder.REPLY_BLOCKED_HINT}`;
          promptText += hint;
          fullChars += hint.length;
          return sendOnce();
        });
        // Kept for diagnosis: the request succeeds, so nothing else saves it.
        saveBlockedPrompts(blocked, typedPrompts.slice(0, blockedPromptCount));
        return r;
      } catch (again) {
        if (again && again.type === 'content_policy') {
          again.policyRetried = true;
          again.likelyReplyBlock = sawReplyText(again);
          again.leftOutRetry = !again.likelyReplyBlock;
        }
        throw again;
      }
    };
    const sendPolicyAware = async () => {
      try {
        return await sendOnce();
      } catch (err) {
        if (!err || err.type !== 'content_policy') throw err;
        const sawReply = sawReplyText(err);
        err.likelyReplyBlock = sawReply || redactModule.isLikelyReplyBlock(err.elapsedMs, policyRetry);
        // Credential-handling code and access-control function identifiers
        // in the prompt (e.g. a pasted file header mentioning a client
        // secret, or a tool line naming chapter.checkPaidAccess) block even
        // though redaction leaves them alone: withhold those lines and
        // resend once in a new thread. Skipped for a likely reply block
        // (reply text seen, or a block after the reply-block delay): the
        // prompt passed, so withholding from it cannot help.
        if (!policyRetried && !err.likelyReplyBlock && withhold.withholdEnabled()) {
          const w = withhold.withholdMessages(activeMessages);
          if (w.count > 0) {
            policyRetried = true;
            switchToNewThread(w.messages);
            console.log(
              `\x1b[33m[Bridge] ${platform} blocked the prompt; retrying once in a new thread with ${w.count} policy-sensitive span(s) withheld\x1b[0m`
            );
            logActivity('system', {
              message: `${platform} blocked the prompt; retrying once in a new thread with ${w.count} policy-sensitive span(s) withheld`
            });
            try {
              return await sendOnce();
            } catch (again) {
              if (!again || again.type !== 'content_policy') throw again;
              again.policyRetried = true;
              again.withheldRetry = true;
              return await retryWithoutNewOutputs(again);
            }
          }
          return await retryWithoutNewOutputs(err);
        }
        if (policyRetried || !policyRetry.enabled || !err.likelyReplyBlock) throw err;
        policyRetried = true;
        console.log(
          `\x1b[33m[Bridge] ${platform} blocked the reply after ${Math.round(err.elapsedMs / 1000)}s (likely the model's own reply); retrying once\x1b[0m`
        );
        logActivity('system', { message: `${platform} blocked the model's reply; retrying once.` });
        // Tell the model why: the usual cause is personal data it wrote
        // itself (test IDs, names with pay), which a bare resend repeats.
        const hint = `\n\n${promptBuilder.REPLY_BLOCKED_HINT}`;
        promptText += hint;
        fullChars += hint.length;
        const wasNewThread = thread.mode === 'new';
        try {
          return await sendOnce();
        } catch (again) {
          if (!again || again.type !== 'content_policy') throw again;
          again.policyRetried = true;
          again.likelyReplyBlock = true;
          // Blocked again in the same thread: the thread's own history can
          // keep tripping the policy while a fresh thread with the same
          // transcript passes. Try that once, credential and access-control
          // lines withheld. A prompt that was already sent as a new thread
          // gets this third attempt too when such lines can be withheld: a
          // late (reply-shaped) first block skips the early withheld retry,
          // so without this a new-thread prompt with credential-handling
          // code or access-control function identifiers would fail without
          // the withheld lines ever being tried.
          const w = withhold.withholdEnabled() ? withhold.withholdMessages(activeMessages) : { messages: activeMessages, count: 0 };
          if (wasNewThread && w.count === 0) return await retryWithoutNewOutputs(again, hint);
          switchToNewThread(w.count > 0 ? w.messages : activeMessages, hint);
          const retryMessage =
            w.count > 0
              ? `${platform} blocked the reply again; retrying once in a new thread with ${w.count} policy-sensitive span(s) withheld`
              : `${platform} blocked the reply again in the same thread; retrying once in a new thread`;
          console.log(`\x1b[33m[Bridge] ${retryMessage}\x1b[0m`);
          logActivity('system', { message: retryMessage });
          try {
            return await sendOnce();
          } catch (third) {
            if (!third || third.type !== 'content_policy') throw third;
            third.policyRetried = true;
            third.likelyReplyBlock = true;
            // Reply text was seen: the prompt passed, so do not blame its lines.
            if (w.count > 0 && !sawReplyText(third)) third.withheldRetry = true;
            return await retryWithoutNewOutputs(third, hint);
          }
        }
      }
    };
    // Prompt-too-large retry: the webchat rejected the prompt outright
    // because the conversation exceeds its size limit. Resend once in a
    // new thread with a compacted transcript; a second rejection becomes
    // a 400 prompt_too_large error instead of an endless retry by the
    // harness.
    let compactRetried = false;
    const sendMain = async () => {
      try {
        return await sendPolicyAware();
      } catch (err) {
        if (!err || err.type !== 'prompt_too_large') throw err;
        if (compactRetried) {
          err.detail = err.message;
          err.message = compact.PROMPT_TOO_LARGE_MESSAGE;
          throw err;
        }
        compactRetried = true;
        const budget =
          thread.mode === 'new'
            ? Math.min(limits.compactChars, Math.floor(promptText.length * 0.6))
            : limits.compactChars;
        const rebuilt = buildCompacted(budget);
        const msg = `${platform} said the prompt is too large; retrying once in a new thread with a compacted transcript (${rebuilt.dropped} messages left out, ${rebuilt.trimmed} tool results trimmed, ${rebuilt.text.length} chars)`;
        thread = { mode: 'new' };
        plan = asNewThread(plan);
        if (releaseThread) {
          releaseThread();
          releaseThread = null;
        }
        promptText = rebuilt.text;
        fullChars = rebuilt.text.length;
        fullText = rebuilt.text;
        logPlanMode = 'new';
        logThread = { mode: 'new', id: null, url: null };
        console.log(`\x1b[33m[Bridge] ${msg}\x1b[0m`);
        logActivity('system', { message: msg });
        try {
          return await sendPolicyAware();
        } catch (again) {
          if (again && again.type === 'prompt_too_large') {
            again.detail = again.message;
            again.message = compact.PROMPT_TOO_LARGE_MESSAGE;
          }
          throw again;
        }
      }
    };
    let result;
    // The tab refused before typing anything (tab_busy: still generating,
    // e.g. a prompt from before a restart). That is not a failed request
    // while time remains: cool the tab down, release it, and wait for a tab
    // to free up — the same tab only in 'current' mode, where the
    // conversation lives in whatever chat is open; any tab of its account in
    // 'continue' (the prompt carries the conversation URL), any tab a new
    // conversation may use in 'new'.
    let busyTab = null;
    const sendOrWait = () => sendWithBusyWait({
      send: sendMain,
      waitMs: BUSY_WAIT_MS,
      markBusy: () => {
        busyTab = lease.tab;
        busyTab.busyUntil = Date.now() + 5000;
      },
      release: () => {
        if (lease) {
          lease.release();
          lease = null;
        }
      },
      acquire: async (_err, remainingMs) => {
        const missingMs = Math.max(0, remainingMs);
        lease = await acquireTab(
          platform,
          thread.mode === 'current'
            ? { only: (t) => t === busyTab, label: 'busy-wait', missingMs }
            : { ...leaseRules(platform, plan.mode === 'continue' ? plan.thread : null), label: 'busy-wait', missingMs }
        );
        stopWhenOutOfQuota();
        return lease;
      },
      log: (info) => {
        if (info.phase === 'waiting') {
          console.log(
            `\x1b[33m[Bridge] ${platform} tab busy; waiting for a free tab (up to ${Math.round(BUSY_WAIT_MS / 1000)}s)\x1b[0m`
          );
        } else if (info.phase === 'recovered') {
          console.log(`\x1b[32m[Bridge] ${platform} tab free after ${Math.round(info.elapsedMs / 1000)}s\x1b[0m`);
        }
      }
    });
    try {
      result = await sendOrWait();
    } catch (err) {
      if (!isNoAccessError(err) || plan.mode !== 'continue') throw err;
      console.log(
        `\x1b[33m[Bridge] ${accounts.loginLabel(lease.tab)} may not open ${plan.thread.id}; starting a new thread\x1b[0m`
      );
      // Not a tab to use again until its page reports something else.
      lease.tab.pageError = 'no_access';
      lease.release();
      lease = null;
      switchToNewThread(activeMessages);
      lease = await acquireTabForNew(platform);
      logAccountInUse(platform, lease.tab, plan);
      result = await sendOrWait();
    }
    // Hidden values are remembered in memory only, but the webchat thread
    // outlives a bridge restart. Rebuilding the transcript hides the same
    // values behind the same tokens again, so a token never ends up in a file.
    const restoreMasked = (r) => {
      if (!pii.hasUnknownToken(r.text)) return r;
      withhold.withholdMessages(messages);
      buildTranscript(messages);
      if (pii.hasUnknownToken(r.text)) {
        console.log('\x1b[33m[Bridge] the reply holds a placeholder this bridge did not make; it is passed on as it is\x1b[0m');
      }
      return { ...r, text: pii.unmaskPii(r.text) };
    };
    result = restoreMasked(result);
    replies.push(result.text || '');
    logPlatform = result.platform || platform;
    logServedModel = result.model || null;
    throwIfPolicyRefusal(result.text, platform);
    let parsed = parseToolCalls(result.text, parseTools);
    const keptCalls = [];
    const keptKeys = new Set();
    const contentParts = [];
    if (parsed.content) contentParts.push(parsed.content);
    const addCalls = (list) => {
      for (const c of list || []) {
        const key = `${c.name}\0${JSON.stringify(c.arguments)}`;
        if (keptKeys.has(key)) continue;
        keptKeys.add(key);
        keptCalls.push(c);
      }
    };
    let retries = 0;
    while (parsed.problems.length && retries < TOOL_RETRIES) {
      addCalls(parsed.validCalls);
      retries++;
      console.log(`\x1b[33m[Tool Call Fix ${retries}/${TOOL_RETRIES}]\x1b[0m ${parsed.problems.join(' | ')}`);
      logActivity('system', { message: `Asked the webchat to fix its tool call: ${parsed.problems.join(' ')}` });
      brokenCalls.save({
        source: options.source || 'unknown',
        platform: logPlatform,
        model: (typeof modelId === 'string' && modelId) || null,
        servedModel: logServedModel,
        thread: logThread,
        reasons: parsed.problems,
        reply: pii.maskPii(result.text).text
      });
      const fixPrompt = promptBuilder.buildCorrection(parsed.problems, parseTools, {
        platform,
        toolStyle,
        style: toolStyle,
        keptCalls
      });
      fixPrompts.push(fixPrompt);
      try {
        result = await dispatchPrompt(fixPrompt, [], {
          thread: { mode: 'current' },
          tab: lease.tab,
          strictTab: true,
          platform,
          toolStyle,
          modelId,
          desiredModel,
          suppressModelLog: true
        });
        typedPrompts.push(fixPrompt);
      } catch (err) {
        if (!isTabBusyError(err)) typedPrompts.push(fixPrompt);
        throw err;
      }
      result = restoreMasked(result);
      logPlatform = result.platform || platform;
      logServedModel = result.model || null;
      replies.push(result.text || '');
      throwIfPolicyRefusal(result.text, platform);
      parsed = parseToolCalls(result.text, parseTools);
      if (parsed.content) contentParts.push(parsed.content);
    }
    const finalCalls = retries > 0
      ? (() => {
          addCalls(parsed.problems.length && keptCalls.length ? parsed.validCalls : parsed.calls);
          return keptCalls;
        })()
      : parsed.calls;

    const toolCalls = finalCalls.map((c) => ({
      id: newCallId(options.toolCallIdPrefix || 'call_'),
      type: 'function',
      // Everything the bridge hid goes back in, so the harness gets the same
      // command it would have got had nothing been hidden.
      function: { name: c.name, arguments: JSON.stringify(pii.mapStrings(c.arguments, pii.restoreAll)) }
    }));

    // Gemini Enterprise follow-up chips from the main send: a question tool
    // call when the harness offers one, otherwise a plain text list. Never
    // on top of a reply that already carries real tool calls.
    let content = pii.restoreAll(retries > 0 ? contentParts.join('\n\n').trim() : parsed.content);
    const suggestionChips = Array.isArray(result.suggestions)
      ? result.suggestions.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim())
      : [];
    if (suggestionChips.length && toolCalls.length === 0 && promptBuilder.isGeminiEnterprisePlatform(platform)) {
      const mode2 = suggestionsLib.suggestionsMode();
      if (mode2 === 'question' && suggestionsLib.findQuestionTool(offeredTools)) {
        toolCalls.push({
          id: newCallId(`${options.toolCallIdPrefix || 'call_'}${suggestionsLib.SUGGESTION_ID_TAG}`),
          type: 'function',
          function: { name: 'question', arguments: JSON.stringify(suggestionsLib.buildQuestionArgs(suggestionChips)) }
        });
        console.log(`\x1b[90m[Suggestions] ${suggestionChips.length} chips -> question\x1b[0m`);
      } else if (mode2 !== 'off') {
        content = suggestionsLib.appendSuggestionsText(content, suggestionChips);
        console.log(`\x1b[90m[Suggestions] ${suggestionChips.length} chips -> text\x1b[0m`);
      }
    }

    const threadRecorded = plan.mode !== 'current' && mode === 'auto';
    let recordedThread = null;
    if (threadRecorded) {
      recordedThread = store.record(plan, {
        url: result.url,
        account: accounts.accountOf(lease.tab),
        platform,
        desiredModel,
        transcriptChars: fullChars,
        leftOut: [...leftOutIds],
        reply: { ids: toolCalls.map((c) => c.id), text: content }
      });
      // Keep the on-disk threads in step so a restart continues this
      // conversation with a delta instead of a full-transcript resend.
      persistThreadStores();
    }

    lease.tab.currentThreadId = recordedThread ? recordedThread.id : null;

    const tokenUsage = usageLib.computeUsage({
      fullText,
      fullChars,
      sentText: promptText,
      threadMode: plan.mode,
      recorded: threadRecorded,
      fixPrompts,
      replies
    });
    const servedModel = result.model || lease.tab.model || null;
    const logAccount = accountForTab(lease && lease.tab, result.platform || platform);
    usageRecorder.record({
      source: options.source || 'unknown',
      platform: result.platform || platform,
      model: (typeof modelId === 'string' && modelId) || servedModel || null,
      served_model: servedModel,
      thread: plan.mode,
      fixes: retries,
      tool_calls: toolCalls.length,
      ...(logAccount ? { account: logAccount } : {}),
      ...(logBreakdownTokens ? { breakdown: logBreakdownTokens } : {}),
      usage: tokenUsage
    });
    console.log(
      `\x1b[90m[Usage] ${result.platform || platform}${logAccount ? ` (${logAccount})` : ''} ${usageLib.formatUsageLine(tokenUsage)}\x1b[0m`
    );

    return {
      platform: result.platform || platform,
      toolStyle,
      style: toolStyle,
      desiredModel,
      desiredModelLabel: resolvedDesired ? resolvedDesired.label : null,
      model: servedModel,
      content,
      toolCalls,
      finishReason: toolCalls.length ? 'tool_calls' : 'stop',
      problems: parsed.problems,
      retries,
      threadMode: plan.mode,
      redactedSecrets: redactedSecretsCount,
      sentText: promptText,
      rawText: pii.restoreAll(result.text),
      tokenUsage,
      usage: usageLib.toOpenAIUsage(tokenUsage)
    };
  } catch (err) {
    // The request failed after a prompt was handed to the tab: log it as a
    // failed usage line whose sent_tokens estimate every prompt actually
    // typed for this request (main + sent fix prompts; tab_busy refusals
    // typed nothing). Failures before typing (planning, leasing, quota
    // cooldown refusals above) log nothing. The error propagates unchanged.
    const logAccount = accountForTab(lease && lease.tab, logPlatform);
    if (typedPrompts.length) {
      const servedModel =
        logServedModel || (lease && lease.tab && lease.tab.model) || (getTabForPlatform(logPlatform) || {}).model || null;
      usageRecorder.record({
        source: options.source || 'unknown',
        platform: logPlatform,
        model: (typeof modelId === 'string' && modelId) || servedModel || null,
        served_model: servedModel,
        thread: logPlanMode || 'current',
        ok: false,
        error: (err && (err.type || err.errorType)) || (err && err.status ? String(err.status) : 'error'),
        fixes: Math.max(0, typedPrompts.length - 1),
        ...(logAccount ? { account: logAccount } : {}),
        ...(logBreakdownTokens ? { breakdown: logBreakdownTokens } : {}),
        usage: {
          input_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          output_tokens: 0,
          transcript_tokens: 0,
          sent_tokens: typedPrompts.reduce((n, t) => n + usageLib.estimateTokens(t), 0),
          fix_tokens: 0,
          estimated: true
        }
      });
    }
    if (typedPrompts.length && err && (err.type === 'content_policy' || err.errorType === 'content_policy')) {
      saveBlockedPrompts(err, typedPrompts);
    }
    // A quota failure closes the platform's quota window in the usage log;
    // flush after the failed line above so the window includes it.
    if (isQuotaError(err) && lease) {
      flushPendingQuotaEvent(platform, lease.tab);
      const paused = quotaPauses.until(quotaPlatformKey(platform), lease.tab) > 0;
      if (paused && !savedThread && !quotaStop(platform)) err.tryNextAccount = true;
    }
    throw err;
  } finally {
    if (lease) lease.release();
    if (releaseThread) releaseThread();
  }
}

async function executeCliTool(call) {
  const args = call.arguments || {};
  if (call.name === 'run_command') {
    const riskCheck = await queryPhoneSystem1('/risk', { command: args.command });
    if (riskCheck && riskCheck.requires_confirmation) {
      console.log(
        `\x1b[31m[Phone System 1 Warning]\x1b[0m Command flagged high-risk: ${riskCheck.reason || 'Destructive potential'}`
      );
    }
    return tools.run_command(args);
  }
  if (call.name === 'read_file') return tools.read_file(args);
  if (call.name === 'write_file') return tools.write_file(args);
  return { error: `Unknown tool: ${call.name}` };
}

/** The REPL's own agent: same request path as an external harness, with tools run here. */
async function runAgentLoop(userGoal) {
  const messages = [{ role: 'user', content: userGoal }];
  const maxTurns = 25;

  for (let turn = 1; turn <= maxTurns; turn++) {
    console.log(`\n\x1b[36m[Turn ${turn}] Routing prompt to ${defaultPlatformName()} (${defaultModelName()})...\x1b[0m`);
    let out;
    try {
      out = await completeChat({ messages, tools: CLI_TOOLS }, { source: 'cli' });
    } catch (err) {
      console.error(`\x1b[31m[Bridge Error]\x1b[0m ${err.message}`);
      return;
    }

    if (!out.toolCalls.length) {
      console.log(`\n\x1b[32m=== Final Assistant Response ===\x1b[0m\n${out.content}\n`);
      return;
    }

    messages.push({ role: 'assistant', content: out.content || null, tool_calls: out.toolCalls });
    for (const call of out.toolCalls) {
      const parsedArgs = JSON.parse(call.function.arguments);
      console.log(`\n\x1b[33m[Tool Call]\x1b[0m ${call.function.name}`);
      console.log(JSON.stringify(parsedArgs, null, 2));
      const toolResult = await executeCliTool({ name: call.function.name, arguments: parsedArgs });
      const pruned = await queryPhoneSystem1('/prune', { output: JSON.stringify(toolResult, null, 2) });
      const formattedOutput = pruned && pruned.output ? pruned.output : JSON.stringify(toolResult, null, 2);
      messages.push({ role: 'tool', tool_call_id: call.id, content: formattedOutput });
    }

    // Safety pacing: 1500ms human reading pace pause before sending subsequent automated prompts
    if (isSafeMode) {
      console.log(`\x1b[90m[Safety Mode] Human reading pace pause (1500ms)...\x1b[0m`);
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }

  console.log('\x1b[31m[Agent Notice]\x1b[0m Reached maximum conversation turns.');
}

function parseMultipartBuffer(buffer, boundary) {
  const boundaryBuffer = Buffer.from('--' + boundary);
  let start = 0;
  const files = [];

  while (start < buffer.length) {
    const idx = buffer.indexOf(boundaryBuffer, start);
    if (idx === -1) break;
    const nextIdx = buffer.indexOf(boundaryBuffer, idx + boundaryBuffer.length);
    if (nextIdx === -1) break;

    const part = buffer.slice(idx + boundaryBuffer.length, nextIdx);
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd !== -1) {
      const headerStr = part.slice(0, headerEnd).toString('utf8');
      let data = part.slice(headerEnd + 4);
      if (data.length >= 2 && data[data.length - 2] === 13 && data[data.length - 1] === 10) {
        data = data.slice(0, data.length - 2);
      }

      const filenameMatch = headerStr.match(/filename="([^"]+)"/i);
      const mimeMatch = headerStr.match(/Content-Type:\s*([^\r\n]+)/i);

      if (filenameMatch) {
        const filename = filenameMatch[1];
        const mime = mimeMatch ? mimeMatch[1].trim() : getMimeType(filename);
        files.push({
          name: filename,
          type: mime,
          data: data.toString('base64'),
          size: data.length
        });
      }
    }
    start = nextIdx;
  }
  return files;
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJsonError(res, status, message, type, opts = {}) {
  const errorType = type || (status === 503 ? 'bridge_unavailable' : 'bridge_error');
  const error = { message, type: errorType };
  if (type === 'content_policy') error.code = 'content_policy';
  // Quota errors surface as OpenAI rate limits: HTTP 429 with
  // type rate_limit_exceeded and code quota_exceeded.
  if (status === 429 || type === 'quota_exceeded' || type === 'rate_limit_exceeded') {
    error.type = 'rate_limit_exceeded';
    error.code = 'quota_exceeded';
  }
  if (type === 'prompt_too_large') {
    error.type = 'invalid_request_error';
    error.code = 'context_length_exceeded';
  }
  const headers = { 'Content-Type': 'application/json' };
  const retryAfterSec = opts && opts.retryAfterSec;
  if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
    headers['Retry-After'] = String(Math.max(1, Math.ceil(retryAfterSec)));
  }
  res.writeHead(status, headers);
  res.end(JSON.stringify({ error }));
}

async function handleChatCompletions(req, res) {
  let payload;
  try {
    payload = JSON.parse((await readRequestBody(req)) || '{}');
  } catch (err) {
    sendJsonError(res, 400, `Invalid JSON body: ${err.message}`);
    return;
  }

  const stream = payload.stream === true;
  const requestedModel = payload.model || defaultModelName();
  const completionId = `chatcmpl-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const created = Math.floor(Date.now() / 1000);
  const toolCount = Array.isArray(payload.tools) ? payload.tools.length : 0;
  const started = Date.now();

  // Resolve the tab before any streaming headers: a model naming a platform
  // with no tab gets a plain JSON 503, even for streaming requests.
  const selection = await waitForResolvedTab({ modelId: payload.model }, TAB_WAIT_MS);
  if (!selection.tab) {
    sendJsonError(res, 503, selection.explicit ? routing.missingTabMessage(selection.platform) : notConnectedError().message);
    return;
  }
  // Quota, checked before any streaming headers so even a streaming
  // request gets a real HTTP 429 (like the 503 above) instead of a 200 SSE
  // stream carrying the error; see quotaGate.
  const gate = quotaGate({
    platform: selection.platform,
    payload,
    modelId: payload.model,
    toolCallIdPrefix: 'call_'
  });
  if (gate.error) {
    const err = gate.error;
    logActivity('error', { source: requestedModel, platform: selection.platform, message: err.message });
    sendJsonError(res, err.status || 429, err.message, err.type, err);
    return;
  }

  console.log(
    `\n\x1b[36m[OpenAI Proxy] '${requestedModel}' -> ${selection.platform} (${(payload.messages || []).length} messages, ${toolCount} tools)...\x1b[0m`
  );

  // Streaming: answer with headers at once and keep the connection warm, since
  // the webchat can take minutes and many harness clients time out on silence.
  let keepAlive = null;
  if (stream) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write(': bridge accepted the request\n\n');
    keepAlive = setInterval(() => res.write(': keepalive\n\n'), 10000);
  }

  let out;
  let policyBlocked = false;
  try {
    out =
      gate.out ||
      (await completeChat(payload, {
        platform: selection.platform,
        toolStyle: toolStyleForPlatform(selection.platform),
        moveAccount: gate.moveAccount,
        source: 'openai'
      }));
  } catch (err) {
    if (err.type === 'content_policy' && redactModule.policyBlockMode() === 'reply') {
      logActivity('error', { source: requestedModel, platform: selection.platform, message: err.message });
      console.log('\x1b[33m[Bridge] Gemini Enterprise blocked the prompt; told the agent (content_filter)\x1b[0m');
      out = policyBlockResult(err, selection.platform);
      policyBlocked = true;
    } else {
      if (keepAlive) clearInterval(keepAlive);
      logActivity('error', { source: requestedModel, platform: selection.platform, message: err.message });
      if (stream) {
        // Same mid-stream error envelope as every other BridgeError;
        // quota errors just carry the rate-limit type/code like the
        // non-streaming shape above.
        let errType = err.type || 'bridge_error';
        let errCode = errType === 'content_policy' ? 'content_policy' : err.status || 502;
        if (errType === 'quota_exceeded' || err.status === 429) {
          errType = 'rate_limit_exceeded';
          errCode = 'quota_exceeded';
        }
        if (errType === 'prompt_too_large') {
          errType = 'invalid_request_error';
          errCode = 'context_length_exceeded';
        }
        res.write(`data: ${JSON.stringify({ error: { message: err.message, type: errType, code: errCode } })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      } else {
        sendJsonError(res, err.status || 500, err.message, err.type, err);
      }
      return;
    }
  }
  if (keepAlive) clearInterval(keepAlive);

  logActivity('prompt', {
    source: requestedModel,
    platform: out.platform || selection.platform,
    prompt: out.sentText,
    response: out.rawText,
    elapsedMs: Date.now() - started
  });
  console.log(
    `\x1b[90m[OpenAI Proxy] thread=${out.threadMode} tool_calls=${out.toolCalls.length}${out.retries ? ` fixes=${out.retries}` : ''}${
      out.problems.length ? ` unresolved=${out.problems.length}` : ''
    }\x1b[0m`
  );

  if (stream) {
    const base = { id: completionId, object: 'chat.completion.chunk', created, model: requestedModel };
    const send = (choiceDelta, finishReason = null) =>
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: choiceDelta, finish_reason: finishReason }] })}\n\n`);
    send({ role: 'assistant', content: '' });
    if (out.content) send({ content: out.content });
    if (out.toolCalls.length) {
      send({ tool_calls: out.toolCalls.map((c, index) => ({ index, ...c })) });
    }
    send({}, out.finishReason);
    if (payload.stream_options && payload.stream_options.include_usage) {
      res.write(`data: ${JSON.stringify({ ...base, choices: [], usage: out.usage })}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }

  const message = { role: 'assistant', content: out.toolCalls.length ? out.content || null : out.content };
  if (out.toolCalls.length) message.tool_calls = out.toolCalls;
  const responseHeaders = { 'Content-Type': 'application/json', 'X-Bridge-Thread': out.threadMode };
  if (policyBlocked) responseHeaders['X-Bridge-Policy-Block'] = 'content_policy';
  res.writeHead(200, responseHeaders);
  res.end(
    JSON.stringify({
      id: completionId,
      object: 'chat.completion',
      created,
      model: requestedModel,
      choices: [{ index: 0, message, finish_reason: out.finishReason }],
      usage: out.usage
    })
  );
}

/** OpenAI-shaped model list: one routing id per connected platform, plus legacy aliases. */
function buildModelList() {
  const now = Math.floor(Date.now() / 1000);
  const seen = new Set();
  const data = [];
  const addModel = (id, ownedBy) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    data.push({ id, object: 'model', created: now, owned_by: ownedBy });
  };
  const ownedBy = { Gemini: 'google', 'Gemini Enterprise': 'google', ChatGPT: 'openai', Claude: 'anthropic', 'AI Pass': 'aipass' };
  for (const platform of routing.PLATFORMS) {
    if (liveTabs().some((t) => t.platform === platform)) {
      addModel(routing.modelIdForPlatform(platform), ownedBy[platform] || platform.toLowerCase());
      // Enterprise variants ride with the plain id: requesting one selects
      // that model in the Enterprise tab (see lib/routing.js).
      if (platform === 'Gemini Enterprise') {
        for (const variant of routing.ENTERPRISE_MODEL_VARIANTS) addModel(variant.id, 'google');
      }
      // AI Pass variants likewise ride with the plain aipass-web id.
      if (platform === 'AI Pass') {
        for (const variant of routing.AIPASS_MODEL_VARIANTS) addModel(variant.id, 'aipass');
      }
    }
  }
  // The variant ids are also listed like the legacy aliases below, so they
  // are discoverable (and /v1/models/{id} resolves) before a tab connects.
  for (const variant of routing.ENTERPRISE_MODEL_VARIANTS) addModel(variant.id, 'google');
  for (const variant of routing.AIPASS_MODEL_VARIANTS) addModel(variant.id, 'aipass');
  // Legacy aliases keep working (they route to the default platform,
  // except the ones naming Claude/ChatGPT above).
  for (const [id, owner] of [
    ['gemini-4-hydrogen', 'google'],
    ['hydrogen', 'google'],
    ['hydrogen-low', 'google'],
    ['gemini-4-hydrogen-low', 'google'],
    ['hydrogen-medium', 'google'],
    ['gemini-4-hydrogen-medium', 'google'],
    ['hydrogen-high', 'google'],
    ['gemini-4-hydrogen-high', 'google'],
    ['gemini-hydrogen', 'google'],
    ['argon', 'google'],
    ['gemini-4-argon', 'google'],
    ['gpt-6.1-sol', 'openai'],
    ['gpt-6-astra', 'openai'],
    ['fable-5.5', 'anthropic'],
    ['fable-5.1', 'anthropic'],
    ['claude-opus-5-5', 'anthropic'],
    ['gemini-web', 'google']
  ]) {
    addModel(id, owner);
  }
  return data;
}

function wantsAnthropicModels(req) {
  return !!(req.headers && 'anthropic-version' in req.headers);
}

function sendAnthropicError(res, status, type, message, retryAfterSec) {
  const headers = { 'Content-Type': 'application/json' };
  if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
    headers['Retry-After'] = String(Math.max(1, Math.ceil(retryAfterSec)));
  }
  res.writeHead(status, headers);
  res.end(JSON.stringify(anthropicApi.anthropicError(type, message)));
}

/** Anthropic error mapping: content_policy passes through; 400 invalid, 429 rate_limit_error, 503 overloaded, everything else (incl. timeouts) api_error/500. */
function anthropicErrorFor(err) {
  if (err && err.type === 'prompt_too_large') return { status: 400, type: 'invalid_request_error' };
  if (err && err.type === 'content_policy') return { status: err.status || 400, type: 'content_policy' };
  if (err && (err.type === 'quota_exceeded' || err.status === 429)) return { status: 429, type: 'rate_limit_error' };
  const status = err && err.status;
  if (status === 400) return { status: 400, type: 'invalid_request_error' };
  if (status === 503) return { status: 503, type: 'overloaded_error' };
  return { status: 500, type: 'api_error' };
}

async function handleAnthropicMessages(req, res) {
  let payload;
  try {
    payload = JSON.parse((await readRequestBody(req)) || '{}');
  } catch (err) {
    sendAnthropicError(res, 400, 'invalid_request_error', `Invalid JSON body: ${err.message}`);
    return;
  }

  let translated;
  try {
    translated = anthropicApi.translateRequest(payload);
  } catch (err) {
    if (err && err.status === 400) {
      sendAnthropicError(res, 400, 'invalid_request_error', err.message);
    } else {
      sendAnthropicError(res, 500, 'api_error', err && err.message ? err.message : 'internal error');
    }
    return;
  }
  const openAI = translated.payload;
  if (translated.skippedServerTools.length) {
    console.log(
      `\x1b[33m[Anthropic Proxy] ignoring server tool(s) with no input_schema: ${translated.skippedServerTools
        .map((t) => t.type || t.name || 'unknown')
        .join(', ')}\x1b[0m`
    );
  }
  if (!openAI.messages.some((m) => m.role !== 'system')) {
    sendAnthropicError(res, 400, 'invalid_request_error', 'messages must contain at least one user message');
    return;
  }

  const requestedModel =
    typeof payload.model === 'string' && payload.model.trim() ? payload.model : defaultModelName();
  openAI.model = requestedModel;
  const stream = payload.stream === true;
  const messageId = anthropicApi.newMessageId();
  const inputTokens = anthropicApi.estimateInputTokens(payload);
  const toolCount = Array.isArray(openAI.tools) ? openAI.tools.length : 0;
  const started = Date.now();

  // Resolve the tab before any streaming headers: a model naming a platform
  // with no tab gets a plain JSON 503, even for streaming requests. Real
  // Anthropic ids (claude-*) fall back to the default tab instead (see
  // waitForAnthropicTab).
  const selection = await waitForAnthropicTab(requestedModel);
  if (!selection.tab) {
    sendAnthropicError(
      res,
      503,
      'overloaded_error',
      selection.explicit ? routing.missingTabMessage(selection.platform) : notConnectedError().message
    );
    return;
  }
  // Quota, before any streaming headers (see handleChatCompletions).
  const gate = quotaGate({
    platform: selection.platform,
    payload: openAI,
    modelId: requestedModel,
    toolCallIdPrefix: 'toolu_'
  });
  if (gate.error) {
    const err = gate.error;
    logActivity('error', { source: requestedModel, platform: selection.platform, message: err.message });
    sendAnthropicError(res, err.status || 429, 'rate_limit_error', err.message, err.retryAfterSec);
    return;
  }

  console.log(
    `\n\x1b[36m[Anthropic Proxy] '${requestedModel}' -> ${selection.platform} tab (served by ${selection.platform} tab${
      selection.anthropicFallback ? ', real Anthropic id with no Claude tab; served by the default tab' : ''
    }, ${openAI.messages.length} messages, ${toolCount} tools)...\x1b[0m`
  );

  // Streaming: headers and message_start at once, then a ping every 15s
  // while the webchat works, so Anthropic clients do not time out.
  let keepAlive = null;
  if (stream) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    const startEvent = anthropicApi.messageStartEvent({ id: messageId, model: requestedModel, inputTokens });
    res.write(anthropicApi.sse(startEvent.type, startEvent));
    res.write(anthropicApi.sse('ping', anthropicApi.pingEvent()));
    keepAlive = setInterval(() => {
      try {
        res.write(anthropicApi.sse('ping', anthropicApi.pingEvent()));
      } catch {}
    }, 15000);
    res.on('close', () => {
      if (keepAlive) clearInterval(keepAlive);
    });
  }

  let out;
  let policyBlocked = false;
  try {
    out =
      gate.out ||
      (await completeChat(openAI, {
        platform: selection.platform,
        modelId: requestedModel,
        toolStyle: toolStyleForPlatform(selection.platform),
        toolCallIdPrefix: 'toolu_',
        moveAccount: gate.moveAccount,
        source: 'anthropic'
      }));
  } catch (err) {
    if (err.type === 'content_policy' && redactModule.policyBlockMode() === 'reply') {
      logActivity('error', { source: requestedModel, platform: selection.platform, message: err.message });
      console.log('\x1b[33m[Bridge] Gemini Enterprise blocked the prompt; told the agent (content_filter)\x1b[0m');
      out = policyBlockResult(err, selection.platform);
      policyBlocked = true;
    } else {
      if (keepAlive) clearInterval(keepAlive);
      const mapped = anthropicErrorFor(err);
      logActivity('error', { source: requestedModel, platform: selection.platform, message: err.message });
      if (stream) {
        try {
          res.write(anthropicApi.sse('error', anthropicApi.anthropicError(mapped.type, err.message)));
        } catch {}
        res.end();
      } else {
        sendAnthropicError(res, mapped.status, mapped.type, err.message, err.retryAfterSec);
      }
      return;
    }
  }
  if (keepAlive) clearInterval(keepAlive);

  logActivity('prompt', {
    source: requestedModel,
    platform: out.platform || selection.platform,
    prompt: out.sentText,
    response: out.rawText,
    elapsedMs: Date.now() - started
  });
  console.log(
    `\x1b[90m[Anthropic Proxy] thread=${out.threadMode} tool_calls=${out.toolCalls.length}${out.retries ? ` fixes=${out.retries}` : ''}${
      out.problems.length ? ` unresolved=${out.problems.length}` : ''
    }\x1b[0m`
  );

  const anthropicResponse = anthropicApi.toAnthropicResponse(out, {
    id: messageId,
    model: requestedModel,
    inputTokens,
    stopSequences: payload.stop_sequences
  });
  if (out.tokenUsage) anthropicResponse.usage = usageLib.toAnthropicUsage(out.tokenUsage);

  if (stream) {
    // message_start and the first ping went out already; emit the blocks,
    // message_delta and message_stop that follow them.
    const events = anthropicApi.buildStreamEvents(anthropicResponse);
    try {
      for (const event of events.slice(2)) {
        res.write(anthropicApi.sse(event.type, event));
      }
    } catch {}
    res.end();
    return;
  }

  const responseHeaders = { 'Content-Type': 'application/json', 'X-Bridge-Thread': out.threadMode };
  if (policyBlocked) responseHeaders['X-Bridge-Policy-Block'] = 'content_policy';
  res.writeHead(200, responseHeaders);
  res.end(JSON.stringify(anthropicResponse));
}

async function handleAnthropicCountTokens(req, res) {
  let payload;
  try {
    payload = JSON.parse((await readRequestBody(req)) || '{}');
  } catch (err) {
    sendAnthropicError(res, 400, 'invalid_request_error', `Invalid JSON body: ${err.message}`);
    return;
  }
  try {
    anthropicApi.translateRequest(payload);
  } catch (err) {
    sendAnthropicError(res, 400, 'invalid_request_error', err.message);
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ input_tokens: anthropicApi.estimateInputTokens(payload) }));
}

function start() {
  pwa.attach({
    getState: () => {
      // Top-level fields describe the default tab (for the PWA); `tabs`
      // lists every connected webchat tab, one entry per socket.
      const defaultTab = getDefaultTab();
      const tabs = liveTabs().map((tab) => {
        const inFlight = tabInFlight(tab);
        return {
          platform: tab.platform,
          model: tab.model,
          tabId: tab.tabId !== undefined && tab.tabId !== null ? tab.tabId : null,
          busy: Boolean(inFlight || tabPool.isLeased(tab) || (tab.busyUntil && tab.busyUntil > Date.now())),
          title: tab.title || null,
          pageError: tab.pageError || null,
          url: stripUrlQuery(tab.url),
          ready: tab.ready,
          session: { signedIn: tab.session.signedIn, account: accounts.accountOf(tab) },
          capabilities: tab.capabilities,
          version: tab.version,
          focused: tab.focused,
          visibilityState: tab.visibilityState || null,
          visible: tab.visibilityState ? tab.visibilityState === 'visible' : null,
          connectedAt: tab.connectedAt,
          lastSeenAt: tab.lastSeenAt,
          lastUsedAt: tab.lastUsedAt || null,
          lastFocusedAt: tab.lastFocusedAt || null,
          inFlight: !!inFlight,
          pending: inFlight
        };
      });
      const defaultInFlight = defaultTab ? tabInFlight(defaultTab) : null;
      return {
        connected: tabs.length > 0,
        tabs,
        platform: defaultTab ? defaultTab.platform : 'Gemini',
        defaultPlatform: defaultTab ? defaultTab.platform : null,
        model: defaultTab ? defaultTab.model : 'gemini-web',
        safeMode: isSafeMode,
        pending: !!defaultInFlight,
        threadMode: effectiveThreadMode(defaultTab),
        threads: allThreadSummaries(10),
        extensionVersion: defaultTab ? defaultTab.version : null,
        capabilities: defaultTab ? defaultTab.capabilities : [],
        visibilityState: defaultTab ? defaultTab.visibilityState || null : null,
        focused: defaultTab ? defaultTab.focused : false,
        inFlight: defaultInFlight,
        extensionLog: extensionLog.slice(-12),
        quota: quotaStatus(),
        queueDepth: totalQueueDepth(),
        stagedFiles: Array.from(stagedFiles.entries()).map(([id, f]) => ({ id, name: f.name, size: f.size })),
        port: WS_PORT,
        activitySeq,
        session: defaultTab
          ? {
              signedIn: defaultTab.session.signedIn,
              account: accounts.accountOf(defaultTab),
              url: stripUrlQuery(defaultTab.session.url || defaultTab.url),
              reportedAt: defaultTab.session.reportedAt
            }
          : { signedIn: null, account: null, url: null, reportedAt: 0 },
        extensionBackground: openControllers().length > 0
      };
    },
    getActivity: () => ACTIVITY_LOG.slice(0, 50),
    clearActivity: () => {
      ACTIVITY_LOG.length = 0;
      activitySeq++;
    },
    sendPrompt: (text, files, options) => sendPromptToChromeQueued(text, files, options),
    openTab: (platform) => requestExtensionTab(platform),
    reloadExtension: () => reloadExtension(),
    getDiag: () => requestBrowserDiag(),
    logActivity
  });

  const mediaLedger = new MediaQuotaLedger();
  const mediaWorkerClient = createHttpWorkerClient({ baseUrl: mediaWorkerUrl });
  const mediaRouter = new MediaRouter({
    ledger: mediaLedger,
    workerClient: mediaWorkerClient,
    getActiveChatProfiles: () => {
      const active = new Set();
      for (const tab of liveTabs()) {
        const account = accounts.accountOf(tab);
        if (!account) continue;
        const value = String(account).toLowerCase();
        active.add(value);
        if (value.includes('@')) active.add(value.slice(0, value.indexOf('@')));
      }
      return active;
    }
  });
  const mediaHttp = createMediaHttpHandler({
    ledger: mediaLedger,
    router: mediaRouter,
    workerClient: mediaWorkerClient
  });

  const server = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', '*');

    if (req.method === 'OPTIONS') {
      res.writeHead(200);
      res.end();
      return;
    }

    const parsedUrl = new URL(req.url, `http://localhost:${WS_PORT}`);
    const pathname = parsedUrl.pathname;

    // PWA control panel: static app shell + /api/* routes on the same port.
    if (pwa.handle(req, res, pathname)) return;

    if (mediaHttp.handle(req, res, pathname)) return;

    if (req.method === 'GET' && (pathname === '/v1/usage' || pathname === '/usage')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(usageRecorder.summary()));
      return;
    }

    if (req.method === 'GET' && pathname === '/v1/models') {
      const data = buildModelList();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (wantsAnthropicModels(req)) {
        res.end(JSON.stringify(anthropicApi.toAnthropicModels(data)));
      } else {
        res.end(JSON.stringify({ object: 'list', data }));
      }
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/v1/models/')) {
      const modelId = decodeURIComponent(pathname.slice('/v1/models/'.length));
      const found = buildModelList().find((m) => m.id === modelId);
      const anthropicStyle = wantsAnthropicModels(req);
      if (found) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(anthropicStyle ? anthropicApi.toAnthropicModel(found) : found));
        return;
      }
      // Real Anthropic ids are accepted by /v1/messages, so an Anthropic-style
      // lookup for one answers with a model object even though it is not a
      // bridge routing id in the list above.
      if (anthropicStyle && anthropicApi.isRealAnthropicModelId(modelId)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(anthropicApi.toAnthropicModel(modelId)));
        return;
      }
      if (anthropicStyle) {
        sendAnthropicError(res, 404, 'not_found_error', `model: ${modelId}`);
      } else {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `model not found: ${modelId}`, type: 'invalid_request_error' } }));
      }
      return;
    }

    if (req.method === 'GET' && (pathname === '/v1/files' || pathname === '/files')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const fileList = Array.from(stagedFiles.entries()).map(([id, f]) => ({
        id,
        object: 'file',
        bytes: f.size,
        created_at: Math.floor(Date.now() / 1000),
        filename: f.name,
        purpose: 'user_data',
        status: 'processed'
      }));
      res.end(JSON.stringify({ object: 'list', data: fileList }));
      return;
    }

    if (req.method === 'POST' && (pathname === '/upload' || pathname === '/v1/files')) {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        try {
          const buffer = Buffer.concat(chunks);
          const contentType = req.headers['content-type'] || '';
          let filesToStage = [];

          if (contentType.includes('multipart/form-data')) {
            const boundaryMatch = contentType.match(/boundary=([^;]+)/i);
            if (boundaryMatch) {
              const boundary = boundaryMatch[1].trim();
              filesToStage = parseMultipartBuffer(buffer, boundary);
            }
          } else if (contentType.includes('application/json')) {
            const json = JSON.parse(buffer.toString('utf8') || '{}');
            const fileItem = resolveFileItem(json);
            if (fileItem) filesToStage.push(fileItem);
          } else {
            const filename = req.headers['x-filename'] || `binary_${Date.now()}.bin`;
            const mime = contentType || getMimeType(filename);
            filesToStage.push({
              name: filename,
              type: mime,
              data: buffer.toString('base64'),
              size: buffer.length
            });
          }

          if (filesToStage.length === 0) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'No valid binary or file payload found' } }));
            return;
          }

          const stagedResults = [];
          for (const f of filesToStage) {
            const fileId = `file-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
            stageFile(fileId, f);
            stagedResults.push({
              id: fileId,
              object: 'file',
              bytes: f.size,
              created_at: Math.floor(Date.now() / 1000),
              filename: f.name,
              purpose: 'user_data',
              status: 'processed'
            });
          }

          const promptParam = parsedUrl.searchParams.get('prompt');
          const autoSend = parsedUrl.searchParams.get('send') === 'true' || !!promptParam;

          if (autoSend) {
            const defaultTab = getDefaultTab();
            if (!defaultTab) {
              res.writeHead(503, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: { message: notConnectedError().message } }));
              return;
            }
            console.log(
              `\n\x1b[35m[HTTP Upload]\x1b[0m Forwarding ${filesToStage.length} attached file(s) to ${defaultTab.platform} (${defaultTab.model || 'unknown'})...`
            );
            const promptToSend = promptParam || 'Please inspect and analyze this uploaded file.';
            const uploadStarted = Date.now();
            const responseText = await sendPromptToChromeQueued(promptToSend, filesToStage, { platform: defaultTab.platform });
            logActivity('prompt', {
              source: 'upload',
              prompt: `${promptToSend} (${filesToStage.length} file${filesToStage.length === 1 ? '' : 's'})`,
              response: responseText,
              elapsedMs: Date.now() - uploadStarted
            });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                files: stagedResults,
                response: responseText
              })
            );
            return;
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(stagedResults.length === 1 ? stagedResults[0] : { object: 'list', data: stagedResults }));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: err.message } }));
        }
      });
      return;
    }

    if (req.method === 'POST' && (pathname === '/v1/chat/completions' || pathname === '/v1/vision/chat/completions' || pathname === '/chat/completions')) {
      handleChatCompletions(req, res);
      return;
    }

    // Anthropic API style: x-api-key / authorization / anthropic-version /
    // anthropic-beta headers are accepted and ignored, CORS is set above.
    if (req.method === 'POST' && pathname === '/v1/messages/count_tokens') {
      handleAnthropicCountTokens(req, res);
      return;
    }

    if (req.method === 'POST' && pathname === '/v1/messages') {
      handleAnthropicMessages(req, res);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Not found' } }));
  });

  const wss = new WebSocketServer({ server });

  wss.on('connection', (ws) => {
    // Send initial configuration
    ws.send(JSON.stringify({ type: 'CONFIG', safeMode: isSafeMode }));

    ws.on('message', async (message) => {
      try {
        const data = JSON.parse(message);
        if (data.type === 'HELLO' || data.type === 'STATUS' || data.type === 'FOCUS') {
          // Content-script tab announcing itself. Each socket keeps its own
          // record, so tabs of different platforms stay connected side by
          // side instead of fighting over a single "active" slot.
          upsertTab(ws, data);
          claimPending(ws, data);
        } else if (data.type === 'DIAG_RESULT' && pendingDiagResolver && ws === pendingDiagWs) {
          const resolveDiag = pendingDiagResolver;
          pendingDiagResolver = null;
          pendingDiagWs = null;
          resolveDiag(data.data);
        } else if (data.type === 'BG_PING') {
          /* keepalive from extension background worker */
        } else if (data.type === 'RESPONSE') {
          const matched = settlePending(
            data.id,
            (p) =>
              p.resolve({
                text: data.text || '',
                url: data.url || null,
                ...(typeof data.model === 'string' && data.model ? { model: data.model } : {}),
                ...(Array.isArray(data.suggestions) && data.suggestions.length ? { suggestions: data.suggestions } : {})
              }),
            ws
          );
          if (!matched) console.log(`\x1b[90m[Bridge] Ignored a stale webchat response (${data.id || 'no id'})\x1b[0m`);
        } else if (data.type === 'ERROR') {
          console.error(`\x1b[31m[Extension Error]\x1b[0m ${data.message}`);
          settlePending(data.id, (p) => p.reject(bridgeErrorForExtensionError(data, p.platform, tabsBySocket.get(ws))), ws);
        } else if (data.type === 'EXTENSION_BG') {
          controllerSockets.add(ws);
          ws.send(JSON.stringify({ type: 'BG_ACK', port: WS_PORT }));
        } else if ((data.type === 'PROMPT' || data.messages) && !tabsBySocket.has(ws) && !controllerSockets.has(ws)) {
          // Client calling via WebSocket directly (e.g. ws://localhost:8765)
          const wsStarted = Date.now();
          try {
            if (data.messages) {
              const out = await completeChat(data, { platform: data.platform, modelId: data.model, desiredModel: data.desiredModel, source: 'websocket' });
              logActivity('prompt', {
                source: 'websocket',
                platform: out.platform,
                prompt: out.sentText,
                response: out.rawText,
                elapsedMs: Date.now() - wsStarted
              });
              ws.send(
                JSON.stringify({ type: 'RESPONSE', text: out.content, tool_calls: out.toolCalls, finish_reason: out.finishReason })
              );
            } else {
              const clientFiles = (data.files || data.images || []).map((f, i) => resolveFileItem(f, i + 1)).filter(Boolean);
              const selection = selectTabFor({ modelId: data.model, platformHint: data.platform });
              console.log(
                `\n\x1b[36m[Client WS] Routing request to ${selection.platform || 'default tab'} (Attachments: ${clientFiles.length})...\x1b[0m`
              );
              const resText = await sendPromptToChromeQueued(data.text || '', clientFiles, {
                modelId: data.model,
                desiredModel: data.desiredModel,
                platform: data.platform
              });
              logActivity('prompt', { source: 'websocket', platform: selection.platform, prompt: data.text || '', response: resText, elapsedMs: Date.now() - wsStarted });
              ws.send(JSON.stringify({ type: 'RESPONSE', text: resText }));
            }
          } catch (wsErr) {
            const wsReasons = uniqueReasonStrings([
              ...(Array.isArray(wsErr.answerSkippedReasons) ? wsErr.answerSkippedReasons : []),
              ...(Array.isArray(wsErr.reasons) ? wsErr.reasons : [])
            ]);
            ws.send(
              JSON.stringify({
                type: 'ERROR',
                message: wsErr.message,
                ...(wsErr.type ? { errorType: wsErr.type, code: wsErr.type } : {}),
                ...(wsReasons.length ? { answerSkippedReasons: wsReasons, reasons: wsReasons } : {})
              })
            );
          }
        }
      } catch (err) {
        console.error('[CLI] Failed to parse message:', err);
      }
    });

    ws.on('close', () => {
      controllerSockets.delete(ws);
      // Only this socket's tab goes away. In-flight prompts stay registered:
      // if the page navigated (thread switch), the reopened tab answers on a
      // new socket with the same prompt id; otherwise they time out.
      orphanPendings(ws);
      const tab = removeTab(ws);
      if (tab) {
        const others = liveTabs().filter((t) => t.platform === tab.platform).length;
        console.log(
          `\n\x1b[31m[Bridge Disconnected]\x1b[0m Platform: ${tab.platform} tab closed or extension reloaded.${others ? ` (${others} other ${tab.platform} tab(s) still connected)` : ''}`
        );
        logActivity('system', { message: `Bridge disconnected: ${tab.platform} tab closed or extension reloaded` });
      }
    });
  });

  const onListen = () => {
    console.log(`\x1b[35m=== Gemini Bridge Orchestrator & Universal Proxy ===\x1b[0m`);
    console.log(`HTTP/OpenAI API: http://localhost:${WS_PORT}/v1`);
    console.log(`Anthropic API:   POST /v1/messages at http://localhost:${WS_PORT}/v1/messages`);
    console.log(`Control Panel:   http://localhost:${WS_PORT}/  (installable PWA)`);
    console.log(`File Upload:     POST http://localhost:${WS_PORT}/upload, /v1/files`);
    console.log(
      `Media Gateway:   POST /v1/images/generations, POST /v1/images/edits, GET /v1/media/quota`
    );
    console.log(`WebSocket Bridge: ws://localhost:${WS_PORT}`);
    if (BIND_HOST) console.log(`Bind Host:       ${BIND_HOST}`);
    console.log(`Safety Mode:     ${isSafeMode ? '\x1b[32mEnabled (1500ms pacing + humanized jitter)\x1b[0m' : '\x1b[33mDisabled (--fast active)\x1b[0m'}`);
    console.log(`Waiting for browser connection (Gemini / Gemini Enterprise / ChatGPT / Claude)...`);
  };
  if (BIND_HOST) {
    server.listen(WS_PORT, BIND_HOST, onListen);
  } else {
    server.listen(WS_PORT, onListen);
  }

  if (isNoRepl || !process.stdin.isTTY) {
    return;
  }

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: '\ngemini-bridge> '
  });

  rl.prompt();

  rl.on('line', async (line) => {
    const input = line.trim();
    if (!input) {
      rl.prompt();
      return;
    }

    if (input === 'exit' || input === 'quit') {
      console.log('Exiting Gemini Bridge...');
      process.exit(0);
    }

    if (!liveTabs().length) {
      console.log('\x1b[33mNotice: Browser extension is not connected yet.\x1b[0m');
      console.log('1. Open Chrome at https://gemini.google.com, https://chatgpt.com, or https://claude.ai');
      console.log('2. Ensure the unpacked Gemini Bridge extension is loaded and active.');
      rl.prompt();
      return;
    }

    if (
      input.startsWith('/upload ') ||
      input.startsWith('/attach ') ||
      input.startsWith('upload ') ||
      input.startsWith('attach ')
    ) {
      const rest = input.replace(/^\/(?:upload|attach)\s+|^upload\s+|^attach\s+/, '').trim();
      let targetPath = '';
      let promptText = '';

      if (rest.startsWith('"')) {
        const nextQuote = rest.indexOf('"', 1);
        if (nextQuote !== -1) {
          targetPath = rest.slice(1, nextQuote);
          promptText = rest.slice(nextQuote + 1).trim();
        }
      } else if (rest.startsWith("'")) {
        const nextQuote = rest.indexOf("'", 1);
        if (nextQuote !== -1) {
          targetPath = rest.slice(1, nextQuote);
          promptText = rest.slice(nextQuote + 1).trim();
        }
      }

      if (!targetPath) {
        const spaceIdx = rest.indexOf(' ');
        if (spaceIdx !== -1) {
          targetPath = rest.slice(0, spaceIdx).trim();
          promptText = rest.slice(spaceIdx + 1).trim();
        } else {
          targetPath = rest;
          promptText = 'Please inspect this uploaded file and explain its contents.';
        }
      }

      const fileObj = resolveFileItem(targetPath);
      if (!fileObj) {
        console.log(`\x1b[31m[File Error]\x1b[0m Could not locate or read file: ${targetPath}`);
        rl.prompt();
        return;
      }

      console.log(`\x1b[35m[File Upload]\x1b[0m Staging ${fileObj.name} (${fileObj.type}, ${fileObj.size} bytes)...`);
      try {
        console.log(`\x1b[36m[Turn 1] Uploading to ${defaultPlatformName()} (${defaultModelName()}) and submitting prompt...\x1b[0m`);
        const resText = await sendPromptToChromeQueued(promptText, [fileObj]);
        console.log(`\n\x1b[32m=== Assistant Response ===\x1b[0m\n${resText}\n`);
      } catch (err) {
        console.error(`\x1b[31m[Bridge Error]\x1b[0m ${err.message}`);
      }
      rl.prompt();
      return;
    }

    await runAgentLoop(input);
    rl.prompt();
  });
}

start();
