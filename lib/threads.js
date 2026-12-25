'use strict';

/**
 * Maps stateless OpenAI requests onto stateful webchat conversations.
 *
 * A harness resends the whole history on every turn. The webchat already holds
 * everything it was sent before, so the bridge remembers, per webchat
 * conversation, which history it has seen and which reply it produced last.
 *
 * plan(messages) answers:
 *   { mode: 'continue', thread, newMessages, systemMessages, toolsChanged }
 *       the request extends a conversation the bridge holds: send only the new part
 *   { mode: 'new' }
 *       nothing matches (first turn, side request, edited or compacted history):
 *       open a fresh webchat conversation and send the full transcript
 *
 * System/developer messages are left out of the match so a system prompt that
 * changes between turns does not force a fresh conversation; a changed one is
 * resent in the delta instead.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { contentText, roleOf } = require('./prompt');
const { toolList } = require('./toolcalls');
const routing = require('./routing');

/**
 * Normalises a desired Enterprise model (variant key, display label, full
 * routing id, or { variant } object) to the thread key for it. null/empty
 * (plain gemini-enterprise, other platforms) is its own key: a conversation
 * started under a named variant is never continued under a different one,
 * or under no named variant.
 */
function normalizeDesiredModel(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') {
    const inner = value.variant || value.id || value.label || value.name || value.model || '';
    return normalizeDesiredModel(inner || null);
  }
  const token = routing.normalizeEnterpriseVariantToken(String(value));
  return token ? token : null;
}

function desiredModelOf(arg, fallback) {
  if (arg !== undefined && arg !== null && !(typeof arg === 'object' && !Object.keys(arg).length)) {
    // plan(..., { desiredModel }) and plan(..., 'neon') both land here.
    if (arg && typeof arg === 'object' && 'desiredModel' in arg) return normalizeDesiredModel(arg.desiredModel);
    return normalizeDesiredModel(arg);
  }
  return fallback !== undefined ? normalizeDesiredModel(fallback) : null;
}

function sha(value) {
  return crypto.createHash('sha1').update(value).digest('hex');
}

