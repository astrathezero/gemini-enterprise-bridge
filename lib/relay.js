'use strict';

const DEFAULT_PLANNER = 'opencode/gemini-bridge/gemini-enterprise';
const CODER_DEEPSEEK = 'opencode/opencode-go/deepseek-v4.1-flash';
const CODER_EMBER = 'opencode/opencode-go/muse-ember-1.1';
const CODER_DEEPSEEK_FREE = 'opencode/opencode/deepseek-v4.1-flash-free';
const CODER_HYDROGEN = 'opencode/gemini-bridge/gemini-enterprise-hydrogen';
const HYDROGEN_SOFT_CAP_TOKENS = 500000;
// Hydrogen soft cap resets daily at 15:00 Bangkok (UTC+7), which is 08:00 UTC.
const HYDROGEN_CYCLE_START_UTC_HOUR = 8;
const DEFAULT_CODER = CODER_DEEPSEEK_FREE;
const MONTHLY_RESERVE_PCT = 2;
// Above this usable monthly perDay in green zone, Hydrogen is skipped to keep Gemini Enterprise quota for Neon and Carbon.
const HYDROGEN_SKIP_PER_DAY_PCT = 3.5;
// Hydrogen (daily soft cap since 15:00 Bangkok, see hydrogenUsageCycle), then the Paid Go overflow.
const DEFAULT_CODER_FALLBACKS = [
  CODER_HYDROGEN, CODER_DEEPSEEK, CODER_EMBER
];
const DEFAULT_CODER_FALLBACK = CODER_HYDROGEN;
const DEFAULT_CODER_FREE_FALLBACKS = [
  CODER_DEEPSEEK_FREE
];
const DEFAULT_BRIDGE = 'http://localhost:8765';
const DEFAULT_TIMEOUT = '15m';
const WEEKLY_LOW_REMAINING_PCT = 25;
const ZONE_GREEN_FACTOR = 1.5;
const FREE_SOFT_GUARD_RATIO = 0.8;
const SNAPSHOT_WINDOW_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

const USAGE = `Usage: npm run relay -- "<task>" [options]

Relay a task through two Paseo agents: a planner (Gemini Enterprise by
default, read-only plan mode) writes the plan, a coder agent implements it.

Arguments:
  <task>                 Task description, any language (all bare words joined)

Options:
  --cwd <dir>            Project directory (default: current directory)
  --planner <provider>   Planner provider/model (default: ${DEFAULT_PLANNER})
  --coder <provider>     Coder provider/model (default: ${DEFAULT_CODER} ->
                         Hydrogen (daily soft cap since 15:00 Bangkok, skipped
                         in green zone when usable monthly perDay >
                         ${HYDROGEN_SKIP_PER_DAY_PCT}%) -> Paid Go overflow by
                         OpenCode Go quota zone and Bangkok time; see Quota
                         rule below). Daily Free First for every zone:
                         branches start with ${DEFAULT_CODER}, then
                         ${CODER_HYDROGEN} while its sent tokens since 15:00
                         Bangkok stay below ${HYDROGEN_SOFT_CAP_TOKENS} (unless
                         green zone usable monthly perDay >
                         ${HYDROGEN_SKIP_PER_DAY_PCT}%, when Hydrogen is
                         skipped and reserved for Neon and Carbon), before any
                         paid attempt, then the paid overflow for that zone
                         and Bangkok time. Run paseo usage --json, read the
                         opencode-go entry's monthly and weekly
                         remainingPct/resetsAt, keep a 7-day snapshot history
                         of monthly remainingPct, and pick a zone: red ->
                         ${CODER_EMBER} then
                         ${CODER_DEEPSEEK}; yellow ->
                         time-based paid overflow (peak Monday-Friday
                         08:00-11:00 and 13:00-17:00 Bangkok time ->
                         ${CODER_EMBER}, otherwise -> ${CODER_DEEPSEEK});
                         green -> full time-based chain
                         (off-peak ${CODER_DEEPSEEK} then ${CODER_EMBER};
                         peak ${CODER_EMBER} then ${CODER_DEEPSEEK}). After
                         the configured attempts the clean free opencode tail
                         runs
  --coder-fallback <p>   Coder fallback if the primary coder fails before
                         completion; single-entry chain with this provider
                         (default: next model in the active chain;
                         ${DEFAULT_CODER_FALLBACK} for the default chain;
                         off/none disables)
  --coder-fallbacks <p>  Ordered coder fallback chain, comma-separated
                         providers tried in order if the primary coder fails
                         before completion (default:
                         ${DEFAULT_CODER_FALLBACKS.join(',')} plus the active
                         quota-zone paid overflow chain; off/none disables)
  --coder-free-fallbacks <v>
                         Free opencode models tried after the configured
                         coder chain fails: a comma-separated list, or auto to
                         discover them with \`opencode models\`
                         (default: auto; off/none disables). Jev, iceman,
                         nemotron, tidepool, muse-ember, flint, hy4, and mimo
                         free ids are always excluded
  --bridge <url>         Bridge base URL for the status preflight
                         (default: ${DEFAULT_BRIDGE}; a full .../api/status URL also works)
  --yes                  Do not ask before sending the plan to the coder
  --plan-only            Only produce and save the plan; never call the coder
  --code-only            Skip the planner; treat <task> (or stdin when "-") as
                         a finished plan, run the coder, and print one report
                         (default timeout: 14m; cannot combine with
                         --plan-only or --review)
  --title <name>         Agent title suffix in --code-only mode ("code: <name>")
  --review               After coding, send the planner the diff (and --test
                         result) and loop on its verdict
  --rounds <n>           Max review rounds with --review (default: 1)
  --timeout <dur>        Paseo --wait-timeout for each run (default: ${DEFAULT_TIMEOUT},
                         or 14m total budget in --code-only mode)
  --test "<cmd>"         Command run before each review (or after coding in
                         --code-only mode, max 4m) (in --cwd)
  -h, --help             Show this help
  PASEO_BIN              Env: paseo binary path (default: paseo)
  RELAY_NOW_ISO          Env: ISO date/time used to pick the quota-aware
                         time-dependent default coder chain, for example
                         2026-12-21T02:00:00Z (default: current time)
  RELAY_USAGE_STATE_FILE Env: JSON snapshot history of monthly remainingPct
                         with timestamps (default:
                         ~/.cache/relay/opencode-go-usage.json). Snapshots
                         older than 7 days and snapshots before a monthly
                         reset are dropped
  RELAY_OPENCODE_GO_USAGE_JSON  Env: raw paseo usage --json output used
                         instead of running paseo usage --json (skips the
                         live paseo call, mainly for tests)
  RELAY_FREE_STATE_FILE  Env: persisted free-pool exhaustion and calibration
                         state (default:
                         ~/.cache/relay/opencode-free-state.json). Exhausted
                         pools reset at 00:00 UTC (07:00 Bangkok)
  RELAY_OPENCODE_STATS_JSON  Env: raw opencode stats --days 0 --models
                         --cost --json output used by the soft guard instead
                         of running opencode (empty or {} disables it)
  RELAY_FREE_STEP_LIMIT  Env: override the calibrated free-pool step limit
  RELAY_FREE_TOKEN_LIMIT Env: override the calibrated free-pool token limit
  RELAY_HYDROGEN_TOKEN_LIMIT Env: daily Hydrogen sent-token soft cap since
                         15:00 Bangkok (default: ${HYDROGEN_SOFT_CAP_TOKENS}); at or over the
                         cap Hydrogen is skipped to Paid Go. Usage is read
                         from BRIDGE_USAGE_LOG (default:
                         usage.jsonl in the bridge's state folder,
                         ~/.local/state/gemini-bridge; 0/off/false/no/none
                         disables the log, so nothing counts toward the cap)

Server work: a plan that uses ssh, scp, rsync, sftp, lftp or deploys goes to
  ${CODER_EMBER} first and skips ${CODER_HYDROGEN}, unless --coder is given.

Quota rule (adaptive, OpenCode Go):
  Daily Free First for all zones: branches start with ${DEFAULT_CODER}, then
  ${CODER_HYDROGEN} while its
  sent tokens since 15:00 Bangkok (from BRIDGE_USAGE_LOG, default
  usage.jsonl in the bridge's state folder) stay below
  ${HYDROGEN_SOFT_CAP_TOKENS}
  (RELAY_HYDROGEN_TOKEN_LIMIT overrides the cap), before any Paid Go overflow.
  At or over the cap Hydrogen is skipped straight to Paid Go, and a Hydrogen
  quota error is retried on the next account while the bridge has one with
  quota left, then marks it exhausted until the bridge's reset time (the next
  UTC midnight when the bridge does not tell). Quota
  data comes from paseo usage --json (sourceId opencode-go): monthly
  remainingPct/resetsAt and weekly remainingPct/resetsAt. A ${MONTHLY_RESERVE_PCT}%
  monthly reserve floor is kept: remainingPct at or below ${MONTHLY_RESERVE_PCT}%
  is always red, and perDay uses usablePct = remainingPct - ${MONTHLY_RESERVE_PCT}%
  divided by days until monthly resetsAt. Burn rate is the average monthly
  remainingPct drop per day over the last 7 days, computed from the local
  snapshot history; fewer than two usable snapshots means no burn rate.
  Zones:
    red    weekly remainingPct below ${WEEKLY_LOW_REMAINING_PCT} with more than 1 day until
           weekly reset, monthly remainingPct at or below ${MONTHLY_RESERVE_PCT}%, or
           perDay below the burn rate -> ${DEFAULT_CODER}, ${CODER_HYDROGEN},
           then ${CODER_EMBER} -> ${CODER_DEEPSEEK}, then free tail
    yellow perDay below burn rate x ${ZONE_GREEN_FACTOR} ->
           ${DEFAULT_CODER}, ${CODER_HYDROGEN}, then time-based paid overflow
           only (${CODER_EMBER} on peak, ${CODER_DEEPSEEK} otherwise), then
           free tail
    green  -> when usable monthly perDay > ${HYDROGEN_SKIP_PER_DAY_PCT}%, Hydrogen is
           skipped (reserved for Neon and Carbon), so the chain is
           ${DEFAULT_CODER} then full Bangkok time-based Paid Go chain
           (off-peak ${CODER_DEEPSEEK} then ${CODER_EMBER}; peak
           ${CODER_EMBER} then ${CODER_DEEPSEEK}), then free tail; otherwise
           ${CODER_HYDROGEN} sits between ${DEFAULT_CODER} and Paid Go.
           Monthly quota unavailable -> Daily Free First
           (${DEFAULT_CODER}, ${CODER_HYDROGEN}, then full Bangkok
           time-based Paid Go chain), then free tail
  With no burn rate history, the old rule applies: red when perDay is below 3,
  green otherwise. No monthly quota means green. Comparisons are strict
  less-than; the clean free opencode tail runs unchanged after the configured
  attempts. Free-pool exhaustion (a Free usage limit reached error) persists
  for the rest of the UTC day, and a soft guard (80% of the calibrated pool
  limit from opencode stats) can skip a pool earlier.

Exit codes:
  0  Success (or check passed / none given)
  1  Error, check failed, review not approved, or all coder models failed
  2  Invalid arguments or empty plan from stdin
  3  Coder agent still running after timeout (do not start another coder)

Examples:
  npm run relay -- "add a --json flag to the status command" --plan-only
  npm run relay -- "fix the flaky upload test" --yes
  npm run relay -- "add dark mode" --review --rounds 2 --test "npm test"
  npm run relay -- - --code-only --title "fix-bug" --test "npm test" < plan.md
`;

