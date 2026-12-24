#!/usr/bin/env node
'use strict';

/**
 * Reports token usage from a bridge usage log (usage.jsonl in its state folder).
 *
 *   node scripts/usage-report.js [--file <path>] [--days N]
 *                                [--platform <name>] [--account <name>]
 *                                [--by-account] [--json] [-h|--help]
 *   npm run usage [-- --days 7 --platform "Gemini Enterprise" --by-account]
 *
 * Input is one JSON object per line: successful requests, failed requests
 * (`ok: false`, lines without `ok` are successful) and quota events
 * (`type: "quota_exceeded"`). Blank/corrupt lines are skipped and counted.
 *
 * All token numbers in the log are estimates from character counts
 * (ceil(chars / 4)); the webchats report no exact counts.
 */

const fs = require('fs');
const path = require('path');
const { statePath } = require('../lib/statedir');

let resolveLogPath;
try {
  ({ resolveLogPath } = require('../lib/usage'));
} catch {
  resolveLogPath = null;
}
if (typeof resolveLogPath !== 'function') {
  // Same semantics as lib/usage.js resolveLogPath (kept in sync manually).
  resolveLogPath = (envValue, defaultPath) => {
    if (envValue === undefined || envValue === null || envValue === '') return defaultPath;
    if (/^(0|off|false|no|none)$/i.test(String(envValue).trim())) return null;
    return path.resolve(String(envValue));
  };
}

const HELP = `Usage: node scripts/usage-report.js [options]
       npm run usage [-- <options>]

Report bridge token usage by local day and by quota window per platform.

Options:
  --file <path>      Usage log file (default: usage.jsonl in the bridge's state folder;
                     env BRIDGE_USAGE_LOG overrides the default)
  --days <N>         Only the last N local days, today included (default: all)
  --platform <name>  Only platforms whose name contains <name>
                     (case-insensitive substring)
  --account <name>   Only accounts whose name contains <name>
                     (case-insensitive substring)
  --by-account       Also group usage and quota windows by platform and account
  --json             Machine-readable JSON output of the same data
  --by-source        Group prompt composition by source (openai/anthropic)
                     in addition to platform and model
  -h, --help         Show this help

Token numbers are estimates from character counts (ceil(chars/4)).`;

/* ---------- small helpers ---------- */

const pad2 = (n) => String(n).padStart(2, '0');

function parseDate(value) {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const d = new Date(value);
  return Number.isFinite(d.getTime()) ? d : null;
}

