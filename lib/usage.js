'use strict';

/**
 * Token accounting for bridged requests.
 *
 * Webchats report no token counts, so every number here is an estimate:
 * ceil(chars / 4), the same rule as /v1/messages/count_tokens.
 *
 * "Cache" maps onto thread continuation. When the bridge continues a webchat
 * conversation it sends only the delta; the rest of the transcript the
 * harness resent is already held by the webchat, which is what a prompt
 * cache read is. A fresh conversation the bridge will continue later is the
 * cache write.
 *
 *   input_tokens                 transcript tokens neither read from nor written to that "cache"
 *   cache_read_input_tokens      transcript the webchat already held (not sent again)
 *   cache_creation_input_tokens  transcript sent to open a conversation kept for continuation
 *   output_tokens                reply tokens (all webchat replies, tool-call fixes included)
 *   sent_tokens                  what actually went to the webchat (prompt + fix prompts)
 *
 * input + cache_read + cache_creation = the full transcript the harness sent.
 */

const fs = require('fs');
const path = require('path');

function estimateTokens(text) {
  return Math.ceil(String(text || '').length / 4);
}

/* Prompt breakdown: character counts by section (lib/prompt.js
 * onBreakdown) converted to token estimates for the usage log. Token-key
 * and character-key forms are both accepted on the way in. */

const BREAKDOWN_TOKEN_KEYS = [
  'system_tokens',
  'tools_tokens',
  'tool_results_tokens',
  'conversation_tokens',
  'framing_tokens'
];

const BREAKDOWN_CHAR_TO_TOKEN = {
  system: 'system_tokens',
  tools: 'tools_tokens',
  tool_results: 'tool_results_tokens',
  conversation: 'conversation_tokens',
  framing: 'framing_tokens'
};