// --- arg parsing -----------------------------------------------------------

const VALUE_FLAGS = {
  '--cwd': 'cwd',
  '--planner': 'planner',
  '--coder': 'coder',
  '--coder-fallback': 'coderFallback',
  '--coder-fallbacks': 'coderFallbacks',
  '--coder-free-fallbacks': 'coderFreeFallbacks',
  '--bridge': 'bridge',
  '--title': 'title',
  '--rounds': 'rounds',
  '--timeout': 'timeout',
  '--test': 'testCommand'
};

const BOOL_FLAGS = {
  '--yes': 'yes',
  '--plan-only': 'planOnly',
  '--code-only': 'codeOnly',
  '--review': 'review',
  '--help': 'help',
  '-h': 'help'
};

/**
 * Parses relay argv (already stripped of `node script.js`).
 * Bare words are joined into the task. Throws with a clear message on
 * unknown flags, missing values, or a missing task (unless --help).
 */
function parseArgs(argv, now = new Date()) {
  const chain = coderChainForTime(now);
  const opts = {
    task: '',
    cwd: process.cwd(),
    planner: DEFAULT_PLANNER,
    coder: chain.coder,
    coderExplicit: false,
    coderFallbackExplicit: false,
    coderFallback: chain.fallbacks[0],
    coderFallbacks: [...chain.fallbacks],
    coderFreeFallbacks: 'auto',
    bridge: DEFAULT_BRIDGE,
    yes: false,
    planOnly: false,
    codeOnly: false,
    title: null,
    review: false,
    rounds: 1,
    timeout: DEFAULT_TIMEOUT,
    testCommand: null,
    help: false
  };
  let timeoutExplicit = false;
  const words = [];
  const args = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    let flag = arg;
    let inlineValue = null;
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flag = arg.slice(0, eq);
        inlineValue = arg.slice(eq + 1);
      }
    }
    if (Object.prototype.hasOwnProperty.call(BOOL_FLAGS, flag)) {
      if (inlineValue !== null) throw new Error(`relay: flag ${flag} takes no value`);
      opts[BOOL_FLAGS[flag]] = true;
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(VALUE_FLAGS, flag)) {
      let value = inlineValue;
      if (value === null) {
        if (i + 1 >= args.length) throw new Error(`relay: flag ${flag} needs a value`);
        value = args[++i];
      }
      if (value === '') throw new Error(`relay: flag ${flag} needs a value`);
      const key = VALUE_FLAGS[flag];
      if (key === 'coder') opts.coderExplicit = true;
      if (key === 'coderFallback' || key === 'coderFallbacks') opts.coderFallbackExplicit = true;
      if ((key === 'coderFallback' || key === 'coderFallbacks') && ['off', 'none'].includes(String(value).trim().toLowerCase())) {
        opts.coderFallbacks = [];
        opts.coderFallback = null;
      } else if (key === 'coderFallback') {
        opts.coderFallbacks = [value];
        opts.coderFallback = value;
      } else if (key === 'coderFallbacks') {
        const list = String(value).split(',').map((s) => s.trim()).filter(Boolean);
        opts.coderFallbacks = list;
        opts.coderFallback = list.length ? list[0] : null;
      } else if (key === 'coderFreeFallbacks') {
        const normalized = String(value).trim().toLowerCase();
        if (normalized === 'off' || normalized === 'none') {
          opts.coderFreeFallbacks = [];
        } else if (normalized === 'auto') {
          opts.coderFreeFallbacks = 'auto';
        } else {
          opts.coderFreeFallbacks = String(value).split(',').map((s) => s.trim()).filter(Boolean);
        }
      } else if (key === 'rounds') {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 1) throw new Error(`relay: --rounds must be a positive integer, got "${value}"`);
        opts.rounds = n;
      } else {
        if (key === 'timeout') timeoutExplicit = true;
        opts[key] = value;
      }
      continue;
    }
    // A plan is text and may start with a dash; a flag has no spaces in it.
    if (flag.startsWith('-') && flag !== '-' && !/\s/.test(flag)) {
      throw new Error(`relay: unknown flag ${flag}\n\n${USAGE}`);
    }
    words.push(arg);
  }
  if (opts.codeOnly && opts.planOnly) {
    throw new Error('relay: --code-only cannot be used with --plan-only');
  }
  if (opts.codeOnly && opts.review) {
    throw new Error('relay: --code-only cannot be used with --review');
  }
  if (opts.codeOnly && !timeoutExplicit) {
    opts.timeout = '14m';
  }
  opts.task = words.join(' ').trim();
  if (!opts.help && !opts.task) {
    throw new Error(`relay: missing task\n\n${USAGE}`);
  }
  return opts;
}