/** Local calendar date (YYYY-MM-DD) of a Date, in the local time zone. */
function localDateKey(date) {
  const d = date instanceof Date ? date : parseDate(date);
  if (!d) return null;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** Local date-time as `YYYY-MM-DD HH:MM`. */
function formatLocalDateTime(date) {
  const d = date instanceof Date ? date : parseDate(date);
  if (!d) return '';
  return `${localDateKey(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatNumber(n) {
  const v = Math.round(Number(n) || 0);
  const sign = v < 0 ? '-' : '';
  return sign + String(Math.abs(v)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** e.g. 5h12m, 45m, 30s, 2d1h12m. */
function formatDuration(ms) {
  const totalSeconds = Math.floor(Math.max(0, Number(ms) || 0) / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (days > 0) return `${days}d${hours}h${minutes}m`;
  if (hours > 0) return `${hours}h${minutes}m`;
  if (minutes > 0) return `${minutes}m`;
  return `${seconds}s`;
}

function numValue(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function isQuotaEvent(entry) {
  return !!entry && entry.type === 'quota_exceeded';
}

function isFailedRequest(entry) {
  return !!entry && !isQuotaEvent(entry) && entry.ok === false;
}

function usageNumbers(entry) {
  const u = (entry && entry.usage) || {};
  return {
    sent_tokens: numValue(u.sent_tokens),
    output_tokens: numValue(u.output_tokens),
    transcript_tokens: numValue(u.transcript_tokens),
    cache_read_input_tokens: numValue(u.cache_read_input_tokens)
  };
}

/* Prompt composition breakdown, as stored on usage lines written by the
 * bridge: token estimates under *_tokens keys. Character-key breakdowns are
 * also accepted and converted with ceil(chars/4), mirroring lib/usage.js. */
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

function breakdownTokensOf(entry) {
  const b = entry && entry.breakdown;
  if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
  const out = {};
  for (const k of BREAKDOWN_TOKEN_KEYS) out[k] = 0;
  if (BREAKDOWN_TOKEN_KEYS.some((k) => k in b)) {
    for (const k of BREAKDOWN_TOKEN_KEYS) out[k] = Math.max(0, numValue(b[k]));
    return out;
  }
  if (Object.keys(BREAKDOWN_CHAR_TO_TOKEN).some((k) => k in b)) {
    for (const [charKey, tokenKey] of Object.entries(BREAKDOWN_CHAR_TO_TOKEN)) {
      out[tokenKey] = Math.ceil(Math.max(0, numValue(b[charKey])) / 4);
    }
    return out;
  }
  return null;
}

/* ---------- parsing ---------- */

/**
 * Parse JSONL text into entries.
 *
 * Returns `{ entries, skipped, corrupt }` where `entries` are the parsed
 * objects in file order, `skipped` counts every line that was not kept
 * (blank lines, unparsable lines, non-object lines and lines without a
 * valid `at` timestamp) and `corrupt` counts the non-blank lines among
 * those. A trailing newline at end of file is not counted as a blank line.
 */
function parseLines(text) {
  const entries = [];
  let skipped = 0;
  let corrupt = 0;
  if (text === undefined || text === null) return { entries, skipped, corrupt };
  let body = String(text);
  if (body.charCodeAt(0) === 0xfeff) body = body.slice(1);
  if (body === '') return { entries, skipped, corrupt };

  const lines = body.split(/\r\n|\r|\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  for (const line of lines) {
    if (line.trim() === '') {
      skipped++;
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      skipped++;
      corrupt++;
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !parseDate(parsed.at)) {
      skipped++;
      corrupt++;
      continue;
    }
    entries.push(parsed);
  }
  return { entries, skipped, corrupt };
}

function firstNumber(obj, keys) {
  for (const k of keys) {
    if (obj && typeof obj[k] === 'number' && Number.isFinite(obj[k])) return obj[k];
  }
  return undefined;
}

/** Accept a parseLines() result, a bare entries array, or opts overrides. */
function unwrapEntries(entries, opts) {
  let list = [];
  let skipped;
  let corrupt;
  if (Array.isArray(entries)) {
    list = entries;
    skipped = firstNumber(entries, ['skipped', 'skippedLines']);
    corrupt = firstNumber(entries, ['corrupt', 'corruptLines']);
  } else if (entries && typeof entries === 'object') {
    if (Array.isArray(entries.entries)) list = entries.entries;
    else if (Array.isArray(entries.lines)) list = entries.lines;
    skipped = firstNumber(entries, ['skipped', 'skippedLines']);
    corrupt = firstNumber(entries, ['corrupt', 'corruptLines']);
  }
  const optSkipped = firstNumber(opts, ['skipped', 'skippedLines']);
  const optCorrupt = firstNumber(opts, ['corrupt', 'corruptLines']);
  if (optSkipped !== undefined) skipped = optSkipped;
  if (optCorrupt !== undefined) corrupt = optCorrupt;
  return { list, skipped: skipped || 0, corrupt: corrupt || 0 };
}

/* ---------- report building (pure) ---------- */

function emptyDayTotals() {
  return {
    ok: 0,
    failed: 0,
    sent_tokens: 0,
    output_tokens: 0,
    transcript_tokens: 0,
    cache_read_input_tokens: 0,
    fixes: 0,
    quota_events: 0
  };
}

/**
 * Build the report data from parsed entries.
 *
 * @param {Array|{entries: Array, skipped?: number, corrupt?: number}} entries
 *   Output of parseLines(), or a bare array of entry objects.
 * @param {object} [opts]
 * @param {number} [opts.days]      Only the last N local days (today included).
 * @param {string} [opts.platform]  Case-insensitive platform substring filter.
 * @param {string} [opts.account]   Case-insensitive account substring filter.
 * @param {boolean} [opts.byAccount] Also group usage and quota windows by
 *   platform + account (auto-enabled when any entry carries an account).
 * @param {boolean} [opts.bySource] Also group prompt composition by the
 *   entry source (openai/anthropic/...).
 * @param {Date|string|number} [opts.now]  "Now" for the open window, the
 *   --days cutoff and generatedAt. Defaults to the current time.
 * @returns {{generatedAt: string, skipped: number, corrupt: number,
 *   filters: {days: number|null, platform: string|null, account: string|null,
 *   bySource: boolean, byAccount: boolean},
 *   byDay: Array, totals: object, windows: Array, quotaEstimates: Array,
 *   composition: {skipped: number, rows: Array, totals: Array},
 *   byAccount?: Array, byAccountDay?: Array}}
 *
 * Windows are computed per platform in entry order: a window starts at the
 * first request after the previous quota event of that platform (or at the
 * first request in the file) and ends at the next quota event; the last
 * window is open. After a quota event, failed requests (the harness
 * retrying with `error: "quota_exceeded"`) stay in the just-closed window;
 * a new window starts at the first successful request after the event.
 * `requests` on a window / in the estimate is ok + failed.
 */
function buildReport(entries, opts = {}) {
  const options = opts || {};
  const unwrapped = unwrapEntries(entries, options);
  let skipped = unwrapped.skipped;
  let corrupt = unwrapped.corrupt;

  let now;
  if (options.now !== undefined && options.now !== null) {
    now = parseDate(options.now);
    if (!now) throw new TypeError('opts.now must be a valid date');
  } else {
    now = new Date();
  }

  let days = null;
  if (options.days !== undefined && options.days !== null) {
    days = Number(options.days);
    if (!Number.isInteger(days) || days < 1) {
      throw new RangeError('--days must be a positive integer');
    }
  }
  const platformFilter =
    options.platform === undefined || options.platform === null || String(options.platform) === ''
      ? null
      : String(options.platform);
  const needle = platformFilter ? platformFilter.toLowerCase() : null;
  const accountFilter =
    options.account === undefined || options.account === null || String(options.account) === ''
      ? null
      : String(options.account);
  const accountNeedle = accountFilter ? accountFilter.toLowerCase() : null;
  const bySource = Boolean(options.bySource || options['by-source'] || options.by_source);
  const byAccountOpt = Boolean(options.byAccount || options['by-account'] || options.by_account);
  const cutoffMs =
    days === null ? null : new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1)).getTime();

  const prepared = [];
  for (const entry of unwrapped.list) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      skipped++;
      corrupt++;
      continue;
    }
    const date = parseDate(entry.at);
    if (!date) {
      skipped++;
      corrupt++;
      continue;
    }
    const rawPlatform = entry.platform === undefined || entry.platform === null ? '' : String(entry.platform);
    if (needle && !rawPlatform.toLowerCase().includes(needle)) continue;
    const rawAccount =
      entry.account === undefined || entry.account === null ? '' : String(entry.account).trim();
    if (accountNeedle && !rawAccount.toLowerCase().includes(accountNeedle)) continue;
    if (cutoffMs !== null && date.getTime() < cutoffMs) continue;
    prepared.push({
      entry,
      date,
      platform: rawPlatform === '' ? 'unknown' : rawPlatform,
      account: rawAccount === '' ? null : rawAccount,
      quota: isQuotaEvent(entry),
      failed: isFailedRequest(entry)
    });
  }
  const includeAccounts = byAccountOpt || prepared.some((p) => p.account);

  // --- A. by day (local date) ---
  const dayMap = new Map();
  const totals = emptyDayTotals();
  for (const p of prepared) {
    const key = localDateKey(p.date);
    let row = dayMap.get(key);
    if (!row) {
      row = { date: key, ...emptyDayTotals() };
      dayMap.set(key, row);
    }
    if (p.quota) {
      row.quota_events++;
      totals.quota_events++;
      continue;
    }
    const u = usageNumbers(p.entry);
    const fixes = numValue(p.entry.fixes);
    if (p.failed) {
      row.failed++;
      totals.failed++;
    } else {
      row.ok++;
      totals.ok++;
    }
    for (const target of [row, totals]) {
      target.sent_tokens += u.sent_tokens;
      target.output_tokens += u.output_tokens;
      target.transcript_tokens += u.transcript_tokens;
      target.cache_read_input_tokens += u.cache_read_input_tokens;
      target.fixes += fixes;
    }
  }
  const byDay = [...dayMap.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  // --- A2. by platform + account (summary and per day) ---
  // Entries without an account group under 'unknown'. The rows are only
  // attached to the report when --by-account is given or the log carries
  // accounts at all (see includeAccounts above).
  const accountDayMap = new Map();
  const accountMap = new Map();
  for (const p of prepared) {
    const account = p.account || 'unknown';
    const date = localDateKey(p.date);
    const dayKey = `${date}\0${p.platform}\0${account}`;
    let dayRow = accountDayMap.get(dayKey);
    if (!dayRow) {
      dayRow = { date, platform: p.platform, account, ...emptyDayTotals() };
      accountDayMap.set(dayKey, dayRow);
    }
    const summaryKey = `${p.platform}\0${account}`;
    let summary = accountMap.get(summaryKey);
    if (!summary) {
      summary = { platform: p.platform, account, days: 0, ...emptyDayTotals() };
      accountMap.set(summaryKey, summary);
    }
    if (p.quota) {
      dayRow.quota_events++;
      summary.quota_events++;
      continue;
    }
    const u = usageNumbers(p.entry);
    const fixes = numValue(p.entry.fixes);
    if (p.failed) {
      dayRow.failed++;
      summary.failed++;
    } else {
      dayRow.ok++;
      summary.ok++;
    }
    for (const target of [dayRow, summary]) {
      target.sent_tokens += u.sent_tokens;
      target.output_tokens += u.output_tokens;
      target.transcript_tokens += u.transcript_tokens;
      target.cache_read_input_tokens += u.cache_read_input_tokens;
      target.fixes += fixes;
    }
  }
  const cmpAccount = (a, b) =>
    a.platform < b.platform
      ? -1
      : a.platform > b.platform
        ? 1
        : a.account < b.account
          ? -1
          : a.account > b.account
            ? 1
            : 0;
  const byAccountDay = [...accountDayMap.values()].sort(
    (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : cmpAccount(a, b))
  );
  const byAccount = [...accountMap.values()]
    .map((s) => {
      const days = byAccountDay.filter((d) => d.platform === s.platform && d.account === s.account).length;
      return {
        platform: s.platform,
        account: s.account,
        days,
        ok: s.ok,
        failed: s.failed,
        avg_ok_per_day: days ? Math.round(s.ok / days) : 0,
        avg_sent_tokens_per_day: days ? Math.round(s.sent_tokens / days) : 0,
        sent_tokens: s.sent_tokens,
        output_tokens: s.output_tokens,
        transcript_tokens: s.transcript_tokens,
        cache_read_input_tokens: s.cache_read_input_tokens,
        fixes: s.fixes,
        quota_events: s.quota_events
      };
    })
    .sort(cmpAccount);

  // --- B. quota windows per platform (+ account when logged) ---
  const states = new Map();
  const stateFor = (platform, account) => {
    const key = account ? `${platform}\0${account}` : platform;
    let s = states.get(key);
    if (!s) {
      s = { platform, account: account || null, windows: [], current: null, lastClosed: null, awaitingFirstSuccess: false };
      states.set(key, s);
    }
    return s;
  };
  const startWindow = (state, startMs) => {
    const w = {
      platform: state.platform,
      ...(state.account ? { account: state.account } : {}),
      startMs,
      endMs: null,
      ended_in_quota: false,
      ok: 0,
      failed: 0,
      sent_tokens: 0,
      output_tokens: 0
    };
    state.windows.push(w);
    state.current = w;
    state.awaitingFirstSuccess = false;
    return w;
  };
  const addToWindow = (w, p) => {
    const u = usageNumbers(p.entry);
    if (p.failed) w.failed++;
    else w.ok++;
    w.sent_tokens += u.sent_tokens;
    w.output_tokens += u.output_tokens;
  };

  for (const p of prepared) {
    const state = stateFor(p.platform, p.account);
    if (p.quota) {
      if (state.current) {
        state.current.endMs = p.date.getTime();
        state.current.ended_in_quota = true;
        state.lastClosed = state.current;
        state.current = null;
      }
      // A quota event with no collecting window (file starts with one, or
      // several quota events in a row) closes nothing; the next window
      // still starts at the first successful request after it.
      state.awaitingFirstSuccess = true;
      continue;
    }
    if (!state.current) {
      if (state.awaitingFirstSuccess && state.lastClosed && p.failed) {
        // Retries after a quota event belong to the closed window.
        addToWindow(state.lastClosed, p);
        continue;
      }
      startWindow(state, p.date.getTime());
    }
    addToWindow(state.current, p);
  }

  const nowMs = now.getTime();
  const windows = [];
  for (const state of states.values()) {
    for (const w of state.windows) {
      const endForDuration = w.ended_in_quota ? w.endMs : nowMs;
      windows.push({
        platform: w.platform,
        ...(w.account ? { account: w.account } : {}),
        start: new Date(w.startMs).toISOString(),
        end: w.ended_in_quota ? new Date(w.endMs).toISOString() : null,
        open: !w.ended_in_quota,
        ended_in_quota: w.ended_in_quota,
        duration_ms: Math.max(0, Math.round(endForDuration - w.startMs)),
        ok: w.ok,
        failed: w.failed,
        requests: w.ok + w.failed,
        sent_tokens: w.sent_tokens,
        output_tokens: w.output_tokens
      });
    }
  }

  // Rough per-platform (and account) quota estimate from closed windows.
  const closedByPlatform = new Map();
  for (const w of windows) {
    if (!w.ended_in_quota) continue;
    const key = w.account ? `${w.platform}\0${w.account}` : w.platform;
    let group = closedByPlatform.get(key);
    if (!group) closedByPlatform.set(key, (group = { platform: w.platform, account: w.account || null, closed: [] }));
    group.closed.push(w);
  }
  const quotaEstimates = [];
  for (const { platform, account, closed } of closedByPlatform.values()) {
    if (closed.length < 2) continue;
    const reqs = closed.map((w) => w.requests);
    const sents = closed.map((w) => w.sent_tokens);
    const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
    quotaEstimates.push({
      platform,
      ...(account ? { account } : {}),
      closed_windows: closed.length,
      avg_requests: Math.round(mean(reqs)),
      min_requests: Math.min(...reqs),
      avg_sent_tokens: Math.round(mean(sents)),
      min_sent_tokens: Math.min(...sents)
    });
  }

  // --- C. prompt composition by platform + model (+ source) ---
  // Request lines carrying a breakdown, split into full (thread != continue)
  // and delta (thread === 'continue') rows per group. Quota events are not
  // requests and never count here; request lines without a breakdown are
  // ignored and counted in composition.skipped.
  const emptyCompSums = () => ({
    requests: 0,
    sent_tokens: 0,
    system_tokens: 0,
    tools_tokens: 0,
    tool_results_tokens: 0,
    conversation_tokens: 0,
    framing_tokens: 0
  });
  const compRow = (ids, kind, sums) => {
    const n = sums.requests || 1;
    const avg = (v) => Math.round(v / n);
    const share = (v) => (sums.sent_tokens > 0 ? Math.round((v / sums.sent_tokens) * 100) : 0);
    return {
      platform: ids.platform,
      model: ids.model,
      served_model: ids.served_model,
      source: ids.source,
      kind,
      requests: sums.requests,
      avg_sent_tokens: avg(sums.sent_tokens),
      avg_system_tokens: avg(sums.system_tokens),
      avg_tools_tokens: avg(sums.tools_tokens),
      avg_tool_results_tokens: avg(sums.tool_results_tokens),
      avg_conversation_tokens: avg(sums.conversation_tokens),
      avg_framing_tokens: avg(sums.framing_tokens),
      system_share_pct: share(sums.system_tokens),
      tools_share_pct: share(sums.tools_tokens)
    };
  };
  const compGroups = new Map();
  const compTotalsByKind = { full: emptyCompSums(), delta: emptyCompSums() };
  let compositionSkipped = 0;
  for (const p of prepared) {
    if (p.quota) continue;
    const b = breakdownTokensOf(p.entry);
    if (!b) {
      compositionSkipped++;
      continue;
    }
    const modelStr =
      p.entry.model === undefined || p.entry.model === null || String(p.entry.model) === ''
        ? 'unknown'
        : String(p.entry.model);
    const sourceStr =
      p.entry.source === undefined || p.entry.source === null || String(p.entry.source) === ''
        ? 'unknown'
        : String(p.entry.source);
    const kind = p.entry.thread === 'continue' ? 'delta' : 'full';
    const key = `${p.platform}\0${modelStr}\0${bySource ? sourceStr : ''}`;
    let group = compGroups.get(key);
    if (!group) {
      group = {
        platform: p.platform,
        model: modelStr,
        source: bySource ? sourceStr : null,
        servedValues: new Set(),
        kinds: new Map()
      };
      compGroups.set(key, group);
    }
    if (typeof p.entry.served_model === 'string' && p.entry.served_model !== '') {
      group.servedValues.add(p.entry.served_model);
    }
    let sums = group.kinds.get(kind);
    if (!sums) group.kinds.set(kind, (sums = emptyCompSums()));
    const sent = usageNumbers(p.entry).sent_tokens;
    for (const target of [sums, compTotalsByKind[kind]]) {
      target.requests++;
      target.sent_tokens += sent;
      for (const k of BREAKDOWN_TOKEN_KEYS) target[k] += b[k] || 0;
    }
  }
  const compositionRows = [];
  for (const group of compGroups.values()) {
    let servedModel = null;
    if (group.servedValues.size === 1) {
      const only = [...group.servedValues][0];
      if (only !== group.model) servedModel = only;
    }
    const ids = { platform: group.platform, model: group.model, served_model: servedModel, source: group.source };
    for (const kind of ['full', 'delta']) {
      const sums = group.kinds.get(kind);
      if (!sums) continue;
      compositionRows.push(compRow(ids, kind, sums));
    }
  }
  const compositionTotals = [];
  for (const kind of ['full', 'delta']) {
    const sums = compTotalsByKind[kind];
    if (!sums.requests) continue;
    // Totals aggregate every source when grouping by source, so source is null.
    compositionTotals.push(compRow({ platform: 'Total', model: null, served_model: null, source: null }, kind, sums));
  }
  const composition = { skipped: compositionSkipped, rows: compositionRows, totals: compositionTotals };

  const report = {
    generatedAt: now.toISOString(),
    skipped,
    corrupt,
    filters: { days, platform: platformFilter, account: accountFilter, bySource, byAccount: includeAccounts },
    byDay,
    totals,
    windows,
    quotaEstimates,
    composition
  };
  if (includeAccounts) {
    report.byAccount = byAccount;
    report.byAccountDay = byAccountDay;
  }
  return report;
}

/* ---------- text formatting ---------- */

function renderTable(headers, rows) {
  const widths = headers.map((h, i) => {
    let w = String(h).length;
    for (const r of rows) w = Math.max(w, String(r[i]).length);
    return w;
  });
  const line = (cells) => cells.map((c, i) => String(c).padEnd(widths[i])).join('  ').trimEnd();
  return [line(headers), widths.map((w) => '-'.repeat(w)).join('  '), ...rows.map(line)];
}

function zeroTotalsOf(report) {
  if (report && report.totals) return { ...emptyDayTotals(), ...report.totals };
  const t = emptyDayTotals();
  const days = (report && (report.byDay || report.days)) || [];
  for (const d of days) {
    for (const k of Object.keys(t)) t[k] += numValue(d[k]);
  }
  return t;
}

function formatTextReport(report, opts = {}) {
  const options = opts || {};
  const byDay = report.byDay || report.days || [];
  const windows = report.windows || report.byWindow || [];
  const estimates = report.quotaEstimates || report.estimates || [];
  const totals = zeroTotalsOf(report);
  const skipped = firstNumber(report, ['skipped', 'skippedLines']) || 0;
  // Prompt composition (section C): tolerate a bare rows array as well as
  // the {skipped, rows, totals} object buildReport produces.
  let compRows = [];
  let compTotals = [];
  let compSkipped = 0;
  if (Array.isArray(report.composition)) {
    compRows = report.composition;
    compTotals = report.compositionTotals || [];
    compSkipped = firstNumber(report, ['compositionSkipped']) || 0;
  } else if (report.composition && typeof report.composition === 'object') {
    compRows = report.composition.rows || [];
    compTotals = report.composition.totals || [];
    compSkipped = numValue(report.composition.skipped);
  }
  const compBySource =
    (report.filters && report.filters.bySource) ||
    compRows.some((r) => r && r.source !== undefined && r.source !== null) ||
    compTotals.some((r) => r && r.source !== undefined && r.source !== null);

  let timeZone = 'local';
  try {
    timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'local';
  } catch {
    timeZone = 'local';
  }

  const lines = [];
  lines.push(options.file ? `Usage report: ${options.file}` : 'Usage report');
  lines.push(`Time zone: ${timeZone}`);
  lines.push('');

  lines.push('By day (local date)');
  const dayHeaders = [
    'Date',
    'OK',
    'Failed',
    'Sent tokens',
    'Output tokens',
    'Transcript tokens',
    'Cache read tokens',
    'Fixes',
    'Quota events'
  ];
  const dayRow = (d, label) => [
    label || d.date,
    formatNumber(d.ok),
    formatNumber(d.failed),
    formatNumber(d.sent_tokens),
    formatNumber(d.output_tokens),
    formatNumber(d.transcript_tokens),
    formatNumber(d.cache_read_input_tokens),
    formatNumber(d.fixes),
    formatNumber(d.quota_events)
  ];
  lines.push(...renderTable(dayHeaders, [...byDay.map((d) => dayRow(d)), dayRow(totals, 'Total')]));
  lines.push('');

  const byAccount = report.byAccount || [];
  const byAccountDay = report.byAccountDay || [];
  if (byAccount.length > 0) {
    lines.push('By platform & account (summary)');
    const headers = [
      'Platform',
      'Account',
      'Days',
      'OK',
      'Failed',
      'Avg OK/day',
      'Avg sent tokens/day',
      'Sent tokens',
      'Output tokens',
      'Transcript tokens',
      'Cache read tokens',
      'Fixes',
      'Quota events'
    ];
    const rows = byAccount.map((a) => [
      a.platform,
      a.account,
      formatNumber(a.days),
      formatNumber(a.ok),
      formatNumber(a.failed),
      formatNumber(a.avg_ok_per_day),
      formatNumber(a.avg_sent_tokens_per_day),
      formatNumber(a.sent_tokens),
      formatNumber(a.output_tokens),
      formatNumber(a.transcript_tokens),
      formatNumber(a.cache_read_input_tokens),
      formatNumber(a.fixes),
      formatNumber(a.quota_events)
    ]);
    lines.push(...renderTable(headers, rows));
    lines.push('');
  }
  if (byAccountDay.length > 0) {
    lines.push('By platform & account (per day)');
    const headers = [
      'Date',
      'Platform',
      'Account',
      'OK',
      'Failed',
      'Sent tokens',
      'Output tokens',
      'Transcript tokens',
      'Cache read tokens',
      'Fixes',
      'Quota events'
    ];
    const rows = byAccountDay.map((d) => [
      d.date,
      d.platform,
      d.account,
      formatNumber(d.ok),
      formatNumber(d.failed),
      formatNumber(d.sent_tokens),
      formatNumber(d.output_tokens),
      formatNumber(d.transcript_tokens),
      formatNumber(d.cache_read_input_tokens),
      formatNumber(d.fixes),
      formatNumber(d.quota_events)
    ]);
    lines.push(...renderTable(headers, rows));
    lines.push('');
  }

  lines.push('By quota window (per platform)');
  if (windows.length === 0) {
    lines.push('(no quota windows)');
  } else {
    const hasWindowAccount = windows.some((w) => w && w.account);
    const headers = [
      'Platform',
      ...(hasWindowAccount ? ['Account'] : []),
      'Start',
      'End',
      'Duration',
      'OK',
      'Failed',
      'Sent tokens',
      'Output tokens',
      'Ended in quota'
    ];
    const rows = windows.map((w) => [
      w.platform,
      ...(hasWindowAccount ? [w.account || ''] : []),
      formatLocalDateTime(w.start),
      w.end ? formatLocalDateTime(w.end) : 'open',
      formatDuration(w.duration_ms),
      formatNumber(w.ok),
      formatNumber(w.failed),
      formatNumber(w.sent_tokens),
      formatNumber(w.output_tokens),
      w.ended_in_quota ? 'yes' : 'no'
    ]);
    lines.push(...renderTable(headers, rows));
  }
  lines.push('');

  for (const w of windows) {
    if (!w.ended_in_quota) continue;
    const requests = typeof w.requests === 'number' ? w.requests : numValue(w.ok) + numValue(w.failed);
    lines.push(
      `${w.platform} hit its quota after ${formatNumber(requests)} requests ` +
        `(~${formatNumber(w.sent_tokens)} tokens sent) in ${formatDuration(w.duration_ms)}`
    );
  }
  for (const e of estimates) {
    lines.push(
      `${e.platform} quota estimate (from ${formatNumber(e.closed_windows)} closed windows): ` +
        `average ${formatNumber(e.avg_requests)} requests and ~${formatNumber(e.avg_sent_tokens)} sent tokens per window; ` +
        `minimum ${formatNumber(e.min_requests)} requests and ~${formatNumber(e.min_sent_tokens)} sent tokens per window.`
    );
  }
  lines.push('');
  lines.push('C. Prompt composition by provider and model');
  if (compRows.length === 0 && compTotals.length === 0) {
    lines.push('(no prompt composition data)');
  } else {
    const headers = [
      'Platform',
      'Model',
      ...(compBySource ? ['Source'] : []),
      'Kind',
      'Requests',
      'Avg sent tokens',
      'Avg system tokens',
      'Avg tools tokens',
      'Avg tool results tokens',
      'Avg conversation tokens',
      'System share (%)',
      'Tools share (%)'
    ];
    const compLine = (r, isTotal) => {
      const modelLabel = isTotal
        ? ''
        : `${r.model || 'unknown'}${r.served_model && r.served_model !== r.model ? ` (${r.served_model})` : ''}`;
      return [
        r.platform || (isTotal ? 'Total' : 'unknown'),
        modelLabel,
        ...(compBySource ? [r.source || ''] : []),
        r.kind || '',
        formatNumber(r.requests),
        formatNumber(r.avg_sent_tokens),
        formatNumber(r.avg_system_tokens),
        formatNumber(r.avg_tools_tokens),
        formatNumber(r.avg_tool_results_tokens),
        formatNumber(r.avg_conversation_tokens),
        `${formatNumber(r.system_share_pct)}%`,
        `${formatNumber(r.tools_share_pct)}%`
      ];
    };
    const tableRows = [
      ...compRows.map((r) => compLine(r, false)),
      ...compTotals.map((r) => compLine({ ...r, platform: r.platform || 'Total' }, true))
    ];
    lines.push(...renderTable(headers, tableRows));
  }
  lines.push(
    `Skipped ${formatNumber(compSkipped)} request line(s) without a prompt breakdown (older lines).`
  );
  lines.push(
    'Token numbers are estimates from character counts (ceil(chars/4)), not exact counts reported by the webchat; ' +
      'treat the quota estimate as rough.'
  );
  lines.push(`Skipped ${formatNumber(skipped)} blank/corrupt line(s).`);
  return lines.join('\n');
}

/* ---------- CLI ---------- */

function parseArgs(argv) {
  const args = {
    file: undefined,
    days: undefined,
    platform: undefined,
    account: undefined,
    json: false,
    help: false,
    bySource: false,
    byAccount: false
  };
  const list = Array.isArray(argv) ? argv : [];
  const valueAfter = (i, flag) => {
    if (i + 1 >= list.length) throw new Error(`${flag} requires a value`);
    return list[i + 1];
  };
  for (let i = 0; i < list.length; i++) {
    const arg = String(list[i]);
    if (arg === '-h' || arg === '--help') {
      args.help = true;
    } else if (arg === '--json') {
      args.json = true;
    } else if (arg === '--by-source' || arg === '--bySource') {
      args.bySource = true;
    } else if (arg === '--by-account' || arg === '--byAccount') {
      args.byAccount = true;
    } else if (arg === '--file') {
      args.file = valueAfter(i, '--file');
      i++;
    } else if (arg.startsWith('--file=')) {
      args.file = arg.slice('--file='.length);
    } else if (arg === '--days') {
      args.days = valueAfter(i, '--days');
      i++;
    } else if (arg.startsWith('--days=')) {
      args.days = arg.slice('--days='.length);
    } else if (arg === '--platform') {
      args.platform = valueAfter(i, '--platform');
      i++;
    } else if (arg.startsWith('--platform=')) {
      args.platform = arg.slice('--platform='.length);
    } else if (arg === '--account') {
      args.account = valueAfter(i, '--account');
      i++;
    } else if (arg.startsWith('--account=')) {
      args.account = arg.slice('--account='.length);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (args.days !== undefined) {
    const days = Number(args.days);
    if (!Number.isInteger(days) || days < 1) throw new Error('--days must be a positive integer');
    args.days = days;
  }
  return args;
}

function resolveInputFile(args) {
  if (args.file !== undefined && args.file !== null && String(args.file) !== '') {
    return { filePath: path.resolve(String(args.file)), displayPath: String(args.file), disabled: false };
  }
  const defaultPath = statePath('usage.jsonl');
  const resolved = resolveLogPath(process.env.BRIDGE_USAGE_LOG, defaultPath);
  if (resolved === null) {
    return { filePath: null, displayPath: defaultPath, disabled: true };
  }
  const envValue = process.env.BRIDGE_USAGE_LOG;
  const displayPath =
    envValue === undefined || envValue === null || String(envValue).trim() === ''
      ? defaultPath
      : String(envValue);
  return { filePath: resolved, displayPath, disabled: false };
}

function emptyJsonReport(args, now) {
  const report = {
    generatedAt: (now || new Date()).toISOString(),
    skipped: 0,
    corrupt: 0,
    filters: {
      days: args && args.days !== undefined ? args.days : null,
      platform: args && args.platform ? String(args.platform) : null,
      account: args && args.account ? String(args.account) : null,
      bySource: Boolean(args && args.bySource),
      byAccount: Boolean(args && args.byAccount)
    },
    byDay: [],
    totals: emptyDayTotals(),
    windows: [],
    quotaEstimates: [],
    composition: { skipped: 0, rows: [], totals: [] }
  };
  if (args && args.byAccount) {
    report.byAccount = [];
    report.byAccountDay = [];
  }
  return report;
}

function printNoData(message, args) {
  // Missing/empty is a one-line message even in --json mode; there it is a
  // compact one-line JSON document with the same keys as a normal report.
  if (args.json) console.log(JSON.stringify(emptyJsonReport(args)));
  else console.log(message);
}

function main(argv) {
  let args;
  try {
    args = parseArgs(argv === undefined ? process.argv.slice(2) : argv);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    console.error(HELP);
    return 2;
  }
  if (args.help) {
    console.log(HELP);
    return 0;
  }

  const { filePath, displayPath, disabled } = resolveInputFile(args);
  if (disabled || !filePath) {
    printNoData('No usage log configured (BRIDGE_USAGE_LOG disables it); nothing to report.', args);
    return 0;
  }

  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      printNoData(`No usage data found at ${displayPath}; nothing to report.`, args);
      return 0;
    }
    console.error(`Error reading ${displayPath}: ${err.message}`);
    return 1;
  }

  if (text.trim() === '') {
    printNoData(`No usage data in ${displayPath}; nothing to report.`, args);
    return 0;
  }

  const parsed = parseLines(text);
  const report = buildReport(parsed, {
    days: args.days,
    platform: args.platform,
    account: args.account,
    bySource: args.bySource,
    byAccount: args.byAccount,
    now: new Date()
  });
  if (args.json) console.log(JSON.stringify(report, null, 2));
  else console.log(formatTextReport(report, { file: displayPath }));
  return 0;
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = {
  parseLines,
  buildReport,
  formatTextReport,
  parseArgs,
  localDateKey,
  formatLocalDateTime,
  formatDuration,
  formatNumber,
  isQuotaEvent,
  isFailedRequest,
  main
};