function squash(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function canonicalArgs(raw) {
  if (typeof raw === 'string') {
    try {
      return stableStringify(JSON.parse(raw));
    } catch {
      return squash(raw);
    }
  }
  return stableStringify(raw === undefined ? {} : raw);
}

function messageText(m) {
  // Files are referenced by a short digest so the hash stays cheap and stable.
  const files = [];
  const text = contentText(m.content, (item) => {
    const raw = typeof item === 'string' ? item : JSON.stringify(item);
    files.push(sha(raw).slice(0, 12));
  });
  return squash(text) + (files.length ? ` #files:${files.join(',')}` : '');
}

function messageHash(m) {
  const role = roleOf(m);
  const parts = { r: role, c: messageText(m) };
  if (role === 'assistant' && Array.isArray(m.tool_calls)) {
    parts.t = m.tool_calls.map((c) => [c && c.id, c && c.function && c.function.name, canonicalArgs(c && c.function && c.function.arguments)]);
  }
  if (role === 'tool') parts.i = m.tool_call_id || m.name || '';
  return sha(JSON.stringify(parts));
}

function toolsKey(tools) {
  const list = toolList(tools);
  if (!list.length) return '';
  return sha(stableStringify(list));
}

function isSystem(m) {
  return roleOf(m) === 'system';
}

function systemKey(messages) {
  return sha(messages.filter(isSystem).map(messageText).join('\n---\n'));
}

function replyMatches(reply, m) {
  if (!reply || !m || roleOf(m) !== 'assistant') return false;
  if (reply.ids.length) {
    const ids = Array.isArray(m.tool_calls) ? m.tool_calls.map((c) => c && c.id) : [];
    return ids.some((id) => reply.ids.includes(id));
  }
  const text = squash(contentText(m.content));
  if (text === reply.text) return true;
  // Some harnesses trim or reformat the echoed reply; accept a clear overlap.
  const head = (s) => s.slice(0, 200);
  return text.length > 20 && reply.text.length > 20 && (text.includes(head(reply.text)) || reply.text.includes(head(text)));
}

class ThreadStore {
  constructor({ max = 50, platform = null } = {}) {
    this.max = max;
    // Conversations are per platform (one webchat tab answers one platform):
    // a store may be dedicated to a platform, or plan()/record() may be told
    // the platform per call. Omitting it keeps the legacy single-platform use.
    this.platform = platform || null;
    this.threads = [];
    this.lastThreadId = null;
    this.seq = 0;
  }

  plan(messages, tools, platform, desiredModel) {
    // A 4th argument may be a variant string ('neon') or { desiredModel }.
    // A platform argument shaped like { desiredModel } is accepted too.
    let wantedDesired = null;
    if (platform && typeof platform === 'object') {
      wantedDesired = desiredModelOf(platform, null);
      platform = platform.platform || null;
    } else {
      wantedDesired = desiredModel === undefined ? null : desiredModelOf(desiredModel, null);
    }
    const wantedPlatform = platform || this.platform || null;
    const all = Array.isArray(messages) ? messages.filter(Boolean) : [];
    const convo = all.filter((m) => !isSystem(m));
    const hashes = convo.map(messageHash);
    const tKey = toolsKey(tools);
    const sKey = systemKey(all);

    // Newest first: a harness usually continues the conversation it touched last.
    const ordered = [...this.threads].sort((a, b) => b.updatedAt - a.updatedAt);
    for (const thread of ordered) {
      // Never continue a conversation that lives on another platform's tab.
      if (wantedPlatform && thread.platform && thread.platform !== wantedPlatform) continue;
      // Never continue a conversation answered under a different desired
      // Enterprise model: switching model id starts a fresh webchat chat.
      if (normalizeDesiredModel(thread.desiredModel || null) !== wantedDesired) continue;
      const k = thread.prefix.length;
      if (convo.length <= k) continue;
      if (!replyMatches(thread.reply, convo[k])) continue;
      let same = true;
      for (let i = 0; i < k; i++) {
        if (hashes[i] !== thread.prefix[i]) {
          same = false;
          break;
        }
      }
      if (!same) continue;
      if (!thread.url && thread.id !== this.lastThreadId) continue;

      return {
        mode: 'continue',
        thread,
        platform: wantedPlatform,
        desiredModel: wantedDesired,
        newMessages: convo.slice(k + 1),
        systemMessages: sKey !== thread.systemKey ? all.filter(isSystem) : [],
        toolsChanged: tKey !== thread.toolsKey,
        keys: { hashes, tKey, sKey, desiredModel: wantedDesired }
      };
    }
    return { mode: 'new', platform: wantedPlatform, desiredModel: wantedDesired, keys: { hashes, tKey, sKey, desiredModel: wantedDesired } };
  }

  /** Stores what the webchat holds after answering `plan`'s request. */
  record(plan, { url, account, reply, platform, desiredModel, transcriptChars, leftOut } = {}) {
    let thread = plan.mode === 'continue' ? plan.thread : null;
    if (!thread) {
      thread = { id: `thread-${++this.seq}`, createdAt: Date.now() };
      this.threads.push(thread);
    }
    thread.platform = platform || thread.platform || plan.platform || this.platform || null;
    thread.desiredModel =
      desiredModel !== undefined
        ? normalizeDesiredModel(desiredModel)
        : plan.desiredModel !== undefined
          ? normalizeDesiredModel(plan.desiredModel)
          : plan.keys && plan.keys.desiredModel !== undefined
            ? normalizeDesiredModel(plan.keys.desiredModel)
            : normalizeDesiredModel(thread.desiredModel || null);
    thread.prefix = plan.keys.hashes;
    thread.toolsKey = plan.keys.tKey;
    thread.systemKey = plan.keys.sKey;
    thread.reply = { ids: reply.ids || [], text: squash(reply.text) };
    // Size of the full-transcript prompt for this turn, so the next
    // continue turn can estimate usage without rebuilding it.
    if (Number.isFinite(transcriptChars) && transcriptChars > 0) thread.transcriptChars = Math.floor(transcriptChars);
    // Ids of tool outputs a policy block made the bridge leave out.
    if (Array.isArray(leftOut) && leftOut.length) thread.leftOut = [...leftOut];
    if (url) thread.url = url;
    // Only the account a conversation was started in can open it again.
    if (account) thread.account = account;
    thread.updatedAt = Date.now();
    thread.turns = (thread.turns || 0) + 1;
    this.lastThreadId = thread.id;

    if (this.threads.length > this.max) {
      this.threads.sort((a, b) => b.updatedAt - a.updatedAt);
      this.threads.length = this.max;
    }
    return thread;
  }

  /** Plain-object snapshot for saving the store to disk (see saveThreadStores). */
  toJSON() {
    return {
      platform: this.platform || null,
      seq: this.seq,
      lastThreadId: this.lastThreadId || null,
      threads: this.threads.map((t) => ({
        id: t.id,
        createdAt: t.createdAt || null,
        updatedAt: t.updatedAt || null,
        turns: t.turns || 0,
        platform: t.platform || null,
        desiredModel: normalizeDesiredModel(t.desiredModel || null),
        url: t.url || null,
        ...(t.account ? { account: t.account } : {}),
        prefix: Array.isArray(t.prefix) ? [...t.prefix] : [],
        toolsKey: t.toolsKey || '',
        systemKey: t.systemKey || '',
        ...(t.transcriptChars > 0 ? { transcriptChars: t.transcriptChars } : {}),
        ...(Array.isArray(t.leftOut) && t.leftOut.length ? { leftOut: [...t.leftOut] } : {}),
        reply: {
          ids: t.reply && Array.isArray(t.reply.ids) ? [...t.reply.ids] : [],
          text: t.reply && typeof t.reply.text === 'string' ? t.reply.text : ''
        }
      }))
    };
  }

  /**
   * Restores a store from toJSON() data. Tolerates missing/invalid fields:
   * a thread without an id, a prefix array or a reply object is skipped, so
   * one damaged entry cannot lose the rest. `options.maxAgeMs` (when given)
   * drops threads not updated within it; file loading passes its 24h default.
   */
  static fromJSON(data, options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const now = Number.isFinite(opts.now) ? opts.now : Date.now();
    const store = new ThreadStore({
      max: Number.isFinite(opts.max) && opts.max > 0 ? opts.max : 50,
      platform:
        (data && typeof data.platform === 'string' && data.platform) || opts.platform || null
    });
    if (!data || typeof data !== 'object') return store;

    const cutoff =
      Number.isFinite(opts.maxAgeMs) && opts.maxAgeMs >= 0 ? now - opts.maxAgeMs : null;
    // The saved seq is the floor; restored thread-N ids may be higher (e.g.
    // seq itself was damaged), and new ids must never collide with either.
    let seq = Number.isFinite(data.seq) && data.seq > 0 ? Math.floor(data.seq) : 0;
    const rawThreads = Array.isArray(data.threads) ? data.threads : [];
    for (const raw of rawThreads) {
      if (!raw || typeof raw !== 'object') continue;
      if (typeof raw.id !== 'string' || !raw.id) continue;
      if (!Array.isArray(raw.prefix)) continue;
      if (!raw.reply || typeof raw.reply !== 'object' || Array.isArray(raw.reply)) continue;
      const updatedAt = Number.isFinite(raw.updatedAt)
        ? raw.updatedAt
        : Number.isFinite(raw.createdAt)
          ? raw.createdAt
          : now;
      if (cutoff !== null && updatedAt < cutoff) continue;
      const match = /^thread-(\d+)$/.exec(raw.id);
      if (match) seq = Math.max(seq, parseInt(match[1], 10));
      store.threads.push({
        id: raw.id,
        createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : updatedAt,
        updatedAt,
        turns: Number.isFinite(raw.turns) && raw.turns > 0 ? Math.floor(raw.turns) : 0,
        platform:
          typeof raw.platform === 'string' && raw.platform ? raw.platform : store.platform,
        desiredModel: normalizeDesiredModel(raw.desiredModel || null),
        url: typeof raw.url === 'string' && raw.url ? raw.url : null,
        prefix: [...raw.prefix],
        toolsKey: typeof raw.toolsKey === 'string' ? raw.toolsKey : '',
        systemKey: typeof raw.systemKey === 'string' ? raw.systemKey : '',
        ...(Number.isFinite(raw.transcriptChars) && raw.transcriptChars > 0
          ? { transcriptChars: Math.floor(raw.transcriptChars) }
          : {}),
        ...(typeof raw.account === 'string' && raw.account ? { account: raw.account } : {}),
        ...(Array.isArray(raw.leftOut) && raw.leftOut.length
          ? { leftOut: raw.leftOut.filter((id) => typeof id === 'string') }
          : {}),
        reply: {
          ids: Array.isArray(raw.reply.ids) ? [...raw.reply.ids] : [],
          text: typeof raw.reply.text === 'string' ? raw.reply.text : ''
        }
      });
    }
    store.seq = seq;
    store.lastThreadId =
      typeof data.lastThreadId === 'string' && data.lastThreadId ? data.lastThreadId : null;
    if (store.threads.length > store.max) {
      store.threads.sort((a, b) => b.updatedAt - a.updatedAt);
      store.threads.length = store.max;
    }
    return store;
  }

  /** Alias for fromJSON(). */
  static load(data, options) {
    return ThreadStore.fromJSON(data, options);
  }

  summary() {
    return this.threads
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((t) => ({
        id: t.id,
        platform: t.platform || this.platform || null,
        desiredModel: normalizeDesiredModel(t.desiredModel || null),
        url: t.url || null,
        account: t.account || null,
        turns: t.turns || 0,
        updatedAt: t.updatedAt
      }));
  }
}

// 2: masks changed. A webchat thread from before holds placeholders that can
// no longer be turned back, so those conversations start over once.
const THREADS_FILE_VERSION = 2;
// Restored threads older than this are useless: the harness has moved on
// (or the conversation is long gone), and continuing it would send a delta
// into a webchat that no longer holds the earlier messages.
const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Saves every platform's ThreadStore to `file` as one JSON document.
 * `stores` is the Map(platformKey -> ThreadStore) used by cli.js. The write
 * is atomic (temp file + rename) so a crash mid-save cannot leave a torn
 * file behind. Returns null on success or the Error on failure — never
 * throws, because a failed save must not fail the request that triggered it;
 * the caller logs the returned error (rate-limited).
 */
function saveThreadStores(stores, file) {
  if (!file) return null;
  const tmp = `${file}.tmp`;
  try {
    const serialized = { version: THREADS_FILE_VERSION, savedAt: new Date().toISOString(), stores: {} };
    const entries =
      stores && typeof stores.entries === 'function'
        ? stores.entries()
        : Object.entries(stores || {});
    for (const [key, store] of entries) {
      serialized.stores[key] =
        store && typeof store.toJSON === 'function' ? store.toJSON() : store;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    // Replies are kept with the real values in them.
    fs.writeFileSync(tmp, JSON.stringify(serialized, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
    return null;
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Best-effort cleanup of the temp file; the original error matters.
    }
    return err;
  }
}

/**
 * Loads the Map(platformKey -> ThreadStore) saved by saveThreadStores.
 * A missing file is a normal first run (empty Map, no warning); unreadable
 * or corrupt data and a wrong version also yield an empty Map, reported
 * through options.warn(message) when given. Threads older than
 * options.maxAgeMs (default 24h, by updatedAt) are dropped. Never throws.
 */
function loadThreadStores(file, options = {}) {
  const stores = new Map();
  if (!file) return stores;
  const opts = options && typeof options === 'object' ? options : {};
  const warn = typeof opts.warn === 'function' ? opts.warn : null;
  const report = (message) => {
    if (warn) warn(message);
  };

  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return stores;
    report(`could not read saved conversation threads from ${file}: ${err.message}`);
    return stores;
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    report(
      `saved conversation threads in ${file} are corrupt (${err.message}); starting with no restored threads`
    );
    return stores;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.version !== THREADS_FILE_VERSION) {
    report(
      `saved conversation threads in ${file} have an unsupported format or version; starting with no restored threads`
    );
    return stores;
  }
  if (!data.stores || typeof data.stores !== 'object' || Array.isArray(data.stores)) {
    report(`saved conversation threads in ${file} are corrupt (missing stores); starting with no restored threads`);
    return stores;
  }

  const maxAgeMs = opts.maxAgeMs === undefined ? DEFAULT_MAX_AGE_MS : opts.maxAgeMs;
  for (const [key, storeData] of Object.entries(data.stores)) {
    stores.set(
      key,
      ThreadStore.fromJSON(storeData, { platform: key, max: opts.max, maxAgeMs, now: opts.now })
    );
  }
  return stores;
}

module.exports = {
  ThreadStore,
  messageHash,
  toolsKey,
  stableStringify,
  normalizeDesiredModel,
  saveThreadStores,
  loadThreadStores
};