// --- text helpers ----------------------------------------------------------

/** Removes internal `[[...]]` markers (e.g. `[[section:scan_project_structure]]`). */
function stripMarkers(text) {
  return String(text == null ? '' : text).replace(/\[\[[^\]\n]*\]\]/g, '');
}

/**
 * Returns the content of the LAST fenced block tagged `lang`
 * (case-insensitive), or null when there is none. `lang` may be ''
 * to match untagged fences only.
 */
function extractFencedBlock(text, lang) {
  const clean = String(text == null ? '' : text);
  const tag = lang ? lang.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : '';
  const re = new RegExp('```' + tag + '[^\\n`]*\\n([\\s\\S]*?)```', 'gi');
  let last = null;
  let m;
  while ((m = re.exec(clean)) !== null) {
    // For lang === '', skip fences that carry a different language tag.
    if (!lang) {
      const after = clean.slice(m.index + 3, clean.indexOf('\n', m.index));
      if (after.trim() !== '') continue;
    }
    last = m[1];
  }
  return last === null ? null : last.trim();
}

/**
 * Extracts the plan from planner output: the last ```plan block, else the
 * last untagged fenced block, else the whole (marker-stripped) text.
 * Returns null for empty text.
 */
function extractPlan(text) {
  const clean = stripMarkers(text).trim();
  if (!clean) return null;
  const tagged = extractFencedBlock(clean, 'plan');
  if (tagged) return tagged;
  const untagged = extractFencedBlock(clean, '');
  if (untagged) return untagged;
  return clean;
}

/** Strict version: only a ```plan block, no fallback. Null when absent. */
function extractPlanBlock(text) {
  const clean = stripMarkers(text);
  return extractFencedBlock(clean, 'plan');
}

/**
 * Parses a review reply. Looks for APPROVED / CHANGES inside a ```verdict
 * block first, then anywhere in the text. Returns
 * `{ verdict: 'APPROVED'|'CHANGES'|null, plan: string|null }` where `plan`
 * is the ```plan block of fixes, when present.
 */
function parseVerdict(text) {
  const clean = stripMarkers(text);
  const verdictBlock = extractFencedBlock(clean, 'verdict');
  const searchIn = verdictBlock !== null ? verdictBlock : clean;
  let verdict = null;
  if (/\bAPPROVED\b/i.test(searchIn)) verdict = 'APPROVED';
  else if (/\bCHANGES\b/i.test(searchIn)) verdict = 'CHANGES';
  return { verdict, plan: extractPlanBlock(clean) };
}

/**
 * Assistant texts from a `paseo logs --json` items list that come after the
 * last user message.
 */
function assistantTextsAfterLastUser(items) {
  const list = Array.isArray(items) ? items : [];
  let lastUser = -1;
  list.forEach((item, idx) => {
    if (item && item.type === 'user_message') lastUser = idx;
  });
  const out = [];
  for (let i = lastUser + 1; i < list.length; i++) {
    const item = list[i];
    if (item && item.type === 'assistant_message' && typeof item.text === 'string' && item.text.trim()) {
      out.push(item.text);
    }
  }
  return out;
}

/** Joined assistant text after the last user message ('' when none). */
function assistantTextAfterLastUser(items) {
  return assistantTextsAfterLastUser(items).join('\n\n');
}

function capHead(text, max) {
  const s = String(text == null ? '' : text);
  return s.length <= max ? s : s.slice(0, max);
}

function capTail(text, max) {
  const s = String(text == null ? '' : text);
  return s.length <= max ? s : s.slice(s.length - max);
}

/** `plan: <task...>` / `code: <task...>` titles, task cut at `max` chars. */
function makeTitle(prefix, task, max = 40) {
  const short = String(task || '').replace(/\s+/g, ' ').trim().slice(0, max).trim();
  return short ? `${prefix}: ${short}` : prefix;
}

/** Short model name for progress lines: last segment of a provider id. */
function shortModel(provider) {
  const parts = String(provider || '').split('/').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : String(provider || '');
}

function isGeminiBridgeProvider(provider) {
  return String(provider || '').includes('gemini-bridge/');
}

// --- coder fallbacks -------------------------------------------------------

const BANGKOK_OFFSET_MS = 7 * 60 * 60 * 1000;

/**
 * True when `now` falls in a DeepSeek peak window in Bangkok time:
 * Monday to Friday, 08:00 inclusive to 11:00 exclusive, or 13:00 inclusive to
 * 17:00 exclusive. Every other time, including Saturday and Sunday, is
 * off-peak. Thailand has no daylight saving, so adding 7 hours to the UTC
 * instant and reading UTC getters gives exact Bangkok wall time.
 */
function isDeepSeekPeakTime(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now);
  const bkk = new Date(date.getTime() + BANGKOK_OFFSET_MS);
  const day = bkk.getUTCDay();
  if (day === 0 || day === 6) return false;
  const minutes = bkk.getUTCHours() * 60 + bkk.getUTCMinutes();
  return (minutes >= 8 * 60 && minutes < 11 * 60) || (minutes >= 13 * 60 && minutes < 17 * 60);
}

/**
 * Core coder chain for the given moment: DeepSeek Free first, then
 * Hydrogen (unless `skipHydrogen` is true), then the Bangkok time-based
 * paid overflow: off-peak DeepSeek -> Ember, peak Ember -> DeepSeek.
 */
function coderChainWithPaidOverflow(paidOverflow, skipHydrogen = false) {
  return {
    coder: CODER_DEEPSEEK_FREE,
    fallbacks: skipHydrogen ? [...paidOverflow] : [CODER_HYDROGEN, ...paidOverflow]
  };
}

function coderChainForTime(now = new Date(), skipHydrogen = false) {
  if (isDeepSeekPeakTime(now)) {
    return coderChainWithPaidOverflow([CODER_EMBER, CODER_DEEPSEEK], skipHydrogen);
  }
  return coderChainWithPaidOverflow([CODER_DEEPSEEK, CODER_EMBER], skipHydrogen);
}

/**
 * Validates one usage window, returning `{ remainingPct, resetsAt }` or null.
 */
function parseQuotaWindow(window) {
  if (!window || typeof window !== 'object') return null;
  const { remainingPct, resetsAt } = window;
  if (typeof remainingPct !== 'number' || !Number.isFinite(remainingPct)) return null;
  if (typeof resetsAt !== 'string' || !resetsAt.trim() || Number.isNaN(new Date(resetsAt).getTime())) return null;
  return { remainingPct, resetsAt };
}

/**
 * Reads the opencode-go monthly and weekly quota windows from
 * `paseo usage --json` output. `input` may be the parsed array or raw JSON
 * text. Returns `{ monthly, weekly }` where each window is
 * `{ remainingPct, resetsAt }` or null, or null when the entry is missing.
 */