function breakdownNum(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

function emptyBreakdownTokens() {
  const o = {};
  for (const k of BREAKDOWN_TOKEN_KEYS) o[k] = 0;
  return o;
}

/** Converts a prompt.js character breakdown to token estimates, or null when unknown. */
function breakdownTokens(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
  if (!Object.keys(BREAKDOWN_CHAR_TO_TOKEN).some((k) => k in b)) return null;
  const out = emptyBreakdownTokens();
  for (const [charKey, tokenKey] of Object.entries(BREAKDOWN_CHAR_TO_TOKEN)) {
    out[tokenKey] = Math.ceil(breakdownNum(Number(b[charKey])) / 4);
  }
  return out;
}

/**
 * Normalizes a breakdown supplied to record() to the token form stored on
 * the log line: token-key objects pass through as supplied,
 * character-key objects are converted with ceil(chars/4). Null when the
 * breakdown is absent or has no recognized keys.
 */
function normalizeBreakdown(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
  if (BREAKDOWN_TOKEN_KEYS.some((k) => k in b)) {
    // Token form passes through with only the supplied keys (totals still
    // sum missing keys as 0); values are sanitized to non-negative numbers.
    const out = {};
    for (const k of BREAKDOWN_TOKEN_KEYS) {
      if (k in b) out[k] = breakdownNum(b[k]);
    }
    return out;
  }
  return breakdownTokens(b);
}

/**
 * @param {object} o
 * @param {string} o.fullText     the full transcript prompt
 * @param {string} o.sentText     the prompt actually sent (full or delta)
 * @param {string} o.threadMode   'continue' | 'new' | 'current'
 * @param {boolean} o.recorded    whether the thread was stored for later continuation
 * @param {string[]} o.fixPrompts tool-call correction prompts sent after the main one
 * @param {string[]} o.replies    every webchat reply text, in order
 */
function computeUsage({ fullText = '', fullChars, sentText = '', threadMode = 'current', recorded = false, fixPrompts = [], replies = [] } = {}) {
  // fullChars stands in for fullText when the caller skipped building it.
  const transcript = Number.isFinite(fullChars) && fullChars > 0 ? Math.ceil(fullChars / 4) : estimateTokens(fullText);
  const sent = estimateTokens(sentText);
  let cacheRead = 0;
  let cacheCreation = 0;
  if (threadMode === 'continue') {
    cacheRead = Math.max(0, transcript - sent);
  } else if (threadMode === 'new' && recorded) {
    cacheCreation = transcript;
  }
  const input = Math.max(0, transcript - cacheRead - cacheCreation);
  const fixTokens = fixPrompts.reduce((n, t) => n + estimateTokens(t), 0);
  const output = replies.reduce((n, t) => n + estimateTokens(t), 0);
  return {
    input_tokens: input,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheCreation,
    output_tokens: output,
    transcript_tokens: transcript,
    sent_tokens: sent + fixTokens,
    fix_tokens: fixTokens,
    estimated: true
  };
}

/** OpenAI chat.completion usage object. prompt_tokens counts the whole transcript. */
function toOpenAIUsage(u) {
  const prompt = u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens;
  return {
    prompt_tokens: prompt,
    completion_tokens: u.output_tokens,
    total_tokens: prompt + u.output_tokens,
    prompt_tokens_details: { cached_tokens: u.cache_read_input_tokens }
  };
}

/** Anthropic Messages usage object. */
function toAnthropicUsage(u) {
  return {
    input_tokens: u.input_tokens,
    cache_creation_input_tokens: u.cache_creation_input_tokens,
    cache_read_input_tokens: u.cache_read_input_tokens,
    output_tokens: u.output_tokens
  };
}

const SUM_KEYS = [
  'input_tokens',
  'cache_read_input_tokens',
  'cache_creation_input_tokens',
  'output_tokens',
  'transcript_tokens',
  'sent_tokens',
  'fix_tokens'
];

function emptyTotals() {
  const t = { requests: 0, failed: 0, breakdown: emptyBreakdownTokens() };
  for (const k of SUM_KEYS) t[k] = 0;
  return t;
}

function addTo(totals, u, failed = false, breakdown = null) {
  // Failed requests count separately: they add their sent_tokens (every
  // other key is zero on a failed line) but not to `requests`.
  if (failed) totals.failed++;
  else totals.requests++;
  for (const k of SUM_KEYS) totals[k] += u[k] || 0;
  if (breakdown) {
    if (!totals.breakdown) totals.breakdown = emptyBreakdownTokens();
    for (const k of BREAKDOWN_TOKEN_KEYS) totals.breakdown[k] += breakdownNum(breakdown[k]);
  }
}

function toTimeMs(value) {
  if (value === undefined || value === null) return Date.now();
  const ms = typeof value === 'number' ? value : new Date(value).getTime();
  return Number.isFinite(ms) ? ms : Date.now();
}

/** Every account has its own quota, so its own window. Lines that name no account share one per platform. */
function windowKey({ platform, account }) {
  const name = typeof account === 'string' ? account.trim() : '';
  return (platform || 'unknown') + (name ? `:${name}` : '');
}

/**
 * Keeps running totals (overall, per platform, per model) and appends one
 * JSON line per request to a log file. filePath null/'' disables the file.
 *
 * Failed requests (entry.ok === false, via record() or recordFailed()) are
 * logged too and count in the `failed` totals instead of `requests`.
 *
 * Per account the recorder also tracks the current quota window: every
 * request/failed line since the last quota event of that account (or since
 * the start of the log). recordQuotaEvent() closes a window and appends a
 * `type: 'quota_exceeded'` line carrying the window it closed. A window
 * restarts at the first successful request after the event; failed retries
 * in between stay in the closed window and are not counted in the new one.
 * When a log file is set, existing windows and last-quota times are seeded
 * from it in the constructor so they survive bridge restarts, and so are the
 * accounts that ran out of quota and have not answered since.
 */
class UsageRecorder {
  constructor({ filePath = null, onError = null } = {}) {
    this.filePath = filePath || null;
    this.onError = onError;
    this.since = Date.now();
    this.totals = emptyTotals();
    this.byPlatform = {};
    this.byAccount = {}; // `${platform}:${account}` -> totals (account 'unknown' when not reported)
    this.byModel = {};
    this.writeFailed = false;
    this.quotaWindows = {}; // windowKey() -> open-window state (see _windowState)
    this.openQuota = new Map(); // windowKey() -> last quota event read from the log file
    if (this.filePath) this._seedQuotaWindows();
  }

  _appendLine(obj) {
    if (!this.filePath || this.writeFailed) return;
    try {
      if (!this.dirReady) {
        fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
        this.dirReady = true;
      }
      fs.appendFileSync(this.filePath, `${JSON.stringify(obj)}\n`);
    } catch (err) {
      // One failure disables the file so every request does not repeat it.
      this.writeFailed = true;
      if (this.onError) this.onError(err);
    }
  }

  _windowState(key) {
    let s = this.quotaWindows[key];
    if (!s) {
      s = {
        sinceMs: null, // first counted request of the open window
        requests: 0,
        failed: 0,
        sent_tokens: 0,
        output_tokens: 0,
        transcript_tokens: 0,
        cache_read_input_tokens: 0,
        lastQuotaAtMs: null,
        awaitingFirstSuccess: false, // after a quota event, until a success starts the next window
        hasClosedWindow: false // a quota event closed a window and no new window has started since
      };
      this.quotaWindows[key] = s;
    }
    return s;
  }

  _addToQuotaWindow(entry, atMs) {
    const failed = entry.ok === false;
    const s = this._windowState(windowKey(entry));
    if (s.awaitingFirstSuccess) {
      // Failed retries right after a quota event belong to the closed
      // window, not the next one. A success (or, when no window was ever
      // closed, a failure) opens the new window at this request.
      if (failed && s.hasClosedWindow) return;
      s.awaitingFirstSuccess = false;
      s.hasClosedWindow = false;
      s.sinceMs = atMs;
    } else if (s.sinceMs === null) {
      s.sinceMs = atMs;
    }
    const u = entry.usage || {};
    if (failed) s.failed++;
    else s.requests++;
    s.sent_tokens += u.sent_tokens || 0;
    s.output_tokens += u.output_tokens || 0;
    s.transcript_tokens += u.transcript_tokens || 0;
    s.cache_read_input_tokens += u.cache_read_input_tokens || 0;
  }

  /** Snapshot of the open window, then reset it after a quota event at atMs. */
  _closeQuotaWindow(key, atMs) {
    const s = this._windowState(key);
    const sinceMs = s.sinceMs !== null ? s.sinceMs : s.lastQuotaAtMs !== null ? s.lastQuotaAtMs : this.since;
    const window = {
      since: new Date(sinceMs).toISOString(),
      requests: s.requests,
      failed: s.failed,
      sent_tokens: s.sent_tokens,
      output_tokens: s.output_tokens,
      transcript_tokens: s.transcript_tokens,
      cache_read_input_tokens: s.cache_read_input_tokens
    };
    if (s.sinceMs !== null || s.requests > 0 || s.failed > 0) s.hasClosedWindow = true;
    s.sinceMs = null;
    s.requests = 0;
    s.failed = 0;
    s.sent_tokens = 0;
    s.output_tokens = 0;
    s.transcript_tokens = 0;
    s.cache_read_input_tokens = 0;
    s.lastQuotaAtMs = atMs;
    s.awaitingFirstSuccess = true;
    return window;
  }

  /** Replays an existing log file once to seed the quota windows. */
  _seedQuotaWindows() {
    let text;
    try {
      text = fs.readFileSync(this.filePath, 'utf8');
    } catch {
      return; // no log yet (or unreadable): windows start empty, writes report errors later
    }
    for (const rawLine of String(text).split(/\r\n|\r|\n/)) {
      if (!rawLine.trim()) continue;
      let entry;
      try {
        entry = JSON.parse(rawLine);
      } catch {
        continue;
      }
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const atMs = new Date(entry.at).getTime();
      if (!Number.isFinite(atMs)) continue;
      const key = windowKey(entry);
      if (entry.type === 'quota_exceeded') {
        this.openQuota.set(key, {
          platform: entry.platform || 'unknown',
          account: entry.account || null,
          appId: entry.app_id || null,
          at: atMs
        });
        this._closeQuotaWindow(key, atMs);
      } else {
        if (entry.ok !== false) this.openQuota.delete(key);
        this._addToQuotaWindow(entry, atMs);
      }
    }
  }

  record(entry) {
    const u = entry.usage || {};
    const failed = entry.ok === false;
    const breakdown = normalizeBreakdown(entry.breakdown !== undefined ? entry.breakdown : u.breakdown);
    addTo(this.totals, u, failed, breakdown);
    const platform = entry.platform || 'unknown';
    const model = entry.model || 'unknown';
    const account =
      typeof entry.account === 'string' && entry.account.trim() !== '' ? entry.account.trim() : 'unknown';
    addTo((this.byPlatform[platform] = this.byPlatform[platform] || emptyTotals()), u, failed, breakdown);
    addTo(
      (this.byAccount[`${platform}:${account}`] = this.byAccount[`${platform}:${account}`] || emptyTotals()),
      u,
      failed,
      breakdown
    );
    addTo((this.byModel[model] = this.byModel[model] || emptyTotals()), u, failed, breakdown);
    const atMs = toTimeMs(entry.at);
    const line = { at: new Date(atMs).toISOString(), ...entry, usage: u };
    if (line.account === undefined || line.account === null) delete line.account;
    if (breakdown) line.breakdown = breakdown;
    else delete line.breakdown;
    this._appendLine(line);
    if (entry.type !== 'quota_exceeded') this._addToQuotaWindow(entry, atMs);
    return line;
  }

  /** Records a failed request; same line/totals handling as record() with ok:false forced. */
  recordFailed(entry = {}) {
    return this.record({ ...entry, ok: false });
  }

  /**
   * Appends a quota event for an account of `platform`, closing and returning
   * its window of requests since the previous quota event (or the start).
   * `account` and `appId` (optional) are stored on the event when they are
   * non-empty strings.
   * The returned object is the line appended to the log (when enabled).
   */
  recordQuotaEvent(platform, atValue, account, appId) {
    const name = platform || 'unknown';
    const atMs = toTimeMs(atValue);
    const window = this._closeQuotaWindow(windowKey({ platform, account }), atMs);
    const event = { at: new Date(atMs).toISOString(), type: 'quota_exceeded', platform: name, window };
    if (typeof account === 'string' && account.trim() !== '') event.account = account.trim();
    if (typeof appId === 'string' && appId) event.app_id = appId;
    this._appendLine(event);
    return event;
  }

  /** Quota events of the log file whose account has not answered since: [{ platform, account, appId, at }]. */
  openQuotaEvents() {
    return [...this.openQuota.values()];
  }

  summary() {
    const quota_windows = {};
    for (const [key, s] of Object.entries(this.quotaWindows)) {
      const sinceMs = s.sinceMs !== null ? s.sinceMs : s.lastQuotaAtMs !== null ? s.lastQuotaAtMs : this.since;
      quota_windows[key] = {
        since: new Date(sinceMs).toISOString(),
        requests: s.requests,
        failed: s.failed,
        sent_tokens: s.sent_tokens,
        output_tokens: s.output_tokens,
        last_quota_at: s.lastQuotaAtMs !== null ? new Date(s.lastQuotaAtMs).toISOString() : null
      };
    }
    return {
      estimated: true,
      since: new Date(this.since).toISOString(),
      log_file: this.filePath && !this.writeFailed ? this.filePath : null,
      totals: { ...this.totals, breakdown: { ...(this.totals.breakdown || emptyBreakdownTokens()) } },
      by_platform: JSON.parse(JSON.stringify(this.byPlatform)),
      by_account: JSON.parse(JSON.stringify(this.byAccount)),
      by_model: JSON.parse(JSON.stringify(this.byModel)),
      quota_windows
    };
  }
}

/** Resolves BRIDGE_USAGE_LOG: unset -> defaultPath, 0/off/false/none -> disabled. */
function resolveLogPath(envValue, defaultPath) {
  if (envValue === undefined || envValue === null || envValue === '') return defaultPath;
  if (/^(0|off|false|no|none)$/i.test(String(envValue).trim())) return null;
  return path.resolve(String(envValue));
}

function formatUsageLine(u) {
  return `in=${u.input_tokens} cache_read=${u.cache_read_input_tokens} cache_write=${u.cache_creation_input_tokens} out=${u.output_tokens} sent=${u.sent_tokens} (est.)`;
}

module.exports = {
  estimateTokens,
  breakdownTokens,
  normalizeBreakdown,
  computeUsage,
  toOpenAIUsage,
  toAnthropicUsage,
  UsageRecorder,
  resolveLogPath,
  formatUsageLine
};
