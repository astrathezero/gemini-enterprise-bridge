#!/usr/bin/env node
'use strict';

/**
 * free-state - inspect or edit the shared free model/pool exhaustion state.
 *
 *   npm run free-state -- status
 *   npm run free-state -- mark --provider <id> --reason "Free usage limit reached"
 *   npm run free-state -- check --provider <id>
 *   npm run free-state -- clear --all
 *
 * The state file is $RELAY_FREE_STATE_FILE or
 * ~/.cache/relay/opencode-free-state.json - the same file relay and lead
 * sessions read - so every consumer sees the same time-bounded limits.
 */

const {
  activeFreeExhaustions,
  clearFreeExhaustion,
  CODER_HYDROGEN,
  HYDROGEN_SOFT_CAP_TOKENS,
  formatBangkokTime,
  freePool,
  isFreeUsageLimitError,
  isModelExhausted,
  nextUtcMidnight,
  parseUntilOption,
  recordModelExhausted,
  recordPoolExhausted,
  shouldSoftGuardHydrogen
} = require('../lib/relay');
const { freeStateFilePath, loadFreeState, writeFreeState, envPositiveNumber, hydrogenUsage } = require('../lib/free-state');

const HELP = `Usage: npm run free-state -- <command> [options]

Inspect or edit the shared free model/pool exhaustion state
($RELAY_FREE_STATE_FILE or ~/.cache/relay/opencode-free-state.json).

Commands:
  status [--json]
      Show active free pool/model limits. Prints OK when there are none.
  mark --provider <id> [--pool <name>] [--scope auto|pool|model]
       [--until <utc-day|30m|1h|2d|ISO>] [--reason <text>]
      Record an exhausted free model, or a whole pool. --scope auto (the
      default) marks the pool when --reason looks like a free usage limit
      error and the provider belongs to a free pool, otherwise it marks the
      specific model. --until defaults to the next UTC midnight.
  check --provider <id>
      Exit 0 with AVAILABLE when the model may be used, exit 1 with
      EXHAUSTED and the recorded window when it is blocked.
  clear [--pool <name>] [--provider <id>] [--all]
      Remove recorded exhaustion entries.
  -h, --help
      Show this help.

Env:
  RELAY_FREE_STATE_FILE  State file path (default:
                         ~/.cache/relay/opencode-free-state.json)
  BRIDGE_USAGE_LOG       Usage log to count for the daily Hydrogen soft cap
                         resetting at 15:00 Bangkok (default: ask the bridge, or
                         usage.jsonl in the state folder when it does not
                         answer; 0/off/false/no/none disables it)
  RELAY_HYDROGEN_TOKEN_LIMIT  Daily Hydrogen sent-token soft cap resetting
                         at 15:00 Bangkok (default: ${HYDROGEN_SOFT_CAP_TOKENS})
`;

const VALUE_FLAGS = new Set(['--provider', '--pool', '--scope', '--until', '--reason']);
const BOOL_FLAGS = new Set(['--json', '--all', '--help', '-h']);

async function hydrogenStatus(now = new Date()) {
  const usage = await hydrogenUsage(null, now);
  const limit = envPositiveNumber('RELAY_HYDROGEN_TOKEN_LIMIT') || HYDROGEN_SOFT_CAP_TOKENS;
  const guard = shouldSoftGuardHydrogen({ sentTokens: usage.sentTokens, limit });
  return {
    provider: CODER_HYDROGEN,
    sentTokens: usage.sentTokens,
    requests: usage.requests,
    limit: guard.limit,
    guarded: guard.guarded
  };
}

function hydrogenLine(hydrogen) {
  const state = hydrogen.guarded ? 'EXHAUSTED (soft cap reached)' : 'AVAILABLE';
  return `hydrogen: ${hydrogen.sentTokens} / ${hydrogen.limit} sent tokens (since 15:00 Bangkok, ${hydrogen.requests} requests) ${state}`;
}

function parseOptions(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    let inline = null;
    if (arg.startsWith('--') && arg.includes('=')) {
      const eq = arg.indexOf('=');
      inline = arg.slice(eq + 1);
      arg = arg.slice(0, eq);
    }
    if (BOOL_FLAGS.has(arg)) {
      if (arg === '--help' || arg === '-h') opts.help = true;
      else opts[arg.slice(2)] = true;
      continue;
    }
    if (VALUE_FLAGS.has(arg)) {
      let value = inline;
      if (value === null) {
        if (i + 1 >= argv.length) throw new Error(`${arg} needs a value`);
        value = argv[++i];
      }
      opts[arg.slice(2)] = value;
      continue;
    }
    if (arg.startsWith('-') && arg !== '-') throw new Error(`unknown flag ${arg}`);
    opts._.push(arg);
  }
  return opts;
}

function poolLine(entry) {
  const bits = [
    `EXHAUSTED pool ${entry.pool}: until ${entry.untilBangkok} Bangkok (${entry.until} UTC)`
  ];
  bits.push(`provider ${entry.provider || '-'}`);
  if (entry.reason) bits.push(`reason: ${entry.reason}`);
  return bits.join(', ');
}

function modelLine(entry) {
  const bits = [
    `EXHAUSTED model ${entry.provider}: until ${entry.untilBangkok} Bangkok (${entry.until} UTC)`
  ];
  bits.push(`provider ${entry.provider}`);
  if (entry.reason) bits.push(`reason: ${entry.reason}`);
  return bits.join(', ');
}