function parseQuotaWindows(input) {
  let data = input;
  if (typeof input === 'string') {
    try {
      data = JSON.parse(input);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(data)) return null;
  const entry = data.find((item) => item && item.sourceId === 'opencode-go');
  if (!entry || !entry.report || !Array.isArray(entry.report.windows)) return null;
  const windows = entry.report.windows;
  const monthly = windows.find((win) => win && win.id === 'monthly');
  const weekly = windows.find((win) => win && win.id === 'weekly');
  return {
    monthly: parseQuotaWindow(monthly),
    weekly: parseQuotaWindow(weekly)
  };
}

/**
 * Reads the opencode-go monthly quota from `paseo usage --json` output.
 * Returns `{ remainingPct, resetsAt }`, or null when missing or invalid.
 */
function parseMonthlyQuota(input) {
  const windows = parseQuotaWindows(input);
  return windows ? windows.monthly : null;
}

function snapshotTimeMs(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const raw = entry.at !== undefined ? entry.at
    : entry.timestamp !== undefined ? entry.timestamp
      : entry.time !== undefined ? entry.time
        : entry.ts !== undefined ? entry.ts
          : entry.date;
  if (raw == null) return null;
  let ms;
  if (raw instanceof Date) ms = raw.getTime();
  else if (typeof raw === 'number') ms = raw < 1e11 ? raw * 1000 : raw;
  else if (typeof raw === 'string') ms = new Date(raw).getTime();
  else return null;
  return Number.isFinite(ms) ? ms : null;
}

function snapshotPct(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const raw = entry.remainingPct !== undefined ? entry.remainingPct
    : entry.pct !== undefined ? entry.pct
      : entry.remaining;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  return raw;
}

function finiteDateMs(now) {
  const date = now instanceof Date ? now : new Date(now);
  const ms = date.getTime();
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Valid, in-window snapshot entries with parsed time and percentage. Corrupt
 * entries (bad timestamp or non-numeric remainingPct) are ignored.
 */
function usableSnapshots(snapshots, now = new Date(), windowDays = SNAPSHOT_WINDOW_DAYS) {
  const list = Array.isArray(snapshots) ? snapshots : [];
  const nowMs = finiteDateMs(now);
  const days = typeof windowDays === 'number' && Number.isFinite(windowDays)
    ? windowDays
    : SNAPSHOT_WINDOW_DAYS;
  const cutoff = nowMs === null ? null : nowMs - days * DAY_MS;
  const out = [];
  for (const entry of list) {
    const ms = snapshotTimeMs(entry);
    const pct = snapshotPct(entry);
    if (ms === null || pct === null) continue;
    if (cutoff !== null && ms < cutoff) continue;
    out.push({ entry, ms, pct });
  }
  return out;
}

/**
 * Drops snapshots older than `windowDays` (default 7), ignores corrupt
 * entries, and drops every snapshot up to and including the last monthly
 * reset (an increase in remainingPct between consecutive snapshots).
 */
function pruneSnapshots(snapshots, now = new Date(), windowDays = SNAPSHOT_WINDOW_DAYS) {
  const usable = usableSnapshots(snapshots, now, windowDays);
  let lastIncrease = -1;
  for (let i = 1; i < usable.length; i++) {
    if (usable[i].pct > usable[i - 1].pct) lastIncrease = i;
  }
  const kept = lastIncrease === -1 ? usable : usable.slice(lastIncrease + 1);
  return kept.map((item) => item.entry);
}

/**
 * Average monthly remainingPct drop per day over the last `windowDays`
 * (default 7). Null with fewer than two usable snapshots; zero when flat or
 * rising.
 */
function computeBurnRate(snapshots, now = new Date(), windowDays = SNAPSHOT_WINDOW_DAYS) {
  const usable = usableSnapshots(snapshots, now, windowDays);
  if (usable.length < 2) return null;
  const sorted = usable.slice().sort((a, b) => a.ms - b.ms);
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  const spanDays = (last.ms - first.ms) / DAY_MS;
  if (!(spanDays > 0)) return null;
  const drop = first.pct - last.pct;
  if (!(drop > 0)) return 0;
  return drop / spanDays;
}

/**
 * Adaptive quota zone: red (weekly cap, at or below the monthly reserve floor,
 * or perDay below burn rate), yellow (perDay below burn rate x 1.5), or green.
 * With no burn rate history the legacy rule applies: red when perDay is below
 * 3, green otherwise. No monthly quota is green.
 */
function quotaZone({ quota = null, weekly = null, burnRate = null, now = new Date(), reservePct = MONTHLY_RESERVE_PCT } = {}) {
  if (!quota || typeof quota !== 'object') return 'green';
  const remainingPct = quota.remainingPct;
  const resetsAt = quota.resetsAt;
  if (typeof remainingPct !== 'number' || !Number.isFinite(remainingPct)) return 'green';
  if (typeof resetsAt !== 'string' || !resetsAt.trim() || Number.isNaN(new Date(resetsAt).getTime())) return 'green';
  if (
    weekly &&
    typeof weekly === 'object' &&
    typeof weekly.remainingPct === 'number' &&
    Number.isFinite(weekly.remainingPct) &&
    typeof weekly.resetsAt === 'string' &&
    weekly.resetsAt.trim() &&
    !Number.isNaN(new Date(weekly.resetsAt).getTime()) &&
    weekly.remainingPct < WEEKLY_LOW_REMAINING_PCT &&
    daysUntil(weekly.resetsAt, now) > 1
  ) {
    return 'red';
  }
  if (remainingPct <= reservePct) return 'red';
  const days = daysUntil(resetsAt, now);
  const usablePct = Math.max(0, remainingPct - reservePct);
  const perDay = days > 0 ? usablePct / days : null;
  if (perDay === null) return 'green';
  if (typeof burnRate === 'number' && Number.isFinite(burnRate)) {
    if (perDay < burnRate) return 'red';
    if (perDay < burnRate * ZONE_GREEN_FACTOR) return 'yellow';
    return 'green';
  }
  return perDay < 3 ? 'red' : 'green';
}

/**
 * Coder chain for a zone. Every zone is Daily Free First (DeepSeek Free
 * -> Hydrogen unless `skipHydrogen` is true -> paid overflow for that zone
 * and Bangkok time).
 */
function coderChainForZone({ now = new Date(), zone = 'green', skipHydrogen = false } = {}) {
  if (zone === 'red') {
    return coderChainWithPaidOverflow([CODER_EMBER, CODER_DEEPSEEK], skipHydrogen);
  }
  if (zone === 'yellow') {
    return coderChainWithPaidOverflow([isDeepSeekPeakTime(now) ? CODER_EMBER : CODER_DEEPSEEK], skipHydrogen);
  }
  return coderChainForTime(now, skipHydrogen);
}

/**
 * Days from `now` until `dateLike`, or 0 for invalid or past dates.
 */
function daysUntil(dateLike, now = new Date()) {
  const target = dateLike instanceof Date ? dateLike : new Date(dateLike);
  const base = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(target.getTime()) || Number.isNaN(base.getTime())) return 0;
  const diff = target.getTime() - base.getTime();
  if (diff <= 0) return 0;
  return diff / (24 * 60 * 60 * 1000);
}

/**
 * Average remaining usable monthly quota per day:
 * `max(0, remainingPct - reservePct) / daysUntil(resetsAt, now)`,
 * or null when quota is invalid or not in the future.
 */
function monthlyQuotaPerDay(quota, now = new Date(), reservePct = MONTHLY_RESERVE_PCT) {
  if (!quota || typeof quota !== 'object') return null;
  const { remainingPct, resetsAt } = quota;
  if (typeof remainingPct !== 'number' || !Number.isFinite(remainingPct)) return null;
  if (typeof resetsAt !== 'string' || !resetsAt.trim() || Number.isNaN(new Date(resetsAt).getTime())) return null;
  const days = daysUntil(resetsAt, now);
  if (!(days > 0)) return null;
  return Math.max(0, remainingPct - reservePct) / days;
}

/**
 * True when the monthly quota is valid, at or below `reservePct` (default
 * MONTHLY_RESERVE_PCT), or days until reset is positive and usablePct divided
 * by days is strictly below `thresholdPct` (default 3).
 */
function isLowMonthlyQuota(quota, now = new Date(), thresholdPct = 3, reservePct = MONTHLY_RESERVE_PCT) {
  if (!quota || typeof quota !== 'object') return false;
  const { remainingPct, resetsAt } = quota;
  if (typeof remainingPct !== 'number' || !Number.isFinite(remainingPct)) return false;
  if (typeof resetsAt !== 'string' || !resetsAt.trim() || Number.isNaN(new Date(resetsAt).getTime())) return false;
  if (remainingPct <= reservePct) return true;
  const days = daysUntil(resetsAt, now);
  if (!(days > 0)) return false;
  const usablePct = Math.max(0, remainingPct - reservePct);
  return usablePct / days < thresholdPct;
}

/**
 * True for a plan that works on a server (ssh, file upload, deploy). Those go
 * to CODER_EMBER: Gemini Enterprise kept blocking them halfway. File names
 * (deploy/Dockerfile, ~/.ssh) and "do not deploy" do not count.
 */
function isServerPlan(plan) {
  const text = String(plan == null ? '' : plan).replace(/\b(?:do not|don't|never|without|no)\b[^.;\n]*/gi, '');
  return /(?<![\w./-])(?:ssh|scp|rsync|sftp|lftp|deploy(?:s|ed|ing|ment)?)(?![\w/-]|\.\w)/i.test(text);
}

/**
 * Quota-aware coder chain: red zone when the monthly quota is low, otherwise
 * green zone (skips Hydrogen when usable monthly perDay > HYDROGEN_SKIP_PER_DAY_PCT).
 */
function coderChainFor({ now = new Date(), quota = null } = {}) {
  const low = isLowMonthlyQuota(quota, now);
  const perDay = monthlyQuotaPerDay(quota, now);
  const skipHydrogen = !low && perDay !== null && perDay > HYDROGEN_SKIP_PER_DAY_PCT;
  return coderChainForZone({ now, zone: low ? 'red' : 'green', skipHydrogen });
}

/**
 * True for free models that are excluded from every free list: jev, iceman,
 * nemotron, tidepool, muse-ember, flint, hy4, and mimo ids (low quality,
 * privacy risk, or consistent failures). Case-insensitive; matches Paseo
 * provider ids such as `opencode/opencode-go/iceman-contributor-free`.
 */
function isExcludedFreeModel(provider) {
  return /\/(jev|iceman|nemotron|tidepool|muse-ember|flint|hy4|mimo)[^\/]*-free$/i.test(String(provider == null ? '' : provider));
}

/**
 * Paseo provider ids for the free models listed by `opencode models` output
 * (one model id per line), in output order and without duplicates. Excluded
 * models (jev, iceman, nemotron, tidepool, muse-ember, flint, hy4, mimo) are skipped.
 */
function freeModelsFromList(text) {
  const out = [];
  const lines = String(text == null ? '' : text).split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+-free$/.test(trimmed)) continue;
    const provider = `opencode/${trimmed}`;
    if (isExcludedFreeModel(provider)) continue;
    if (!out.includes(provider)) out.push(provider);
  }
  return out;
}

/**
 * Preferred free fallbacks first (in `preferred` order) when they were
 * discovered, then the remaining discovered ones in their own order. An
 * empty or non-array `discovered` yields a copy of `preferred`.
 */
function orderFreeFallbacks(discovered, preferred = DEFAULT_CODER_FREE_FALLBACKS) {
  const pref = Array.isArray(preferred) ? preferred : DEFAULT_CODER_FREE_FALLBACKS;
  if (!Array.isArray(discovered) || discovered.length === 0) return [...pref];
  const available = new Set(discovered);
  const ordered = pref.filter((provider) => available.has(provider));
  for (const provider of discovered) {
    if (!pref.includes(provider)) ordered.push(provider);
  }
  return ordered;
}

/**
 * Flattens an attempt list (nested arrays allowed), dropping falsy entries
 * and duplicates; the first occurrence wins.
 */
function buildCoderAttempts(list) {
  const flat = (Array.isArray(list) ? list : []).flat(Infinity);
  const attempts = [];
  for (const entry of flat) {
    if (!entry || attempts.includes(entry)) continue;
    attempts.push(entry);
  }
  return attempts;
}

/** True when an error message reports an exhausted free usage quota. */
function isFreeUsageLimitError(message) {
  return /free usage limit reached/i.test(String(message == null ? '' : message));
}

/** True when an error message reports a Gemini Enterprise quota failure. */
function isEnterpriseQuotaError(message) {
  return /quota_exceeded|daily quota|usage limit/i.test(String(message == null ? '' : message));
}

/** True when an error message reports a rate limit or quota error. */
function isRateLimitOrQuotaError(message) {
  return /rate[-_ ]?limit|too many requests|\b429\b|quota|usage limit/i.test(String(message == null ? '' : message));
}

/** Parses a duration string (e.g. 14m, 90s, 1h, 840) into milliseconds, or null. */
function parseDurationMs(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return null;
  const m = raw.match(/^(\d+(?:\.\d+)?)(ms|s|m|h)?$/i);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = (m[2] || 's').toLowerCase();
  const mult = unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60 * 1000 : 3600 * 1000;
  return Math.round(n * mult);
}

/**
 * Most recent 15:00 Bangkok (08:00 UTC) cycle start for `now`.
 * Returns a Date, or null for an invalid date.
 */
function hydrogenCycleStart(now = new Date()) {
  const ms = finiteDateMs(now);
  if (ms === null) return null;
  const offsetMs = HYDROGEN_CYCLE_START_UTC_HOUR * 60 * 60 * 1000;
  return new Date(Math.floor((ms - offsetMs) / DAY_MS) * DAY_MS + offsetMs);
}

/**
 * Hydrogen sent tokens and request count in the current daily cycle of a
 * bridge usage log (JSONL text), from 15:00 Bangkok (08:00 UTC) to `now`:
 * blank/corrupt lines are ignored, entries at or after the cycle start and
 * at or before `now` count when `type` is not `quota_exceeded` and `model`
 * or `served_model` matches /hydrogen/i. Tokens are the sum of each entry's
 * `usage.sent_tokens`.
 */
function hydrogenUsageCycle(text, now = new Date()) {
  const at = now instanceof Date ? now : new Date(now);
  const nowMs = at.getTime();
  const result = { sentTokens: 0, requests: 0 };
  if (!Number.isFinite(nowMs)) return result;
  const cycleStart = hydrogenCycleStart(at);
  const fromMs = cycleStart.getTime();
  for (const line of String(text == null ? '' : text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (entry.type === 'quota_exceeded') continue;
    if (!/hydrogen/i.test(String(entry.model || '')) && !/hydrogen/i.test(String(entry.served_model || ''))) continue;
    const atMs = new Date(entry.at).getTime();
    if (!Number.isFinite(atMs) || atMs < fromMs || atMs > nowMs) continue;
    const sent = entry.usage && typeof entry.usage === 'object' ? entry.usage.sent_tokens : null;
    if (typeof sent === 'number' && Number.isFinite(sent) && sent > 0) result.sentTokens += sent;
    result.requests += 1;
  }
  return result;
}

/**
 * Hydrogen daily soft cap since 15:00 Bangkok: a positive `override` wins,
 * otherwise HYDROGEN_SOFT_CAP_TOKENS (500000).
 */
function hydrogenSoftCapTokens(override) {
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) return override;
  return HYDROGEN_SOFT_CAP_TOKENS;
}

/**
 * Soft guard for Hydrogen: guarded once the sent tokens since 15:00 Bangkok
 * reach `limit` (default HYDROGEN_SOFT_CAP_TOKENS), so neon keeps quota headroom.
 */
function shouldSoftGuardHydrogen({ sentTokens, limit = HYDROGEN_SOFT_CAP_TOKENS } = {}) {
  const used = typeof sentTokens === 'number' && Number.isFinite(sentTokens) && sentTokens > 0 ? sentTokens : 0;
  const cap = typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? limit : HYDROGEN_SOFT_CAP_TOKENS;
  return { guarded: used >= cap, used, limit: cap };
}

/**
 * Free pool (`opencode` or `opencode-go`) a Paseo provider id belongs to,
 * or null when it is not a `...-free` model id.
 */
function freePool(provider) {
  const match = String(provider == null ? '' : provider).match(/^opencode\/([^/]+)\/.+-free$/);
  return match ? match[1] : null;
}

const FREE_POOLS = ['opencode', 'opencode-go'];
const CALIBRATION_HISTORY_LIMIT = 10;

/** `YYYY-MM-DD` for the UTC day of `now`; '' for an invalid date. */
function utcDateKey(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(date.getTime())) return '';
  return date.toISOString().slice(0, 10);
}