async function runStatus(opts) {
  const file = freeStateFilePath();
  const active = activeFreeExhaustions(loadFreeState(file));
  const hydrogen = await hydrogenStatus(new Date(active.now));
  if (opts.json) {
    console.log(JSON.stringify({ ...active, hydrogen }, null, 2));
    return 0;
  }
  console.log(`free state: ${file}`);
  console.log(`now: ${active.bangkokNow} Bangkok (${active.now} UTC)`);
  console.log(hydrogenLine(hydrogen));
  if (active.pools.length === 0 && active.models.length === 0) {
    console.log('OK: no active free model/pool limits');
    return 0;
  }
  for (const entry of active.pools) console.log(poolLine(entry));
  for (const entry of active.models) console.log(modelLine(entry));
  return 0;
}

function runMark(opts) {
  const provider = opts.provider;
  if (!provider) throw new Error('mark: --provider is required');
  const scope = String(opts.scope || 'auto').toLowerCase();
  if (!['auto', 'pool', 'model'].includes(scope)) {
    throw new Error(`mark: --scope must be auto, pool, or model (got "${opts.scope}")`);
  }
  const file = freeStateFilePath();
  let state = loadFreeState(file);
  const now = new Date();
  const reason = opts.reason || '';
  const pool = opts.pool || freePool(provider);
  const markPool = scope === 'pool' || (scope === 'auto' && isFreeUsageLimitError(reason) && freePool(provider));

  if (markPool) {
    if (!pool) throw new Error('mark: --pool is required when the provider is not a free model id');
    state = recordPoolExhausted(state, pool, { now, provider, reason });
    writeFreeState(file, state);
    const event = state.poolEvents[pool];
    console.log(`recorded pool ${pool} exhausted until ${formatBangkokTime(event.until)} Bangkok (${event.until} UTC)`);
    if (event.provider) console.log(`  provider: ${event.provider}`);
    if (event.reason) console.log(`  reason:   ${event.reason}`);
    return 0;
  }

  const until = parseUntilOption(opts.until, now);
  state = recordModelExhausted(state, provider, { now, until, reason });
  writeFreeState(file, state);
  const entry = state.exhaustedModels[provider];
  console.log(`recorded model ${provider} exhausted until ${formatBangkokTime(entry.until)} Bangkok (${entry.until} UTC)`);
  if (entry.reason) console.log(`  reason:   ${entry.reason}`);
  return 0;
}

function exhaustionWindow(state, provider, now) {
  const entry = state.exhaustedModels && state.exhaustedModels[provider];
  if (entry && Number.isFinite(Date.parse(entry.until)) && Date.parse(entry.until) > now.getTime()) {
    const bits = [`until ${formatBangkokTime(entry.until)} Bangkok (${new Date(Date.parse(entry.until)).toISOString()} UTC)`];
    if (entry.reason) bits.push(`reason: ${entry.reason}`);
    return bits.join(', ');
  }
  const pool = freePool(provider);
  const event = pool && state.poolEvents && typeof state.poolEvents === 'object' ? state.poolEvents[pool] : null;
  const until = event && Number.isFinite(Date.parse(event.until)) ? event.until : nextUtcMidnight(now);
  const bits = [`until ${formatBangkokTime(until)} Bangkok (${until} UTC)`];
  if (pool) bits.push(`pool ${pool}`);
  if (event && event.provider) bits.push(`provider ${event.provider}`);
  if (event && event.reason) bits.push(`reason: ${event.reason}`);
  return bits.join(', ');
}

async function runCheck(opts) {
  const provider = opts.provider;
  if (!provider) throw new Error('check: --provider is required');
  const state = loadFreeState(freeStateFilePath());
  const now = new Date();
  if (!isModelExhausted(state, provider, now)) {
    if (provider === CODER_HYDROGEN) {
      const hydrogen = await hydrogenStatus(now);
      if (hydrogen.guarded) {
        console.log(
          `EXHAUSTED ${provider}: hydrogen soft cap reached ` +
          `(${hydrogen.sentTokens} / ${hydrogen.limit} sent tokens since 15:00 Bangkok, ${hydrogen.requests} requests)`
        );
        return 1;
      }
    }
    console.log(`AVAILABLE ${provider}`);
    return 0;
  }
  console.log(`EXHAUSTED ${provider}: ${exhaustionWindow(state, provider, now)}`);
  return 1;
}

function runClear(opts) {
  if (!opts.all && !opts.pool && !opts.provider) {
    throw new Error('clear: pass --pool, --provider, or --all');
  }
  const file = freeStateFilePath();
  const state = loadFreeState(file);
  const next = clearFreeExhaustion(state, {
    pool: opts.pool || null,
    provider: opts.provider || null,
    all: !!opts.all
  });
  writeFreeState(file, next);
  const what = opts.all
    ? 'all free exhaustion entries'
    : [opts.pool && `pool ${opts.pool}`, opts.provider && `provider ${opts.provider}`].filter(Boolean).join(' and ');
  console.log(`cleared ${what} in ${file}`);
  return 0;
}

async function main(argv) {
  let opts;
  try {
    opts = parseOptions(argv);
  } catch (err) {
    console.error(`free-state: ${err.message}`);
    return 2;
  }
  const command = opts._[0] || '';
  if (opts.help || command === 'help') {
    console.log(HELP);
    return 0;
  }
  if (!command) {
    console.error(`free-state: missing command\n\n${HELP}`);
    return 2;
  }
  try {
    if (command === 'status') return await runStatus(opts);
    if (command === 'mark') return runMark(opts);
    if (command === 'check') return await runCheck(opts);
    if (command === 'clear') return runClear(opts);
    console.error(`free-state: unknown command "${command}"\n\n${HELP}`);
    return 2;
  } catch (err) {
    console.error(`free-state: ${err && err.message ? err.message : err}`);
    return 1;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}

module.exports = { main };