/** ISO string of the next 00:00:00.000Z strictly after `now`; '' when invalid. */
function nextUtcMidnight(now = new Date()) {
  const ms = finiteDateMs(now);
  if (ms === null) return '';
  return new Date((Math.floor(ms / DAY_MS) + 1) * DAY_MS).toISOString();
}

/**
 * Bangkok wall time as `YYYY-MM-DD HH:mm+07:00` (UTC+7, no daylight saving);
 * '' for an invalid date.
 */
function formatBangkokTime(value) {
  const ms = finiteDateMs(value);
  if (ms === null) return '';
  const bkk = new Date(ms + BANGKOK_OFFSET_MS);
  const p = (n) => String(n).padStart(2, '0');
  return `${bkk.getUTCFullYear()}-${p(bkk.getUTCMonth() + 1)}-${p(bkk.getUTCDate())} ` +
    `${p(bkk.getUTCHours())}:${p(bkk.getUTCMinutes())}+07:00`;
}

/**
 * Resolves an --until style value to an ISO timestamp: null/empty and
 * `utc-day` mean the next UTC midnight, a relative duration (`30m`, `1h`,
 * `2d`) is added to `now`, and any other valid date string is parsed.
 * Throws on invalid input.
 */
function parseUntilOption(until, now = new Date()) {
  const baseMs = finiteDateMs(now);
  if (baseMs === null) throw new Error('free state: invalid "now" date');
  const raw = until == null ? '' : String(until).trim();
  if (!raw || raw.toLowerCase() === 'utc-day') return nextUtcMidnight(new Date(baseMs));
  const relative = raw.match(/^(\d+)([mhd])$/i);
  if (relative) {
    const unitMs = { m: 60 * 1000, h: 60 * 60 * 1000, d: DAY_MS }[relative[2].toLowerCase()];
    return new Date(baseMs + Number(relative[1]) * unitMs).toISOString();
  }
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`free state: invalid --until value "${raw}" (use utc-day, 30m, 1h, 2d, or an ISO timestamp)`);
  }
  return parsed.toISOString();
}

/**
 * Steps and non-cache tokens (input + output + reasoning) per free pool from
 * `opencode stats --days 0 --models --cost --json` output (raw JSON text or
 * parsed object). Each models entry is counted when its model id ends with
 * `-free` and its providerID is `opencode` or `opencode-go`; the model id and
 * providerID are read from `model.id` / `model.providerID` (the real shape)
 * or from the entry itself. Cache tokens are ignored. Returns
 * `{ opencode: { steps, tokens }, 'opencode-go': { steps, tokens } }`, or
 * null when the input is invalid or has no models array.
 */
function parseOpencodeStatsUsage(input) {
  let data = input;
  if (typeof input === 'string') {
    try {
      data = JSON.parse(input);
    } catch {
      return null;
    }
  }
  if (!data || typeof data !== 'object' || !Array.isArray(data.models)) return null;
  const usage = {
    opencode: { steps: 0, tokens: 0 },
    'opencode-go': { steps: 0, tokens: 0 }
  };
  const finite = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
  for (const entry of data.models) {
    if (!entry || typeof entry !== 'object') continue;
    const model = entry.model && typeof entry.model === 'object' ? entry.model : entry;
    const providerID = model.providerID;
    if (!FREE_POOLS.includes(providerID)) continue;
    const id = typeof model.id === 'string' ? model.id : '';
    if (!/-free$/i.test(id)) continue;
    const tokens = entry.tokens && typeof entry.tokens === 'object' ? entry.tokens : {};
    usage[providerID].steps += finite(entry.steps);
    usage[providerID].tokens += finite(tokens.input) + finite(tokens.output) + finite(tokens.reasoning);
  }
  return usage;
}

/** True when `pool` was already exhausted on the UTC day of `now`. */
function isPoolExhaustedToday(freeState, pool, now = new Date()) {
  if (!freeState || typeof freeState !== 'object') return false;
  const pools = freeState.exhaustedPools;
  if (!pools || typeof pools !== 'object') return false;
  return pools[pool] === utcDateKey(now);
}

/**
 * New free-pool state with `pool` marked exhausted for the UTC day of `now`.
 * When `usage` carries positive finite steps or tokens they are appended to
 * that pool's calibration limits (latest 10 kept per metric). When `provider`
 * or `reason` is given, the time-bounded window is stored in `poolEvents`.
 * The input state is not mutated.
 */
function recordPoolExhausted(freeState, pool, { now = new Date(), usage = null, provider = null, reason = '' } = {}) {
  const base = freeState && typeof freeState === 'object' ? freeState : {};
  const next = {
    ...base,
    exhaustedPools: { ...(base.exhaustedPools || {}) },
    calibration: { ...(base.calibration || {}) }
  };
  next.exhaustedPools[pool] = utcDateKey(now);
  const trimmedReason = String(reason || '').trim();
  if (provider || trimmedReason) {
    const at = now instanceof Date ? now : new Date(now);
    next.poolEvents = { ...(base.poolEvents || {}) };
    next.poolEvents[pool] = {
      exhaustedAt: at.toISOString(),
      until: nextUtcMidnight(at),
      provider: provider || null,
      reason: trimmedReason
    };
  }
  const current = next.calibration[pool] && typeof next.calibration[pool] === 'object'
    ? next.calibration[pool]
    : {};
  const stepLimits = Array.isArray(current.stepLimits) ? [...current.stepLimits] : [];
  const tokenLimits = Array.isArray(current.tokenLimits) ? [...current.tokenLimits] : [];
  if (usage && typeof usage === 'object') {
    if (typeof usage.steps === 'number' && Number.isFinite(usage.steps) && usage.steps > 0) {
      stepLimits.push(usage.steps);
    }
    if (typeof usage.tokens === 'number' && Number.isFinite(usage.tokens) && usage.tokens > 0) {
      tokenLimits.push(usage.tokens);
    }
  }
  next.calibration[pool] = {
    ...current,
    stepLimits: stepLimits.slice(-CALIBRATION_HISTORY_LIMIT),
    tokenLimits: tokenLimits.slice(-CALIBRATION_HISTORY_LIMIT)
  };
  return next;
}

/**
 * New free state with `provider` marked exhausted until `until` (resolved by
 * parseUntilOption: null/empty or utc-day -> next UTC midnight, relative
 * duration, or ISO timestamp). The input state is not mutated.
 */
function recordModelExhausted(freeState, provider, { now = new Date(), until = null, reason = '' } = {}) {
  const base = freeState && typeof freeState === 'object' ? freeState : {};
  const at = now instanceof Date ? now : new Date(now);
  return {
    ...base,
    exhaustedModels: {
      ...(base.exhaustedModels || {}),
      [provider]: {
        exhaustedAt: at.toISOString(),
        until: parseUntilOption(until, at),
        reason: String(reason || '').trim()
      }
    }
  };
}

/**
 * True when `provider` may not be used now: its free pool is exhausted for
 * today, or its own exhaustedModels window has not expired.
 */
function isModelExhausted(freeState, provider, now = new Date()) {
  if (!freeState || typeof freeState !== 'object') return false;
  const pool = freePool(provider);
  if (pool && isPoolExhaustedToday(freeState, pool, now)) return true;
  const models = freeState.exhaustedModels;
  if (!models || typeof models !== 'object') return false;
  const entry = models[provider];
  if (!entry || typeof entry !== 'object') return false;
  const untilMs = Date.parse(entry.until);
  const nowMs = finiteDateMs(now);
  return nowMs !== null && Number.isFinite(untilMs) && untilMs > nowMs;
}

/**
 * New free state without the selected exhaustion entries: `all` empties
 * every record, `pool` removes that pool from exhaustedPools and poolEvents,
 * and `provider` removes that model from exhaustedModels. The input state is
 * not mutated.
 */
function clearFreeExhaustion(freeState, { pool = null, provider = null, all = false } = {}) {
  const base = freeState && typeof freeState === 'object' ? freeState : {};
  const next = {
    ...base,
    exhaustedPools: { ...(base.exhaustedPools || {}) },
    poolEvents: { ...(base.poolEvents || {}) },
    exhaustedModels: { ...(base.exhaustedModels || {}) }
  };
  if (all) {
    next.exhaustedPools = {};
    next.poolEvents = {};
    next.exhaustedModels = {};
    return next;
  }
  if (pool) {
    delete next.exhaustedPools[pool];
    delete next.poolEvents[pool];
  }
  if (provider) delete next.exhaustedModels[provider];
  return next;
}

/**
 * Active (unexpired) free exhaustion entries at `now`:
 * `{ now, bangkokNow, pools, models }`. Pool entries carry the UTC and
 * Bangkok expiry, trigger provider, and reason; model entries the same
 * without a provider field (the model id is the provider). Expired entries
 * are omitted.
 */
function activeFreeExhaustions(freeState, now = new Date()) {
  const base = freeState && typeof freeState === 'object' ? freeState : {};
  const at = now instanceof Date ? now : new Date(now);
  const nowMs = at.getTime();
  const exhaustedPools = base.exhaustedPools && typeof base.exhaustedPools === 'object' ? base.exhaustedPools : {};
  const poolEvents = base.poolEvents && typeof base.poolEvents === 'object' ? base.poolEvents : {};
  const exhaustedModels = base.exhaustedModels && typeof base.exhaustedModels === 'object' ? base.exhaustedModels : {};
  const pools = [];
  const models = [];
  const seenPools = new Set();
  const pushPool = (pool, event) => {
    if (seenPools.has(pool)) return;
    seenPools.add(pool);
    const eventUntilMs = event && typeof event.until === 'string' ? Date.parse(event.until) : NaN;
    const until = Number.isFinite(eventUntilMs) ? new Date(eventUntilMs).toISOString() : nextUtcMidnight(at);
    pools.push({
      pool,
      until,
      untilBangkok: formatBangkokTime(until),
      exhaustedAt: event && event.exhaustedAt ? event.exhaustedAt : null,
      provider: event && event.provider ? event.provider : null,
      reason: event && event.reason ? String(event.reason) : ''
    });
  };
  for (const pool of Object.keys(exhaustedPools)) {
    if (isPoolExhaustedToday(base, pool, at)) pushPool(pool, poolEvents[pool]);
  }
  for (const [pool, event] of Object.entries(poolEvents)) {
    if (seenPools.has(pool) || !event || typeof event !== 'object') continue;
    const untilMs = Date.parse(event.until);
    if (Number.isFinite(untilMs) && untilMs > nowMs) pushPool(pool, event);
  }
  for (const [provider, entry] of Object.entries(exhaustedModels)) {
    if (!entry || typeof entry !== 'object') continue;
    const untilMs = Date.parse(entry.until);
    if (!Number.isFinite(untilMs) || untilMs <= nowMs) continue;
    models.push({
      provider,
      until: new Date(untilMs).toISOString(),
      untilBangkok: formatBangkokTime(untilMs),
      exhaustedAt: entry.exhaustedAt || null,
      reason: entry.reason ? String(entry.reason) : ''
    });
  }
  return {
    now: at.toISOString(),
    bangkokNow: formatBangkokTime(at),
    pools,
    models
  };
}

function positiveLimit(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function averageLimit(values) {
  if (!Array.isArray(values)) return null;
  const numbers = values.filter((value) => positiveLimit(value) !== null);
  if (numbers.length === 0) return null;
  return numbers.reduce((sum, value) => sum + value, 0) / numbers.length;
}

/**
 * Soft guard for one free pool: compares the pool usage from opencode stats
 * with a step or token limit (an explicit override, else the average of that
 * pool's calibration history) and guards at `ratio` of the limit. Returns
 * `{ guarded: true, metric, used, limit, threshold }` or `{ guarded: false }`.
 */
function shouldSoftGuardPool({
  pool,
  usage,
  freeState,
  stepLimitOverride = null,
  tokenLimitOverride = null,
  ratio = FREE_SOFT_GUARD_RATIO
} = {}) {
  const calibration = freeState &&
    typeof freeState === 'object' &&
    freeState.calibration &&
    typeof freeState.calibration === 'object'
    ? freeState.calibration[pool]
    : null;
  const stepLimit = positiveLimit(stepLimitOverride) ||
    averageLimit(calibration && calibration.stepLimits);
  const tokenLimit = positiveLimit(tokenLimitOverride) ||
    averageLimit(calibration && calibration.tokenLimits);
  if (usage && typeof usage === 'object') {
    if (
      typeof usage.steps === 'number' &&
      Number.isFinite(usage.steps) &&
      stepLimit !== null &&
      usage.steps >= stepLimit * ratio
    ) {
      return { guarded: true, metric: 'steps', used: usage.steps, limit: stepLimit, threshold: stepLimit * ratio };
    }
    if (
      typeof usage.tokens === 'number' &&
      Number.isFinite(usage.tokens) &&
      tokenLimit !== null &&
      usage.tokens >= tokenLimit * ratio
    ) {
      return { guarded: true, metric: 'tokens', used: usage.tokens, limit: tokenLimit, threshold: tokenLimit * ratio };
    }
  }
  return { guarded: false };
}

/** Normalizes a bridge base URL (or full status URL) to the status endpoint. */
function bridgeStatusUrl(bridge) {
  const base = String(bridge || DEFAULT_BRIDGE).replace(/\/+$/, '');
  return base.endsWith('/api/status') ? base : `${base}/api/status`;
}

/** True when a `/api/status` payload lists a connected Gemini Enterprise tab. */
function hasEnterpriseTab(status) {
  if (!status || typeof status !== 'object') return false;
  const isEnterprise = (tab) => {
    if (!tab || typeof tab !== 'object') return false;
    const haystack = `${tab.platform || ''} ${tab.model || ''} ${tab.url || ''}`.toLowerCase();
    return haystack.includes('enterprise') || haystack.includes('vertex');
  };
  if (Array.isArray(status.tabs) && status.tabs.some(isEnterprise)) return true;
  if (isEnterprise(status)) return true;
  return false;
}

/** Local-time `YYYYMMDD-HHMMSS` stamp for plan file names. */
function formatTimestamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  const d = date instanceof Date ? date : new Date(date);
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * Extracts the plan from an edited plan file: a ```plan block if present,
 * else the text under a `## Plan` heading, else the whole file.
 */
function extractPlanFromFile(content) {
  const text = String(content == null ? '' : content);
  const block = extractPlanBlock(text);
  if (block) return block;
  const heading = text.match(/^##\s*Plan\s*$/im);
  if (heading) {
    const rest = text.slice(heading.index + heading[0].length).trim();
    if (rest) return rest;
  }
  return text.trim();
}

/** Parses CLI JSON output, tolerating a preamble before the JSON object. */
function parseJsonOutput(text) {
  const raw = String(text == null ? '' : text).trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start === -1 || end <= start) return null;
    try {
      return JSON.parse(raw.slice(start, end + 1));
    } catch {
      return null;
    }
  }
}

// --- prompt builders -------------------------------------------------------

function plannerPrompt(task) {
  return [
    `Plan the following coding task for this project. First read the project with your read-only tools (list files, read the relevant sources) so the plan names real files and follows the existing patterns. Do not edit anything.`,
    ``,
    `Task: ${task}`,
    ``,
    `Answer in the language of the task, and reply with ONE fenced block tagged \`plan\` holding the plan a coding agent will implement. Structure the plan exactly like this:`,
    ``,
    '```plan',
    '## Goal',
    '<one or two sentences: what done looks like>',
    '## Files to change',
    '<file paths, one per line, with what changes in each>',
    '## Steps',
    '<numbered implementation steps, in order>',
    '## Constraints',
    '- Only run git commit or git push if explicitly instructed in the task; otherwise do not.',
    '- Keep unrelated code untouched; follow the existing style and patterns.',
    '## Done when',
    '<the exact commands to run to prove it works, e.g. `npm test`>',
    '```',
    ``,
    `Put nothing outside the \`\`\`plan block except at most one short sentence before it.`
  ].join('\n');
}

function coderPrompt(task, plan) {
  const parts = [
    `Implement the plan below in this project.`,
    ``
  ];
  if (String(task || '').trim()) {
    parts.push(`Task: ${task}`, ``);
  }
  parts.push(
    `## Plan`,
    `<<<PLAN>>>`,
    String(plan || '').trim(),
    `<<<END PLAN>>>`,
    ``,
    `Instructions:`,
    `- Follow the plan step by step; keep unrelated code untouched and follow the existing style.`,
    `- When the implementation is done, run the "Done when" commands from the plan and fix anything they uncover.`,
    `- Only run git commit or git push if explicitly instructed in the task or plan; otherwise do not.`,
    `- Finish with a short summary: what changed, which files, and the results of the "Done when" commands.`
  );
  return parts.join('\n');
}

function coderFixPrompt(fixPlan) {
  return [
    `The planner reviewed your changes and requested fixes. Apply them now.`,
    ``,
    String(fixPlan || '').trim(),
    ``,
    `Instructions:`,
    `- Make only the requested fixes; keep everything else as it is.`,
    `- Re-run the plan's "Done when" commands after fixing.`,
    `- Only run git commit or git push if explicitly instructed; otherwise do not.`,
    `- Finish with a short summary of what you changed.`
  ].join('\n');
}

function reviewPrompt({ task, plan, diffStat, diff, testResult } = {}) {
  const parts = [
    `Review the coder agent's changes for the task below against the plan you wrote.`,
    ``,
    `Task: ${task}`,
    ``,
    `## Your plan`,
    String(plan || '').trim(),
    ``,
    `## Changes (\`git diff --stat\`)`,
    String(diffStat || '').trim() || '(no diff)',
    ``,
    `## Diff`,
    String(diff || '').trim() || '(no diff)'
  ];
  if (testResult) {
    parts.push('', `## Test result`, String(testResult).trim());
  }
  parts.push(
    ``,
    `Reply with a fenced block tagged \`verdict\` containing exactly one word: \`APPROVED\` if the changes implement the plan and the tests pass, or \`CHANGES\` if they do not.`,
    `If \`CHANGES\`, follow it with a fenced block tagged \`plan\` listing the concrete fixes for the coder agent.`
  );
  return parts.join('\n');
}

// opencode cuts a command's output at 50 KB (bytes: Thai text takes three per
// letter), and what it cuts the caller has to read with another step.
const MAX_CODE_REPORT_BYTES = 45000;

/** The first `max` bytes of a text, never half a character. */
function headBytes(text, max) {
  return Buffer.from(text).subarray(0, Math.max(0, max)).toString('utf8').replace(/\uFFFD+$/, '');
}

/** One report for whoever reviews a --code-only run: the verdict first, the diff last. */
function codeReport({ provider, agentId, seconds, diffStat, newFiles, check, summary, diff } = {}) {
  let resultLine = 'RESULT: coder finished, no check command given';
  if (check) {
    resultLine = check.code === 0
      ? 'RESULT: coder finished, check passed'
      : `RESULT: coder finished, check FAILED (exit ${check.code})`;
  }

  const fileLines = [];
  const statText = String(diffStat || '').trim();
  if (statText) fileLines.push(statText);
  if (Array.isArray(newFiles)) {
    for (const file of newFiles) {
      if (file) fileLines.push(`+ ${file}`);
    }
  }

  const checkLines = check
    ? [
        `Command: ${check.command}`,
        `Exit code: ${check.code}`,
        capTail(String(check.output || ''), 4000) || '(no output)'
      ]
    : ['(no check command given)'];

  // The summary is the end of what the coder said.
  const summaryText = capTail(String(summary || '').trim(), 6000) || '(none)';

  const prefix = [
    resultLine,
    `Model: ${provider || 'unknown'}`,
    `Agent: ${agentId || 'unknown'}`,
    `Seconds: ${typeof seconds === 'number' && Number.isFinite(seconds) ? seconds : 0}`,
    ``,
    `## Changed files`,
    fileLines.length ? fileLines.join('\n') : '(none)',
    ``,
    `## Check`,
    ...checkLines,
    ``,
    `## Coder summary`,
    summaryText,
    ``,
    `## Diff`,
    ``
  ].join('\n');

  let diffText = String(diff || '').trim() || '(no diff)';
  const room = MAX_CODE_REPORT_BYTES - Buffer.byteLength(prefix);
  if (Buffer.byteLength(diffText) > room) {
    const notice = '\n... [diff cut here; read the other changed files directly]';
    diffText = headBytes(diffText, room - Buffer.byteLength(notice)) + notice;
  }
  return headBytes(prefix + diffText, MAX_CODE_REPORT_BYTES);
}

module.exports = {
  DEFAULT_PLANNER,
  DEFAULT_CODER,
  CODER_EMBER,
  CODER_HYDROGEN,
  HYDROGEN_SOFT_CAP_TOKENS,
  HYDROGEN_SKIP_PER_DAY_PCT,
  MONTHLY_RESERVE_PCT,
  DEFAULT_CODER_FALLBACKS,
  DEFAULT_CODER_FALLBACK,
  DEFAULT_CODER_FREE_FALLBACKS,
  DEFAULT_BRIDGE,
  DEFAULT_TIMEOUT,
  WEEKLY_LOW_REMAINING_PCT,
  ZONE_GREEN_FACTOR,
  FREE_SOFT_GUARD_RATIO,
  USAGE,
  parseArgs,
  stripMarkers,
  extractFencedBlock,
  extractPlan,
  extractPlanBlock,
  parseVerdict,
  assistantTextsAfterLastUser,
  assistantTextAfterLastUser,
  capHead,
  capTail,
  makeTitle,
  shortModel,
  isGeminiBridgeProvider,
  isDeepSeekPeakTime,
  coderChainForTime,
  parseQuotaWindows,
  parseMonthlyQuota,
  daysUntil,
  monthlyQuotaPerDay,
  isLowMonthlyQuota,
  pruneSnapshots,
  computeBurnRate,
  quotaZone,
  coderChainForZone,
  isServerPlan,
  coderChainFor,
  isExcludedFreeModel,
  freeModelsFromList,
  orderFreeFallbacks,
  buildCoderAttempts,
  isFreeUsageLimitError,
  isEnterpriseQuotaError,
  isRateLimitOrQuotaError,
  parseDurationMs,
  hydrogenCycleStart,
  hydrogenUsageCycle,
  hydrogenSoftCapTokens,
  shouldSoftGuardHydrogen,
  freePool,
  utcDateKey,
  nextUtcMidnight,
  formatBangkokTime,
  parseUntilOption,
  parseOpencodeStatsUsage,
  isPoolExhaustedToday,
  recordPoolExhausted,
  recordModelExhausted,
  isModelExhausted,
  clearFreeExhaustion,
  activeFreeExhaustions,
  shouldSoftGuardPool,
  bridgeStatusUrl,
  hasEnterpriseTab,
  formatTimestamp,
  extractPlanFromFile,
  parseJsonOutput,
  plannerPrompt,
  coderPrompt,
  coderFixPrompt,
  reviewPrompt,
  codeReport
};
