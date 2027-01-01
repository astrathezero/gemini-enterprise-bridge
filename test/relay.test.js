'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');

const {
  DEFAULT_CODER_FREE_FALLBACKS,
  CODER_HYDROGEN,
  HYDROGEN_SOFT_CAP_TOKENS,
  hydrogenCycleStart,
  hydrogenUsageCycle,
  hydrogenSoftCapTokens,
  shouldSoftGuardHydrogen,
  isEnterpriseQuotaError,
  WEEKLY_LOW_REMAINING_PCT,
  ZONE_GREEN_FACTOR,
  FREE_SOFT_GUARD_RATIO,
  parseArgs,
  stripMarkers,
  extractPlan,
  extractPlanBlock,
  parseVerdict,
  assistantTextsAfterLastUser,
  hasEnterpriseTab,
  isGeminiBridgeProvider,
  isDeepSeekPeakTime,
  coderChainForTime,
  parseQuotaWindows,
  parseMonthlyQuota,
  daysUntil,
  pruneSnapshots,
  computeBurnRate,
  quotaZone,
  coderChainForZone,
  isServerPlan,
  isExcludedFreeModel,
  freeModelsFromList,
  orderFreeFallbacks,
  buildCoderAttempts,
  isFreeUsageLimitError,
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
  formatTimestamp,
  makeTitle,
  shortModel,
  capHead,
  capTail,
  parseJsonOutput,
  plannerPrompt,
  coderPrompt,
  coderFixPrompt,
  reviewPrompt,
  codeReport
} = require('../lib/relay');

const RELAY_SCRIPT = path.join(__dirname, '..', 'scripts', 'relay.js');
const FREE_STATE_SCRIPT = path.join(__dirname, '..', 'scripts', 'free-state.js');
const OFF_PEAK_NOW = new Date('2026-12-21T00:30:00Z');
const PEAK_NOW = new Date('2026-12-21T02:00:00Z');
const QUOTA_RESET_20D_AFTER_DEFAULT_NOW = '2027-01-10T00:30:00Z';
const DEEPSEEK_FREE = 'opencode/opencode/deepseek-v4.1-flash-free';
const HYDROGEN = 'opencode/gemini-bridge/gemini-enterprise-hydrogen';
// Full fallback chain for a zone/time: Hydrogen -> paid.
const chainFallbacks = (paid) => [HYDROGEN, ...paid];
const DEEPSEEK_GO = 'opencode/opencode-go/deepseek-v4.1-flash';
const EMBER_GO = 'opencode/opencode-go/muse-ember-1.1';
const GENERIC_GO_FREE = 'opencode/opencode-go/model-c-free';

function monthlyQuotaFixture(
  remainingPct,
  resetsAt = QUOTA_RESET_20D_AFTER_DEFAULT_NOW,
  weekly = { remainingPct: 53.56, resetsAt: '2026-12-21T00:00:00.000Z' }
) {
  return [
    { sourceId: 'claude', report: { windows: [] } },
    {
      sourceId: 'opencode-go',
      report: {
        windows: [
          { id: 'rolling', remainingPct: 90.28, resetsAt: '2026-12-21T10:38:12.000Z' },
          { id: 'weekly', remainingPct: weekly.remainingPct, resetsAt: weekly.resetsAt },
          { id: 'monthly', remainingPct, resetsAt }
        ]
      }
    }
  ];
}

function seedUsageSnapshots(file, snapshots) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(snapshots));
}

// --- unit: coder selection by Bangkok time ----------------------------------

test('isDeepSeekPeakTime: Bangkok peak windows and boundaries from UTC instants', () => {
  const cases = [
    ['2026-12-21T00:30:00Z', false, 'Monday 07:30 Bangkok off-peak'],
    ['2026-12-21T01:00:00Z', true, 'Monday 08:00 Bangkok peak start inclusive'],
    ['2026-12-21T03:59:00Z', true, 'Monday 10:59 Bangkok still peak'],
    ['2026-12-21T04:00:00Z', false, 'Monday 11:00 Bangkok peak end exclusive'],
    ['2026-12-21T05:30:00Z', false, 'Monday 12:30 Bangkok off-peak'],
    ['2026-12-21T06:00:00Z', true, 'Monday 13:00 Bangkok peak start inclusive'],
    ['2026-12-21T09:59:00Z', true, 'Monday 16:59 Bangkok still peak'],
    ['2026-12-21T10:00:00Z', false, 'Monday 17:00 Bangkok peak end exclusive'],
    ['2026-12-19T02:00:00Z', false, 'Saturday 09:00 Bangkok off-peak'],
    ['2026-12-20T02:00:00Z', false, 'Sunday 09:00 Bangkok off-peak']
  ];
  for (const [iso, expected, label] of cases) {
    assert.equal(isDeepSeekPeakTime(new Date(iso)), expected, `${label} (${iso})`);
  }
});

test('coderChainForTime: clean free models -> Hydrogen -> off-peak DeepSeek -> Ember, peak Ember -> DeepSeek', () => {
  assert.equal(CODER_HYDROGEN, HYDROGEN);
  assert.equal(HYDROGEN_SOFT_CAP_TOKENS, 500000);
  assert.deepEqual(coderChainForTime(OFF_PEAK_NOW), {
    coder: DEEPSEEK_FREE,
    fallbacks: chainFallbacks([DEEPSEEK_GO, EMBER_GO])
  });
  assert.deepEqual(coderChainForTime(PEAK_NOW), {
    coder: DEEPSEEK_FREE,
    fallbacks: chainFallbacks([EMBER_GO, DEEPSEEK_GO])
  });
});

test('parseMonthlyQuota: reads opencode-go monthly remainingPct and resetsAt from array or JSON text', () => {
  const fixture = monthlyQuotaFixture(72, '2027-01-08T08:53:33.000Z');
  const expected = { remainingPct: 72, resetsAt: '2027-01-08T08:53:33.000Z' };
  assert.deepEqual(parseMonthlyQuota(fixture), expected);
  assert.deepEqual(parseMonthlyQuota(JSON.stringify(fixture)), expected);
  assert.equal(parseMonthlyQuota('{not json'), null);
  assert.equal(parseMonthlyQuota([{ sourceId: 'claude', report: { windows: [] } }]), null);
  assert.equal(parseMonthlyQuota([{
    sourceId: 'opencode-go',
    report: { windows: [{ id: 'weekly', remainingPct: 50, resetsAt: '2027-01-01T00:00:00Z' }] }
  }]), null);
  assert.equal(parseMonthlyQuota(null), null);
  assert.equal(parseMonthlyQuota({}), null);
});

test('daysUntil: future date returns day count, past or invalid returns 0', () => {
  const now = new Date('2026-12-19T00:00:00Z');
  assert.equal(daysUntil('2027-01-08T00:00:00Z', now), 20);
  assert.equal(daysUntil('2026-12-18T00:00:00Z', now), 0);
  assert.equal(daysUntil('not-a-date', now), 0);
  assert.equal(daysUntil(null, now), 0);
});

test('parseQuotaWindows: reads monthly and weekly windows from opencode-go entry', () => {
  const weekly = { remainingPct: 40.5, resetsAt: '2026-12-22T00:00:00.000Z' };
  const fixture = monthlyQuotaFixture(72, '2027-01-08T08:53:33.000Z', weekly);
  const expected = {
    monthly: { remainingPct: 72, resetsAt: '2027-01-08T08:53:33.000Z' },
    weekly
  };
  assert.deepEqual(parseQuotaWindows(fixture), expected);
  assert.deepEqual(parseQuotaWindows(JSON.stringify(fixture)), expected);
  assert.deepEqual(parseMonthlyQuota(fixture), expected.monthly);
  assert.equal(parseQuotaWindows('{not json'), null);
  assert.equal(parseQuotaWindows([{ sourceId: 'claude', report: { windows: [] } }]), null);
  assert.equal(parseQuotaWindows(null), null);
  assert.equal(parseQuotaWindows({}), null);

  const weeklyOnly = [{
    sourceId: 'opencode-go',
    report: { windows: [{ id: 'weekly', remainingPct: 50, resetsAt: '2027-01-01T00:00:00Z' }] }
  }];
  assert.deepEqual(parseQuotaWindows(weeklyOnly), {
    monthly: null,
    weekly: { remainingPct: 50, resetsAt: '2027-01-01T00:00:00Z' }
  });
  assert.equal(parseMonthlyQuota(weeklyOnly), null);
});

test('pruneSnapshots: drops snapshots older than 7 days and ignores corrupt entries', () => {
  const now = new Date('2026-12-21T00:00:00Z');
  const at = (days) => new Date(now.getTime() - days * 86400000).toISOString();
  const old = { at: at(8), remainingPct: 90 };
  const exactlySeven = { at: at(7), remainingPct: 85 };
  const three = { at: at(3), remainingPct: 70 };
  const one = { at: at(1), remainingPct: 60 };
  const snapshots = [
    old,
    null,
    { at: 'not-a-date', remainingPct: 80 },
    exactlySeven,
    three,
    { at: at(2) },
    { at: at(2), remainingPct: 'bad' },
    one
  ];
  assert.deepEqual(pruneSnapshots(snapshots, now), [exactlySeven, three, one]);
  assert.deepEqual(pruneSnapshots(null, now), []);
});

test('pruneSnapshots: an increase drops snapshots up to and including the last increase', () => {
  const now = new Date('2026-12-21T00:00:00Z');
  const at = (days) => new Date(now.getTime() - days * 86400000).toISOString();
  const a = { at: at(5), remainingPct: 90 };
  const b = { at: at(4), remainingPct: 80 };
  const c = { at: at(3), remainingPct: 20 };
  const d = { at: at(2), remainingPct: 95 };
  const e = { at: at(1), remainingPct: 94 };
  assert.deepEqual(pruneSnapshots([a, b, c, d, e], now), [e]);

  const first = { at: at(6), remainingPct: 50 };
  const firstInc = { at: at(5), remainingPct: 55 };
  const mid = { at: at(4), remainingPct: 40 };
  const secondInc = { at: at(3), remainingPct: 45 };
  const after = { at: at(2), remainingPct: 30 };
  const latest = { at: at(1), remainingPct: 20 };
  assert.deepEqual(pruneSnapshots([first, firstInc, mid, secondInc, after, latest], now), [after, latest]);
});

test('computeBurnRate: null under two points, numeric average drop, zero when flat or rising', () => {
  const now = new Date('2026-12-21T00:00:00Z');
  const at = (days) => new Date(now.getTime() - days * 86400000).toISOString();
  assert.equal(computeBurnRate([], now), null);
  assert.equal(computeBurnRate([{ at: at(2), remainingPct: 80 }], now), null);
  assert.equal(computeBurnRate([
    { at: at(2), remainingPct: 80 },
    { at: at(2), remainingPct: 75 }
  ], now), null);
  assert.equal(computeBurnRate([
    { at: at(7), remainingPct: 80 },
    { at: at(3), remainingPct: 70 }
  ], now), 2.5);
  assert.equal(computeBurnRate([
    { at: at(3), remainingPct: 50 },
    { at: at(1), remainingPct: 50 }
  ], now), 0);
  assert.equal(computeBurnRate([
    { at: at(3), remainingPct: 50 },
    { at: at(1), remainingPct: 60 }
  ], now), 0);
  assert.equal(computeBurnRate([
    { at: at(9), remainingPct: 99 },
    { at: at(2), remainingPct: 60 }
  ], now), null);
});

test('quotaZone: red/yellow/green boundaries with 2 percent reserve floor, legacy 3 percent rule, and weekly cap', () => {
  const now = new Date('2026-12-21T00:00:00Z');
  const resetsAt = '2026-12-31T00:00:00Z';
  const quota = (remainingPct) => ({ remainingPct, resetsAt });
  const weeklyHigh = { remainingPct: 60, resetsAt: '2026-12-28T00:00:00Z' };
  const burnRate = 2;
  assert.equal(WEEKLY_LOW_REMAINING_PCT, 25);
  assert.equal(ZONE_GREEN_FACTOR, 1.5);

  // usable = remainingPct - 2 over 10 days: 22 -> 2.0/day, 32 -> 3.0/day
  assert.equal(quotaZone({ quota: quota(21.9), weekly: weeklyHigh, burnRate, now }), 'red');
  assert.equal(quotaZone({ quota: quota(22), weekly: weeklyHigh, burnRate, now }), 'yellow');
  assert.equal(quotaZone({ quota: quota(31.9), weekly: weeklyHigh, burnRate, now }), 'yellow');
  assert.equal(quotaZone({ quota: quota(32), weekly: weeklyHigh, burnRate, now }), 'green');
  assert.equal(quotaZone({ quota: quota(35), weekly: weeklyHigh, burnRate, now }), 'green');

  // at or below the 2 percent reserve floor is always red, even with a distant reset
  assert.equal(quotaZone({ quota: quota(2), weekly: weeklyHigh, burnRate, now }), 'red');
  assert.equal(quotaZone({ quota: quota(1.5), weekly: weeklyHigh, burnRate, now }), 'red');
  assert.equal(quotaZone({ quota: { remainingPct: 2, resetsAt: '2027-01-20T00:00:00Z' }, burnRate: null, now }), 'red');
  assert.equal(quotaZone({ quota: quota(5), burnRate: null, now, reservePct: 5 }), 'red');

  assert.equal(quotaZone({ quota: quota(31.9), weekly: weeklyHigh, burnRate: null, now }), 'red');
  assert.equal(quotaZone({ quota: quota(32), weekly: weeklyHigh, burnRate: null, now }), 'green');
  // 62 percent over 20 days: usable 60 -> 3.0/day (green); 61.9 -> 2.995/day (red)
  const now20 = new Date('2026-12-19T00:00:00Z');
  const reset20 = '2027-01-08T00:00:00Z';
  assert.equal(quotaZone({ quota: { remainingPct: 62, resetsAt: reset20 }, burnRate: null, now: now20 }), 'green');
  assert.equal(quotaZone({ quota: { remainingPct: 61.9, resetsAt: reset20 }, burnRate: null, now: now20 }), 'red');
  assert.equal(quotaZone({ quota: { remainingPct: 62, resetsAt: reset20 }, burnRate: 2, now: now20 }), 'green');
  assert.equal(quotaZone({ quota: { remainingPct: 61.9, resetsAt: reset20 }, burnRate: 2, now: now20 }), 'yellow');
  assert.equal(quotaZone({ quota: null, weekly: { remainingPct: 5, resetsAt: '2026-12-25T00:00:00Z' }, burnRate, now }), 'green');

  assert.equal(quotaZone({
    quota: quota(90),
    weekly: { remainingPct: 20, resetsAt: '2026-12-24T00:00:00Z' },
    burnRate,
    now
  }), 'red');
  assert.equal(quotaZone({
    quota: quota(90),
    weekly: { remainingPct: 20, resetsAt: '2026-12-21T12:00:00Z' },
    burnRate,
    now
  }), 'green');
  assert.equal(quotaZone({
    quota: quota(90),
    weekly: { remainingPct: 25, resetsAt: '2026-12-24T00:00:00Z' },
    burnRate,
    now
  }), 'green');
});

test('coderChainForZone: Daily Free First for every zone (red, yellow, green)', () => {
  for (const now of [OFF_PEAK_NOW, PEAK_NOW]) {
    assert.deepEqual(coderChainForZone({ now, zone: 'red' }), {
      coder: DEEPSEEK_FREE,
      fallbacks: chainFallbacks([EMBER_GO, DEEPSEEK_GO])
    });
  }
  assert.deepEqual(coderChainForZone({ now: OFF_PEAK_NOW, zone: 'yellow' }), {
    coder: DEEPSEEK_FREE,
    fallbacks: chainFallbacks([DEEPSEEK_GO])
  });
  assert.deepEqual(coderChainForZone({ now: PEAK_NOW, zone: 'yellow' }), {
    coder: DEEPSEEK_FREE,
    fallbacks: chainFallbacks([EMBER_GO])
  });
  assert.deepEqual(coderChainForZone({ now: OFF_PEAK_NOW, zone: 'green' }), coderChainForTime(OFF_PEAK_NOW));
  assert.deepEqual(coderChainForZone({ now: PEAK_NOW, zone: 'green' }), coderChainForTime(PEAK_NOW));
  assert.deepEqual(coderChainForZone({ now: OFF_PEAK_NOW }), coderChainForTime(OFF_PEAK_NOW));

  assert.deepEqual(coderChainForZone({ now: OFF_PEAK_NOW, zone: 'green', skipHydrogen: true }), {
    coder: DEEPSEEK_FREE,
    fallbacks: [DEEPSEEK_GO, EMBER_GO]
  });
  assert.deepEqual(coderChainForZone({ now: PEAK_NOW, zone: 'green', skipHydrogen: true }), {
    coder: DEEPSEEK_FREE,
    fallbacks: [EMBER_GO, DEEPSEEK_GO]
  });
  assert.deepEqual(coderChainForZone({ now: OFF_PEAK_NOW, zone: 'red', skipHydrogen: true }), {
    coder: DEEPSEEK_FREE,
    fallbacks: [EMBER_GO, DEEPSEEK_GO]
  });
  assert.deepEqual(coderChainForZone({ now: OFF_PEAK_NOW, zone: 'yellow', skipHydrogen: true }), {
    coder: DEEPSEEK_FREE,
    fallbacks: [DEEPSEEK_GO]
  });
  assert.deepEqual(coderChainForZone({ now: PEAK_NOW, zone: 'yellow', skipHydrogen: true }), {
    coder: DEEPSEEK_FREE,
    fallbacks: [EMBER_GO]
  });
});

test('parseArgs: time-dependent defaults for injected off-peak and on-peak instants', () => {
  const off = parseArgs(['do the thing'], OFF_PEAK_NOW);
  assert.equal(off.coder, DEEPSEEK_FREE);
  assert.equal(off.coderExplicit, false);
  assert.equal(off.coderFallback, HYDROGEN);
  assert.deepEqual(off.coderFallbacks, chainFallbacks([DEEPSEEK_GO, EMBER_GO]));

  const peak = parseArgs(['do the thing'], PEAK_NOW);
  assert.equal(peak.coder, DEEPSEEK_FREE);
  assert.equal(peak.coderExplicit, false);
  assert.equal(peak.coderFallback, HYDROGEN);
  assert.deepEqual(peak.coderFallbacks, chainFallbacks([EMBER_GO, DEEPSEEK_GO]));

  const explicitCoder = parseArgs(['do the thing', '--coder', 'opencode/example/model'], PEAK_NOW);
  assert.equal(explicitCoder.coder, 'opencode/example/model');
  assert.equal(explicitCoder.coderExplicit, true);
  assert.deepEqual(explicitCoder.coderFallbacks, chainFallbacks([EMBER_GO, DEEPSEEK_GO]));

  const explicitChain = parseArgs(['do the thing', '--coder-fallbacks', 'opencode/example/a'], PEAK_NOW);
  assert.deepEqual(explicitChain.coderFallbacks, ['opencode/example/a']);
  assert.equal(explicitChain.coderFallback, 'opencode/example/a');
});

// --- unit: arg parsing -----------------------------------------------------

test('parseArgs defaults', () => {
  const o = parseArgs(['do the thing'], OFF_PEAK_NOW);
  assert.equal(o.task, 'do the thing');
  assert.equal(o.planner, 'opencode/gemini-bridge/gemini-enterprise');
  assert.equal(o.coder, DEEPSEEK_FREE);
  assert.equal(o.coderExplicit, false);
  assert.equal(o.coderFallback, HYDROGEN);
  assert.deepEqual(o.coderFallbacks, chainFallbacks([DEEPSEEK_GO, EMBER_GO]));
  assert.equal(o.coderFreeFallbacks, 'auto');
  assert.equal(o.bridge, 'http://localhost:8765');
  assert.equal(o.timeout, '15m');
  assert.equal(o.rounds, 1);
  assert.equal(o.yes, false);
  assert.equal(o.planOnly, false);
  assert.equal(o.review, false);
  assert.equal(o.testCommand, null);
  assert.equal(o.cwd, process.cwd());
});

test('parseArgs joins bare words and accepts flags with = and with values', () => {
  const o = parseArgs(['add', 'dark', 'mode', '--cwd=/tmp/x', '--planner', 'p/model', '--yes', '--review', '--rounds=2', '--test', 'npm test', '--timeout', '5m']);
  assert.equal(o.task, 'add dark mode');
  assert.equal(o.cwd, '/tmp/x');
  assert.equal(o.planner, 'p/model');
  assert.equal(o.yes, true);
  assert.equal(o.review, true);
  assert.equal(o.rounds, 2);
  assert.equal(o.testCommand, 'npm test');
  assert.equal(o.timeout, '5m');
});

test('parseArgs: --coder-fallback defaults, custom value, and off/none disabling', () => {
  assert.equal(parseArgs(['do the thing'], OFF_PEAK_NOW).coderFallback, HYDROGEN);
  assert.deepEqual(parseArgs(['do the thing'], OFF_PEAK_NOW).coderFallbacks, chainFallbacks([DEEPSEEK_GO, EMBER_GO]));
  assert.equal(
    parseArgs(['do the thing', '--coder-fallback', GENERIC_GO_FREE], OFF_PEAK_NOW).coderFallback,
    GENERIC_GO_FREE
  );
  const single = parseArgs(['do the thing', '--coder-fallback=opencode/example/model'], OFF_PEAK_NOW);
  assert.equal(single.coderFallback, 'opencode/example/model');
  assert.deepEqual(single.coderFallbacks, ['opencode/example/model']);
  assert.equal(parseArgs(['do the thing', '--coder-fallback', 'off'], OFF_PEAK_NOW).coderFallback, null);
  assert.deepEqual(parseArgs(['do the thing', '--coder-fallback', 'off'], OFF_PEAK_NOW).coderFallbacks, []);
  assert.equal(parseArgs(['do the thing', '--coder-fallback=none'], OFF_PEAK_NOW).coderFallback, null);
  assert.deepEqual(parseArgs(['do the thing', '--coder-fallback=none'], OFF_PEAK_NOW).coderFallbacks, []);
  assert.equal(parseArgs(['do the thing', '--coder-fallback', 'OFF'], OFF_PEAK_NOW).coderFallback, null);
  assert.equal(parseArgs(['do the thing'], OFF_PEAK_NOW).coderExplicit, false);
  assert.equal(parseArgs(['do the thing', '--coder', 'opencode/example/model'], OFF_PEAK_NOW).coderExplicit, true);
});

test('parseArgs: --coder-fallbacks parses a comma list, off/none disables, and the last flag wins', () => {
  const list = parseArgs(['do the thing', '--coder-fallbacks', 'opencode/example/a, opencode/example/b , opencode/example/c']);
  assert.deepEqual(list.coderFallbacks, ['opencode/example/a', 'opencode/example/b', 'opencode/example/c']);
  assert.equal(list.coderFallback, 'opencode/example/a');

  const withEq = parseArgs(['do the thing', '--coder-fallbacks=opencode/example/a,opencode/example/b']);
  assert.deepEqual(withEq.coderFallbacks, ['opencode/example/a', 'opencode/example/b']);
  assert.equal(withEq.coderFallback, 'opencode/example/a');

  assert.equal(parseArgs(['do the thing', '--coder-fallbacks', 'off']).coderFallback, null);
  assert.deepEqual(parseArgs(['do the thing', '--coder-fallbacks', 'off']).coderFallbacks, []);
  assert.equal(parseArgs(['do the thing', '--coder-fallbacks=NONE']).coderFallback, null);
  assert.deepEqual(parseArgs(['do the thing', '--coder-fallbacks', 'None']).coderFallbacks, []);

  const singleLast = parseArgs(['do the thing', '--coder-fallbacks', 'opencode/example/a,opencode/example/b', '--coder-fallback', 'opencode/example/only']);
  assert.deepEqual(singleLast.coderFallbacks, ['opencode/example/only']);
  assert.equal(singleLast.coderFallback, 'opencode/example/only');

  const listLast = parseArgs(['do the thing', '--coder-fallback', 'opencode/example/only', '--coder-fallbacks', 'opencode/example/a, opencode/example/b']);
  assert.deepEqual(listLast.coderFallbacks, ['opencode/example/a', 'opencode/example/b']);
  assert.equal(listLast.coderFallback, 'opencode/example/a');

  const offLast = parseArgs(['do the thing', '--coder-fallbacks', 'opencode/example/a', '--coder-fallback', 'off']);
  assert.deepEqual(offLast.coderFallbacks, []);
  assert.equal(offLast.coderFallback, null);

  const onLast = parseArgs(['do the thing', '--coder-fallback', 'none', '--coder-fallbacks', 'opencode/example/a']);
  assert.deepEqual(onLast.coderFallbacks, ['opencode/example/a']);
  assert.equal(onLast.coderFallback, 'opencode/example/a');
});

test('parseArgs: coderFallbackExplicit is false by default and true for each fallback flag', () => {
  assert.equal(parseArgs(['do the thing'], OFF_PEAK_NOW).coderFallbackExplicit, false);
  assert.equal(
    parseArgs(['do the thing', '--coder-fallback', 'opencode/opencode-go/muse-ember-1.1'], OFF_PEAK_NOW).coderFallbackExplicit,
    true
  );
  assert.equal(parseArgs(['do the thing', '--coder-fallback=off'], OFF_PEAK_NOW).coderFallbackExplicit, true);
  assert.equal(
    parseArgs(['do the thing', '--coder-fallbacks', 'opencode/opencode-go/muse-ember-1.1'], OFF_PEAK_NOW).coderFallbackExplicit,
    true
  );
  assert.equal(parseArgs(['do the thing', '--coder-fallbacks=off'], OFF_PEAK_NOW).coderFallbackExplicit, true);
  assert.equal(
    parseArgs(['do the thing', '--coder', 'opencode/example/model'], OFF_PEAK_NOW).coderFallbackExplicit,
    false
  );
});

test('parseArgs: --coder-free-fallbacks defaults to auto, off/none disables, comma list parses', () => {
  assert.equal(parseArgs(['do the thing']).coderFreeFallbacks, 'auto');
  assert.equal(parseArgs(['do the thing', '--coder-free-fallbacks', 'auto']).coderFreeFallbacks, 'auto');
  assert.equal(parseArgs(['do the thing', '--coder-free-fallbacks=AUTO']).coderFreeFallbacks, 'auto');
  assert.deepEqual(parseArgs(['do the thing', '--coder-free-fallbacks', 'off']).coderFreeFallbacks, []);
  assert.deepEqual(parseArgs(['do the thing', '--coder-free-fallbacks=none']).coderFreeFallbacks, []);
  assert.deepEqual(parseArgs(['do the thing', '--coder-free-fallbacks', 'Off']).coderFreeFallbacks, []);
  assert.deepEqual(
    parseArgs(['do the thing', '--coder-free-fallbacks', 'opencode/opencode/a-free, opencode/opencode/b-free ,']).coderFreeFallbacks,
    ['opencode/opencode/a-free', 'opencode/opencode/b-free']
  );
  // only the free list is touched; the configured chain keeps its defaults
  const off = parseArgs(['do the thing', '--coder-free-fallbacks', 'off'], OFF_PEAK_NOW);
  assert.deepEqual(off.coderFallbacks, chainFallbacks([DEEPSEEK_GO, EMBER_GO]));
  // and --coder-fallback(s) off leaves the free list on auto
  assert.equal(parseArgs(['do the thing', '--coder-fallbacks', 'off'], OFF_PEAK_NOW).coderFreeFallbacks, 'auto');
});

test('parseArgs: --help needs no task; missing task, unknown flag, bad rounds throw', () => {
  assert.equal(parseArgs(['--help']).help, true);
  assert.equal(parseArgs(['-h']).help, true);
  assert.throws(() => parseArgs([]), /missing task/);
  assert.throws(() => parseArgs(['task', '--nope']), /unknown flag --nope/);
  assert.throws(() => parseArgs(['task', '--rounds', '0']), /--rounds/);
  assert.throws(() => parseArgs(['task', '--rounds', 'two']), /--rounds/);
  assert.throws(() => parseArgs(['task', '--cwd']), /needs a value/);
});

// --- unit: text helpers ----------------------------------------------------

test('stripMarkers removes [[...]] markers', () => {
  assert.equal(stripMarkers('a [[section:scan_project_structure]] b [[x]] c'), 'a  b  c');
  assert.equal(stripMarkers('no markers'), 'no markers');
});

test('extractPlan: ```plan block, markers stripped', () => {
  const text = '[[section:scan_project_structure]]\nHere is the plan:\n\n```plan\n## Goal\nDo it.\n## Steps\n1. One.\n```\nThanks.';
  assert.equal(extractPlan(text), '## Goal\nDo it.\n## Steps\n1. One.');
  assert.equal(extractPlanBlock(text), '## Goal\nDo it.\n## Steps\n1. One.');
});

test('extractPlan: untagged fence is used when there is no ```plan block', () => {
  const text = 'Plan:\n\n```\n## Goal\nUntagged.\n```';
  assert.equal(extractPlan(text), '## Goal\nUntagged.');
  assert.equal(extractPlanBlock(text), null);
});

test('extractPlan: falls back to the whole text, null when empty', () => {
  assert.equal(extractPlan('[[m]] just prose'), 'just prose');
  assert.equal(extractPlan('   '), null);
  assert.equal(extractPlan(''), null);
});

test('extractPlan: last ```plan block wins, other fences ignored for strict extraction', () => {
  const text = '```js\ncode()\n```\n```plan\nfirst\n```\n```plan\nsecond\n```';
  assert.equal(extractPlan(text), 'second');
});

test('assistantTextsAfterLastUser takes only assistant replies after the last user message', () => {
  const items = [
    { type: 'user_message', text: 'plan please' },
    { type: 'assistant_message', text: 'old plan' },
    { type: 'tool_call', name: 'read_file', status: 'completed' },
    { type: 'user_message', text: 'review this' },
    { type: 'assistant_message', text: 'first part' },
    { type: 'assistant_message', text: 'second part' }
  ];
  assert.deepEqual(assistantTextsAfterLastUser(items), ['first part', 'second part']);
  assert.deepEqual(assistantTextsAfterLastUser([]), []);
  assert.deepEqual(assistantTextsAfterLastUser(null), []);
});

test('parseVerdict: APPROVED and CHANGES with a fix plan', () => {
  assert.deepEqual(parseVerdict('```verdict\nAPPROVED\n```'), { verdict: 'APPROVED', plan: null });
  const changed = parseVerdict('```verdict\nCHANGES\n```\n\n```plan\nFix the thing.\n```');
  assert.equal(changed.verdict, 'CHANGES');
  assert.equal(changed.plan, 'Fix the thing.');
  // fallback: bare word, markers stripped
  assert.equal(parseVerdict('[[review]] verdict: CHANGES please').verdict, 'CHANGES');
  assert.equal(parseVerdict('no verdict here').verdict, null);
  assert.equal(parseVerdict('Looks good.\n\n**APPROVED**').verdict, 'APPROVED');
  assert.equal(parseVerdict('Verdict: approved.').verdict, 'APPROVED');
  // anything short of a clear yes does not approve
  assert.equal(parseVerdict('NOT APPROVED').verdict, null);
  assert.equal(parseVerdict('This can be APPROVED once the tests pass.').verdict, null);
  assert.equal(parseVerdict('```verdict\nNOT APPROVED\n```').verdict, null);
  assert.equal(parseVerdict('```verdict\nCHANGES, not APPROVED yet\n```').verdict, 'CHANGES');
  assert.equal(parseVerdict('```verdict\nAPPROVED - no changes needed\n```').verdict, 'APPROVED');
});

test('bridge helpers: enterprise tab detection and status URL', () => {
  assert.equal(hasEnterpriseTab({ tabs: [{ platform: 'Gemini Enterprise', model: 'x' }] }), true);
  assert.equal(hasEnterpriseTab({ tabs: [{ platform: 'ChatGPT' }] }), false);
  assert.equal(hasEnterpriseTab({ connected: false, tabs: [] }), false);
  assert.equal(hasEnterpriseTab({ platform: 'Gemini Enterprise' }), true);
  assert.equal(hasEnterpriseTab(null), false);
  assert.equal(isGeminiBridgeProvider('opencode/gemini-bridge/gemini-enterprise'), true);
  assert.equal(isGeminiBridgeProvider(GENERIC_GO_FREE), false);
  assert.equal(bridgeStatusUrl('http://localhost:8765'), 'http://localhost:8765/api/status');
  assert.equal(bridgeStatusUrl('http://localhost:8765/'), 'http://localhost:8765/api/status');
  assert.equal(bridgeStatusUrl('http://localhost:8765/api/status'), 'http://localhost:8765/api/status');
});

test('small helpers: title, short model, timestamp, caps, json parsing', () => {
  assert.equal(makeTitle('plan', 'x'.repeat(60)), `plan: ${'x'.repeat(40)}`);
  assert.equal(makeTitle('code', '  spaced   task '), 'code: spaced task');
  assert.equal(shortModel('opencode/gemini-bridge/gemini-enterprise'), 'gemini-enterprise');
  assert.equal(formatTimestamp(new Date(2026, 0, 2, 3, 4, 5)), '20260102-030405');
  assert.equal(capHead('abcdef', 3), 'abc');
  assert.equal(capTail('abcdef', 3), 'def');
  assert.deepEqual(parseJsonOutput('noise\n{"id": "a1"}\n'), { id: 'a1' });
  assert.equal(parseJsonOutput('not json'), null);
});

// --- unit: coder free fallbacks --------------------------------------------

test('freeModelsFromList: keeps -free model lines as Paseo ids, in order, no duplicates', () => {
  const text = [
    'opencode/sample-free',
    '',
    'opencode-go/model-c-free',
    '   opencode/sample-free   ',
    'opencode/not-free-model',
    'garbage line',
    'opencode/too/many/slashes-free',
    'opencode/model with space-free'
  ].join('\n');
  assert.deepEqual(freeModelsFromList(text), [
    'opencode/opencode/sample-free',
    GENERIC_GO_FREE
  ]);
  assert.deepEqual(freeModelsFromList(''), []);
  assert.deepEqual(freeModelsFromList(null), []);
});

test('isExcludedFreeModel / freeModelsFromList: jev, iceman, nemotron, tidepool, muse-ember, flint, hy4, and mimo are filtered out', () => {
  assert.equal(isExcludedFreeModel('opencode/opencode-go/iceman-contributor-free'), true);
  assert.equal(isExcludedFreeModel('opencode/opencode/iceman-free'), true);
  assert.equal(isExcludedFreeModel('opencode/opencode/nemotron-3.5-super-vl-free'), true);
  assert.equal(isExcludedFreeModel('opencode/opencode/NEMOTRON-3.5-lightning-free'), true);
  assert.equal(isExcludedFreeModel('opencode/opencode/jev-coder-free'), true);
  assert.equal(isExcludedFreeModel('opencode/opencode/deepseek-v4.1-flash-free'), false);
  assert.equal(isExcludedFreeModel('opencode/opencode/tidepool-alpha-free'), true);
  assert.equal(isExcludedFreeModel('opencode/opencode/muse-ember-1.1-free'), true);
  assert.equal(isExcludedFreeModel('opencode/opencode/flint-v1.1-free'), true);
  assert.equal(isExcludedFreeModel('opencode/opencode/hy4-flash-free'), true);
  assert.equal(isExcludedFreeModel('opencode/opencode/mimo-v2.6-flash-free'), true);
  assert.equal(isExcludedFreeModel('opencode/opencode-go/muse-ember-1.1'), false);
  assert.equal(isExcludedFreeModel('opencode/opencode-go/deepseek-v4.1-flash'), false);
  assert.equal(isExcludedFreeModel(null), false);

  const text = [
    'opencode/iceman-free',
    'opencode-go/iceman-contributor-free',
    'opencode/nemotron-3.5-super-vl-free',
    'opencode/nemotron-3.5-lightning-free',
    'opencode/jev-coder-free',
    'opencode/muse-ember-1.1-free',
    'opencode/flint-v1.1-free',
    'opencode/hy4-flash-free',
    'opencode/mimo-v2.6-flash-free',
    'opencode/deepseek-v4.1-flash-free'
  ].join('\n');
  assert.deepEqual(freeModelsFromList(text), ['opencode/opencode/deepseek-v4.1-flash-free']);
});

test('orderFreeFallbacks: preferred order first, then remaining discovered', () => {
  assert.deepEqual(orderFreeFallbacks([]), [...DEFAULT_CODER_FREE_FALLBACKS]);
  assert.deepEqual(orderFreeFallbacks(null), [...DEFAULT_CODER_FREE_FALLBACKS]);
  assert.deepEqual(orderFreeFallbacks('nope'), [...DEFAULT_CODER_FREE_FALLBACKS]);

  const discovered = [
    'opencode/opencode/custom-new-free',
    'opencode/opencode/deepseek-v4.1-flash-free',
    GENERIC_GO_FREE
  ];
  assert.deepEqual(orderFreeFallbacks(discovered), [
    'opencode/opencode/deepseek-v4.1-flash-free',
    'opencode/opencode/custom-new-free',
    GENERIC_GO_FREE
  ]);
  assert.deepEqual(orderFreeFallbacks(['b', 'a'], ['a']), ['a', 'b']);

  // returns a copy of the defaults, not the shared array
  const copy = orderFreeFallbacks([]);
  copy.push('opencode/opencode/extra-free');
  assert.ok(!DEFAULT_CODER_FREE_FALLBACKS.includes('opencode/opencode/extra-free'));
});

test('buildCoderAttempts: flattens, drops falsy entries and duplicates', () => {
  assert.deepEqual(
    buildCoderAttempts(['a', null, 'b', 'a', '', ['c', 'b', ['d']]]),
    ['a', 'b', 'c', 'd']
  );
  assert.deepEqual(buildCoderAttempts(null), []);
  assert.deepEqual(buildCoderAttempts([]), []);
});

test('isFreeUsageLimitError matches the usage limit text case-insensitively', () => {
  assert.equal(isFreeUsageLimitError('Free usage limit reached'), true);
  assert.equal(isFreeUsageLimitError('error: FREE USAGE LIMIT REACHED for this pool'), true);
  assert.equal(isFreeUsageLimitError('rate limited'), false);
  assert.equal(isFreeUsageLimitError(''), false);
  assert.equal(isFreeUsageLimitError(null), false);
});

test('freePool extracts the opencode pool of a free provider id', () => {
  assert.equal(freePool('opencode/opencode/deepseek-v4.1-flash-free'), 'opencode');
  assert.equal(freePool('opencode/opencode-go/iceman-contributor-free'), 'opencode-go');
  assert.equal(freePool('opencode/opencode-go/deepseek-v4.1-flash'), null);
  assert.equal(freePool('opencode/gemini-bridge/gemini-enterprise'), null);
  assert.equal(freePool('not-a-provider'), null);
  assert.equal(freePool(null), null);
});

test('utcDateKey: UTC calendar day, not local', () => {
  assert.equal(utcDateKey(new Date('2026-12-21T00:30:00Z')), '2026-12-21');
  assert.equal(utcDateKey(new Date('2026-12-21T23:59:59Z')), '2026-12-21');
  assert.equal(utcDateKey(new Date('2026-12-22T00:00:00Z')), '2026-12-22');
  assert.equal(utcDateKey('2026-12-21T18:00:00Z'), '2026-12-21');
  assert.equal(utcDateKey(new Date('invalid')), '');
});

test('parseOpencodeStatsUsage: sums steps and non-cache tokens per free pool', () => {
  const fixture = {
    steps: 500,
    tokens: { input: 1, output: 1, reasoning: 1 },
    models: [
      {
        model: { id: 'deepseek-v4.1-flash-free', providerID: 'opencode', variant: 'default' },
        steps: 12,
        tokens: { input: 800, output: 200, reasoning: 100, cache: { read: 5000, write: 10 } }
      },
      { model: { id: 'sample-free', providerID: 'opencode' }, steps: 8, tokens: { input: 400, output: 100, reasoning: 50 } },
      { model: { id: 'model-c-free', providerID: 'opencode-go' }, steps: 5, tokens: { input: 100, output: 20, reasoning: 10 } },
      { model: { id: 'deepseek-v4.1-flash', providerID: 'opencode-go' }, steps: 99, tokens: { input: 9999, output: 9999, reasoning: 9999 } },
      { model: { id: 'tidepool-alpha-free', providerID: 'other' }, steps: 7, tokens: { input: 1, output: 1, reasoning: 1 } },
      null
    ]
  };
  const expected = {
    opencode: { steps: 20, tokens: 1650 },
    'opencode-go': { steps: 5, tokens: 130 }
  };
  assert.deepEqual(parseOpencodeStatsUsage(fixture), expected);
  assert.deepEqual(parseOpencodeStatsUsage(JSON.stringify(fixture)), expected);
  assert.deepEqual(parseOpencodeStatsUsage({ models: [] }), {
    opencode: { steps: 0, tokens: 0 },
    'opencode-go': { steps: 0, tokens: 0 }
  });
  assert.equal(parseOpencodeStatsUsage('{not json'), null);
  assert.equal(parseOpencodeStatsUsage({}), null);
  assert.equal(parseOpencodeStatsUsage(null), null);
});

test('isPoolExhaustedToday: same UTC day only', () => {
  const state = { exhaustedPools: { opencode: '2026-12-21' } };
  assert.equal(isPoolExhaustedToday(state, 'opencode', new Date('2026-12-21T20:00:00Z')), true);
  assert.equal(isPoolExhaustedToday(state, 'opencode', new Date('2026-12-22T00:00:00Z')), false);
  assert.equal(isPoolExhaustedToday(state, 'opencode-go', new Date('2026-12-21T20:00:00Z')), false);
  assert.equal(isPoolExhaustedToday(null, 'opencode', new Date('2026-12-21T20:00:00Z')), false);
  assert.equal(isPoolExhaustedToday({}, 'opencode', new Date('2026-12-21T20:00:00Z')), false);
});

test('recordPoolExhausted: marks the UTC day, calibrates usage, caps history at 10', () => {
  const now = new Date('2026-12-21T05:00:00Z');
  const original = { exhaustedPools: {}, calibration: {} };
  const first = recordPoolExhausted(original, 'opencode', { now, usage: { steps: 50, tokens: 1200 } });
  assert.equal(first.exhaustedPools.opencode, '2026-12-21');
  assert.deepEqual(first.calibration.opencode, { stepLimits: [50], tokenLimits: [1200] });
  assert.deepEqual(original, { exhaustedPools: {}, calibration: {} }, 'input state not mutated');

  const stepsOnly = recordPoolExhausted(original, 'opencode', { now, usage: { steps: 7, tokens: 0 } });
  assert.deepEqual(stepsOnly.calibration.opencode, { stepLimits: [7], tokenLimits: [] });

  let state = {
    exhaustedPools: { 'opencode-go': '2026-12-20' },
    calibration: { opencode: { stepLimits: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], tokenLimits: [10, 20, 30] } }
  };
  state = recordPoolExhausted(state, 'opencode', { now, usage: { steps: 11, tokens: 40 } });
  assert.equal(state.exhaustedPools.opencode, '2026-12-21');
  assert.equal(state.exhaustedPools['opencode-go'], '2026-12-20', 'other pools kept');
  assert.deepEqual(state.calibration.opencode.stepLimits, [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  assert.deepEqual(state.calibration.opencode.tokenLimits, [10, 20, 30, 40]);

  const noUsage = recordPoolExhausted(original, 'opencode-go', { now });
  assert.equal(noUsage.exhaustedPools['opencode-go'], '2026-12-21');
  assert.deepEqual(noUsage.calibration['opencode-go'], { stepLimits: [], tokenLimits: [] });
});

test('nextUtcMidnight: next 00:00 UTC strictly after now, empty for invalid dates', () => {
  assert.equal(nextUtcMidnight(new Date('2026-12-21T05:30:00Z')), '2026-12-22T00:00:00.000Z');
  assert.equal(nextUtcMidnight(new Date('2026-12-21T00:00:00Z')), '2026-12-22T00:00:00.000Z', 'exactly midnight rolls to the next day');
  assert.equal(nextUtcMidnight('2026-12-21T23:59:59Z'), '2026-12-22T00:00:00.000Z');
  assert.equal(nextUtcMidnight(new Date('2026-12-21T00:00:00.001Z')), '2026-12-22T00:00:00.000Z');
  assert.equal(nextUtcMidnight(new Date('invalid')), '');
});

test('formatBangkokTime: UTC+7 wall time with no daylight saving, empty for invalid dates', () => {
  assert.equal(formatBangkokTime('2026-12-21T00:30:00Z'), '2026-12-21 07:30+07:00');
  assert.equal(formatBangkokTime(new Date('2026-12-21T17:00:00Z')), '2026-12-22 00:00+07:00');
  assert.equal(formatBangkokTime(Date.parse('2026-12-21T23:59:00Z')), '2026-12-22 06:59+07:00');
  assert.equal(formatBangkokTime(new Date('invalid')), '');
  assert.equal(formatBangkokTime('not-a-date'), '');
});

test('parseUntilOption: utc-day default, relative durations, ISO timestamps, invalid input throws', () => {
  const now = new Date('2026-12-21T05:30:00Z');
  const midnight = '2026-12-22T00:00:00.000Z';
  assert.equal(parseUntilOption(null, now), midnight);
  assert.equal(parseUntilOption('', now), midnight);
  assert.equal(parseUntilOption('utc-day', now), midnight);
  assert.equal(parseUntilOption('UTC-DAY', now), midnight);
  assert.equal(parseUntilOption('30m', now), '2026-12-21T06:00:00.000Z');
  assert.equal(parseUntilOption('2h', now), '2026-12-21T07:30:00.000Z');
  assert.equal(parseUntilOption('1d', now), '2026-12-22T05:30:00.000Z');
  assert.equal(parseUntilOption('2026-12-25T00:00:00+07:00', now), '2026-12-24T17:00:00.000Z');
  assert.equal(parseUntilOption('2026-12-24T00:00:00.000Z', now), '2026-12-24T00:00:00.000Z');
  assert.throws(() => parseUntilOption('not-a-date', now), /invalid --until value "not-a-date"/);
  assert.throws(() => parseUntilOption('2w', now), /invalid --until value/);
  assert.throws(() => parseUntilOption('1h', new Date('invalid')), /invalid "now" date/);
});

test('recordPoolExhausted: provider and reason create a time-bounded poolEvents entry', () => {
  const now = new Date('2026-12-21T05:00:00Z');
  const original = { exhaustedPools: {}, calibration: {} };
  const provider = 'opencode/opencode/deepseek-v4.1-flash-free';
  const state = recordPoolExhausted(original, 'opencode', {
    now,
    provider,
    reason: 'Free usage limit reached'
  });
  assert.equal(state.exhaustedPools.opencode, '2026-12-21');
  assert.deepEqual(state.poolEvents.opencode, {
    exhaustedAt: '2026-12-21T05:00:00.000Z',
    until: '2026-12-22T00:00:00.000Z',
    provider,
    reason: 'Free usage limit reached'
  });
  assert.deepEqual(original, { exhaustedPools: {}, calibration: {} }, 'input state not mutated');

  const reasonOnly = recordPoolExhausted(original, 'opencode-go', { now, reason: '  quota  ' });
  assert.equal(reasonOnly.poolEvents['opencode-go'].provider, null);
  assert.equal(reasonOnly.poolEvents['opencode-go'].reason, 'quota');

  const noEvent = recordPoolExhausted(original, 'opencode', { now });
  assert.equal(noEvent.poolEvents, undefined, 'no poolEvents without provider or reason');
});

test('recordModelExhausted: stores the until window per model without mutating the input', () => {
  const now = new Date('2026-12-21T05:00:00Z');
  const provider = 'opencode/opencode/deepseek-v4.1-flash-free';
  const other = 'opencode/opencode/sample-free';
  const original = { exhaustedModels: { [other]: { until: '2026-12-21T06:00:00.000Z' } } };
  const state = recordModelExhausted(original, provider, { now, until: '2h', reason: 'manual' });
  assert.deepEqual(state.exhaustedModels[provider], {
    exhaustedAt: '2026-12-21T05:00:00.000Z',
    until: '2026-12-21T07:00:00.000Z',
    reason: 'manual'
  });
  assert.ok(state.exhaustedModels[other], 'other models kept');
  assert.deepEqual(original, { exhaustedModels: { [other]: { until: '2026-12-21T06:00:00.000Z' } } });

  const defaultUntil = recordModelExhausted({}, provider, { now });
  assert.equal(defaultUntil.exhaustedModels[provider].until, '2026-12-22T00:00:00.000Z');
  assert.equal(defaultUntil.exhaustedModels[provider].reason, '');

  const iso = recordModelExhausted({}, provider, { now, until: '2026-12-24T00:00:00Z' });
  assert.equal(iso.exhaustedModels[provider].until, '2026-12-24T00:00:00.000Z');
});

test('isModelExhausted: active pool day and model window block, expired ones do not', () => {
  const provider = 'opencode/opencode/deepseek-v4.1-flash-free';
  const other = GENERIC_GO_FREE;
  const day = new Date('2026-12-21T05:00:00Z');
  const nextDay = new Date('2026-12-22T00:00:00Z');

  const poolState = { exhaustedPools: { opencode: '2026-12-21' } };
  assert.equal(isModelExhausted(poolState, provider, day), true);
  assert.equal(isModelExhausted(poolState, provider, nextDay), false, 'pool expiry is the UTC day');
  assert.equal(isModelExhausted(poolState, other, day), false, 'other pool unaffected');

  const modelState = { exhaustedModels: { [provider]: { until: '2026-12-21T07:00:00.000Z' } } };
  assert.equal(isModelExhausted(modelState, provider, new Date('2026-12-21T06:59:00Z')), true);
  assert.equal(isModelExhausted(modelState, provider, new Date('2026-12-21T07:00:00Z')), false, 'until is exclusive');
  assert.equal(isModelExhausted(modelState, provider, nextDay), false);
  assert.equal(isModelExhausted(modelState, other, day), false);

  assert.equal(isModelExhausted({ exhaustedModels: { [provider]: { until: 'not-a-date' } } }, provider, day), false);
  assert.equal(isModelExhausted(null, provider, day), false);
  assert.equal(isModelExhausted({}, 'opencode/opencode-go/deepseek-v4.1-flash', day), false, 'paid ids are never blocked');
});

test('clearFreeExhaustion: clears one pool, one model, or everything without mutating', () => {
  const provider = 'opencode/opencode/deepseek-v4.1-flash-free';
  const original = {
    exhaustedPools: { opencode: '2026-12-21', 'opencode-go': '2026-12-21' },
    poolEvents: { opencode: { until: '2026-12-22T00:00:00.000Z' } },
    exhaustedModels: { [provider]: { until: '2026-12-21T07:00:00.000Z' } },
    calibration: { opencode: { stepLimits: [1], tokenLimits: [] } }
  };
  const poolCleared = clearFreeExhaustion(original, { pool: 'opencode' });
  assert.deepEqual(poolCleared.exhaustedPools, { 'opencode-go': '2026-12-21' });
  assert.deepEqual(poolCleared.poolEvents, {});
  assert.ok(poolCleared.exhaustedModels[provider], 'models kept when clearing a pool');
  assert.deepEqual(poolCleared.calibration, original.calibration, 'calibration kept');

  const modelCleared = clearFreeExhaustion(original, { provider });
  assert.deepEqual(modelCleared.exhaustedModels, {});
  assert.deepEqual(modelCleared.exhaustedPools, original.exhaustedPools, 'pools kept when clearing a model');

  const allCleared = clearFreeExhaustion(original, { all: true });
  assert.deepEqual(allCleared.exhaustedPools, {});
  assert.deepEqual(allCleared.poolEvents, {});
  assert.deepEqual(allCleared.exhaustedModels, {});
  assert.deepEqual(allCleared.calibration, original.calibration);

  const untouched = clearFreeExhaustion(original);
  assert.deepEqual(untouched.exhaustedPools, original.exhaustedPools);
  assert.deepEqual(untouched.exhaustedModels, original.exhaustedModels);

  assert.ok(original.exhaustedPools.opencode, 'input state not mutated');
});

test('activeFreeExhaustions: lists active pools and models with Bangkok expiry, omits expired', () => {
  const now = new Date('2026-12-21T05:00:00Z');
  const activeModel = 'opencode/opencode/deepseek-v4.1-flash-free';
  const expiredModel = 'opencode/opencode/sample-free';
  const state = {
    exhaustedPools: { opencode: '2026-12-21' },
    poolEvents: {
      opencode: {
        exhaustedAt: '2026-12-21T04:00:00.000Z',
        until: '2026-12-21T06:00:00.000Z',
        provider: 'opencode/opencode/deepseek-v4.1-flash-free',
        reason: 'Free usage limit reached'
      },
      'opencode-go': { until: '2026-12-21T04:00:00.000Z', reason: 'expired' }
    },
    exhaustedModels: {
      [activeModel]: { exhaustedAt: '2026-12-21T04:00:00.000Z', until: '2026-12-21T07:00:00.000Z', reason: 'manual' },
      [expiredModel]: { until: '2026-12-21T04:00:00.000Z' }
    }
  };
  const active = activeFreeExhaustions(state, now);
  assert.equal(active.now, '2026-12-21T05:00:00.000Z');
  assert.equal(active.bangkokNow, '2026-12-21 12:00+07:00');
  assert.deepEqual(active.pools, [{
    pool: 'opencode',
    until: '2026-12-21T06:00:00.000Z',
    untilBangkok: '2026-12-21 13:00+07:00',
    exhaustedAt: '2026-12-21T04:00:00.000Z',
    provider: 'opencode/opencode/deepseek-v4.1-flash-free',
    reason: 'Free usage limit reached'
  }]);
  assert.deepEqual(active.models, [{
    provider: activeModel,
    until: '2026-12-21T07:00:00.000Z',
    untilBangkok: '2026-12-21 14:00+07:00',
    exhaustedAt: '2026-12-21T04:00:00.000Z',
    reason: 'manual'
  }]);

  const empty = activeFreeExhaustions({}, now);
  assert.deepEqual(empty.pools, []);
  assert.deepEqual(empty.models, []);

  const poolOnlyEvent = activeFreeExhaustions({
    poolEvents: { 'opencode-go': { until: '2026-12-21T06:00:00.000Z' } }
  }, now);
  assert.equal(poolOnlyEvent.pools.length, 1);
  assert.equal(poolOnlyEvent.pools[0].pool, 'opencode-go');
  assert.equal(poolOnlyEvent.pools[0].untilBangkok, '2026-12-21 13:00+07:00');
});

test('shouldSoftGuardPool: guards at 80 percent of calibrated or overridden limits', () => {
  assert.equal(FREE_SOFT_GUARD_RATIO, 0.8);
  const freeState = { calibration: { opencode: { stepLimits: [10, 20], tokenLimits: [1000] } } };
  assert.deepEqual(
    shouldSoftGuardPool({ pool: 'opencode', usage: { steps: 12, tokens: 10 }, freeState }),
    { guarded: true, metric: 'steps', used: 12, limit: 15, threshold: 12 }
  );
  assert.deepEqual(
    shouldSoftGuardPool({ pool: 'opencode', usage: { steps: 11, tokens: 10 }, freeState }),
    { guarded: false }
  );
  assert.deepEqual(
    shouldSoftGuardPool({ pool: 'opencode', usage: { steps: 0, tokens: 800 }, freeState }),
    { guarded: true, metric: 'tokens', used: 800, limit: 1000, threshold: 800 }
  );
  assert.deepEqual(
    shouldSoftGuardPool({ pool: 'opencode', usage: { steps: 5, tokens: 5 }, freeState, stepLimitOverride: 5 }),
    { guarded: true, metric: 'steps', used: 5, limit: 5, threshold: 4 }
  );
  assert.deepEqual(
    shouldSoftGuardPool({ pool: 'opencode', usage: { steps: 1, tokens: 90 }, freeState, tokenLimitOverride: 100 }),
    { guarded: true, metric: 'tokens', used: 90, limit: 100, threshold: 80 }
  );
  assert.deepEqual(
    shouldSoftGuardPool({ pool: 'opencode-go', usage: { steps: 1000, tokens: 1000000 }, freeState: {} }),
    { guarded: false },
    'no calibration and no override never guards'
  );
  assert.deepEqual(shouldSoftGuardPool({}), { guarded: false });
  assert.deepEqual(shouldSoftGuardPool(), { guarded: false });
});

test('hydrogenCycleStart: most recent 15:00 Bangkok (08:00 UTC) boundary', () => {
  assert.equal(hydrogenCycleStart(new Date('2026-12-21T12:00:00Z')).toISOString(), '2026-12-21T08:00:00.000Z');
  assert.equal(hydrogenCycleStart(new Date('2026-12-21T08:00:00Z')).toISOString(), '2026-12-21T08:00:00.000Z');
  assert.equal(hydrogenCycleStart(new Date('2026-12-21T07:59:00Z')).toISOString(), '2026-12-20T08:00:00.000Z');
  assert.equal(hydrogenCycleStart(new Date('invalid')), null);
  assert.equal(hydrogenCycleStart('not-a-date'), null);
});

test('hydrogenUsageCycle: sums sent_tokens for hydrogen entries since 15:00 Bangkok only', () => {
  const now = new Date('2026-12-21T12:00:00Z');
  const at = (iso) => iso;
  const line = (obj) => JSON.stringify(obj);
  const text = [
    '',
    '   ',
    '{corrupt json',
    line({ at: at('2026-12-21T08:00:00Z'), model: 'gemini-enterprise-hydrogen', served_model: 'Gemini 4 Hydrogen', usage: { sent_tokens: 100 } }),
    line({ at: at('2026-12-21T11:59:00Z'), model: 'gemini-enterprise-hydrogen', usage: { sent_tokens: 250 } }),
    line({ at: at('2026-12-21T10:00:00Z'), served_model: 'Gemini 4 Hydrogen', usage: { sent_tokens: 50 } }),
    line({ at: at('2026-12-21T01:00:00Z'), model: 'gemini-enterprise-neon', served_model: 'Gemini 4 Neon', usage: { sent_tokens: 9999 } }),
    line({ at: at('2026-12-20T12:00:00Z'), model: 'gemini-enterprise-hydrogen', usage: { sent_tokens: 888 } }),
    line({ at: at('2026-12-21T07:59:59Z'), model: 'gemini-enterprise-hydrogen', usage: { sent_tokens: 777 } }),
    line({ at: at('2026-12-21T12:00:01Z'), model: 'gemini-enterprise-hydrogen', usage: { sent_tokens: 888 } }),
    line({ at: at('2026-12-21T08:30:00Z'), type: 'quota_exceeded', model: 'gemini-enterprise-hydrogen', usage: { sent_tokens: 555 } }),
    line({ at: at('2026-12-21T09:00:00Z'), model: 'gemini-enterprise-hydrogen' }),
    line({ at: 'not-a-date', model: 'gemini-enterprise-hydrogen', usage: { sent_tokens: 444 } }),
    line(null),
    line({ at: at('2026-12-21T09:30:00Z'), model: 'gemini-enterprise-hydrogen', usage: { sent_tokens: 'bad' } })
  ].join('\n');
  // entry exactly at the cycle start and two more with tokens count; the
  // no-usage and bad-sent_tokens hydrogen entries still count as requests.
  assert.deepEqual(hydrogenUsageCycle(text, now), { sentTokens: 400, requests: 5 });

  const beforeReset = new Date('2026-12-21T07:59:00Z');
  const prevCycleText = [
    line({ at: at('2026-12-20T08:00:00Z'), model: 'gemini-enterprise-hydrogen', usage: { sent_tokens: 10 } }),
    line({ at: at('2026-12-20T07:59:59Z'), model: 'gemini-enterprise-hydrogen', usage: { sent_tokens: 999 } }),
    line({ at: at('2026-12-21T07:00:00Z'), model: 'gemini-enterprise-hydrogen', usage: { sent_tokens: 20 } }),
    line({ at: at('2026-12-21T07:59:01Z'), model: 'gemini-enterprise-hydrogen', usage: { sent_tokens: 999 } })
  ].join('\n');
  assert.deepEqual(hydrogenUsageCycle(prevCycleText, beforeReset), { sentTokens: 30, requests: 2 });
  assert.deepEqual(hydrogenUsageCycle('', now), { sentTokens: 0, requests: 0 });
  assert.deepEqual(hydrogenUsageCycle(null, now), { sentTokens: 0, requests: 0 });
});

test('shouldSoftGuardHydrogen: guarded at or over the cap, custom limit honored', () => {
  assert.deepEqual(shouldSoftGuardHydrogen({ sentTokens: 499999 }), {
    guarded: false, used: 499999, limit: 500000
  });
  assert.deepEqual(shouldSoftGuardHydrogen({ sentTokens: 500000 }), {
    guarded: true, used: 500000, limit: 500000
  });
  assert.deepEqual(shouldSoftGuardHydrogen({ sentTokens: 500001 }), {
    guarded: true, used: 500001, limit: 500000
  });
  assert.deepEqual(shouldSoftGuardHydrogen({ sentTokens: 10, limit: 10 }), {
    guarded: true, used: 10, limit: 10
  });
  assert.deepEqual(shouldSoftGuardHydrogen({ sentTokens: 9, limit: 10 }), {
    guarded: false, used: 9, limit: 10
  });
  assert.deepEqual(shouldSoftGuardHydrogen({}), { guarded: false, used: 0, limit: 500000 });
  assert.deepEqual(shouldSoftGuardHydrogen(), { guarded: false, used: 0, limit: 500000 });
});

test('hydrogenSoftCapTokens: default 500000, positive override wins', () => {
  assert.equal(hydrogenSoftCapTokens(), 500000);
  assert.equal(hydrogenSoftCapTokens(undefined), 500000);
  assert.equal(hydrogenSoftCapTokens(123), 123);
  assert.equal(hydrogenSoftCapTokens(0), 500000);
  assert.equal(hydrogenSoftCapTokens(-5), 500000);
  assert.equal(hydrogenSoftCapTokens(NaN), 500000);
  assert.equal(hydrogenSoftCapTokens('123'), 500000);
});

test('isEnterpriseQuotaError matches quota_exceeded, daily quota, and usage limit text', () => {
  assert.equal(isEnterpriseQuotaError('HTTP 429 quota_exceeded'), true);
  assert.equal(isEnterpriseQuotaError('Daily quota exceeded for this model'), true);
  assert.equal(isEnterpriseQuotaError('error: usage limit reached'), true);
  assert.equal(isEnterpriseQuotaError('Free usage limit reached'), true);
  assert.equal(isEnterpriseQuotaError('rate limited, slow down'), false);
  assert.equal(isEnterpriseQuotaError(''), false);
  assert.equal(isEnterpriseQuotaError(null), false);
});

test('prompt builders contain the required pieces', () => {
  const pp = plannerPrompt('add a flag (en español, por favor)');
  assert.match(pp, /```plan/);
  assert.match(pp, /add a flag/);
  assert.match(pp, /Only run git commit or git push if explicitly instructed/);
  assert.match(pp, /Files to change/);
  assert.match(pp, /Done when/);
  assert.match(pp, /language of the task/);

  const cp = coderPrompt('task one', '## Goal\nG');
  assert.match(cp, /## Goal\nG/);
  assert.match(cp, /Done when/);
  assert.match(cp, /Only run git commit or git push if explicitly instructed/);

  assert.match(coderFixPrompt('fix it'), /fix it/);
  assert.match(coderFixPrompt('fix it'), /Only run git commit or git push if explicitly instructed/);

  const rp = reviewPrompt({ task: 't', plan: 'p', diffStat: '1 file', diff: 'diff!', testResult: 'exit 0' });
  assert.match(rp, /```verdict|verdict/);
  assert.match(rp, /APPROVED/);
  assert.match(rp, /CHANGES/);
  assert.match(rp, /diff!/);
  assert.match(rp, /exit 0/);
});

// --- integration: fake paseo + fake bridge ---------------------------------

// A tiny stand-in for the paseo CLI. Records every call (one JSON line per
// invocation) in $FAKE_PASEO_CALLS, keeps counters in $FAKE_PASEO_STATE, and
// answers run/logs/send/inspect with canned JSON. The coder "run" creates
// implemented.txt in the --cwd directory; a send to the coder creates
// fixed.txt in the process cwd (relay spawns paseo with cwd = project dir).
const FAKE_PASEO_SRC = `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const callsFile = process.env.FAKE_PASEO_CALLS;
const stateFile = process.env.FAKE_PASEO_STATE;
const args = process.argv.slice(2);
if (callsFile) fs.appendFileSync(callsFile, JSON.stringify(args) + '\\n');
let state = { plannerSends: 0, coderSends: 0 };
try { state = Object.assign(state, JSON.parse(fs.readFileSync(stateFile, 'utf8'))); } catch {}
const save = () => { if (stateFile) fs.writeFileSync(stateFile, JSON.stringify(state)); };
function flag(name) { const i = args.indexOf(name); return i === -1 ? null : args[i + 1]; }
function positional() { return args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--'))); }
const cmd = args[0];
const PLAN_TEXT = '[[section:scan_project_structure]]\\nHere is the plan:\\n\\n' +
  '\`\`\`plan\\n## Goal\\nAdd the implemented file.\\n## Files to change\\n- implemented.txt (new)\\n' +
  '## Steps\\n1. Create implemented.txt.\\n## Constraints\\n- Do not commit.\\n' +
  '## Done when\\n- \`test -f implemented.txt\`\\n\`\`\`';
if (cmd === 'run') {
  const mode = flag('--mode');
  const cwd = flag('--cwd') || process.cwd();
  if (mode !== 'plan') state.coderRuns = (state.coderRuns || 0) + 1;
  const failRuns = Math.max(process.env.FAKE_PASEO_FAIL_FIRST_CODER_RUN === '1' ? 1 : 0, parseInt(process.env.FAKE_PASEO_FAIL_CODER_RUNS || '0', 10) || 0);
  if (mode !== 'plan' && state.coderRuns <= failRuns) {
    save();
    fs.writeSync(2, 'fake primary coder failure\\n');
    process.exit(1);
  }
  const freeLimitRun = parseInt(process.env.FAKE_PASEO_FREE_LIMIT_CODER_RUN || '0', 10) || 0;
  if (mode !== 'plan' && freeLimitRun && state.coderRuns === freeLimitRun) {
    save();
    fs.writeSync(2, 'Free usage limit reached for this opencode pool\\n');
    process.exit(1);
  }
  const rateLimitRun = parseInt(process.env.FAKE_PASEO_RATE_LIMIT_CODER_RUN || '0', 10) || 0;
  if (mode !== 'plan' && rateLimitRun && state.coderRuns === rateLimitRun) {
    save();
    fs.writeSync(2, (process.env.FAKE_PASEO_RATE_LIMIT_MESSAGE || '429 rate limit exceeded') + '\\n');
    process.exit(1);
  }
  const pos = positional();
  const prompt = pos[pos.length - 1] || '';
  const id = mode === 'plan' ? 'planner-1' : 'coder-1';
  if (mode !== 'plan') save();
  // "<run>:<status>": that coder run ends in this state, with its work not done.
  const [statusRun, runStatus] = (process.env.FAKE_PASEO_CODER_STATUS || '').split(':');
  if (mode !== 'plan' && state.coderRuns === Number(statusRun)) {
    process.stdout.write(JSON.stringify({ agentId: id, status: runStatus }) + '\\n');
    process.exit(0);
  }
  const lastErrorRun = parseInt(process.env.FAKE_PASEO_LASTERROR_CODER_RUN || '0', 10) || 0;
  const reportLastError = mode !== 'plan' && lastErrorRun && state.coderRuns === lastErrorRun;
  if (reportLastError) save();
  if (mode !== 'plan' && !reportLastError) {
    fs.writeFileSync(path.join(cwd, 'implemented.txt'), 'implemented\\n' + prompt.slice(0, 200) + '\\n');
    if (process.env.FAKE_PASEO_DATA_FILE) fs.writeFileSync(path.join(cwd, 'dump.csv'), 'row of data\\n'.repeat(13000));
  }
  const payload = { id, status: 'completed' };
  if (reportLastError) payload.lastError = process.env.FAKE_PASEO_LASTERROR_MESSAGE || 'Free usage limit reached (reported after completion)';
  process.stdout.write(JSON.stringify(payload) + '\\n');
} else if (cmd === 'logs') {
  const id = positional()[1];
  let items;
  if (id === 'coder-1' && process.env.FAKE_PASEO_CODER_STATUS === state.coderRuns + ':permission') {
    items = [
      { type: 'user_message', text: 'implement it' },
      { type: 'assistant_message', text: 'Gemini Enterprise daily quota reached; not sending until 21:43' }
    ];
  } else if (id === 'coder-1' && process.env.FAKE_PASEO_CODER_STATUS === state.coderRuns + ':error') {
    items = [
      { type: 'user_message', text: 'implement it' },
      { type: 'assistant_message', text: 'System Error: Free usage limit reached for this opencode pool' }
    ];
  } else if (id === 'coder-1') {
    items = [
      { type: 'user_message', text: 'implement it' },
      { type: 'assistant_message', text: 'Coder summary: implemented.txt created.' }
    ];
  } else if (state.plannerSends === 1) {
    items = [
      { type: 'user_message', text: 'plan please' },
      { type: 'assistant_message', text: PLAN_TEXT },
      { type: 'user_message', text: 'review round 1' },
      { type: 'assistant_message', text: '\`\`\`verdict\\nCHANGES\\n\`\`\`\\n\\n\`\`\`plan\\n1. Fix the missing edge case in implemented.txt.\\n\`\`\`' }
    ];
  } else if (state.plannerSends >= 2) {
    items = [
      { type: 'user_message', text: 'plan please' },
      { type: 'assistant_message', text: PLAN_TEXT },
      { type: 'user_message', text: 'review round 2' },
      { type: 'assistant_message', text: '\`\`\`verdict\\nAPPROVED\\n\`\`\`' }
    ];
  } else {
    items = [
      { type: 'user_message', text: 'plan please' },
      { type: 'assistant_message', text: PLAN_TEXT }
    ];
  }
  process.stdout.write(JSON.stringify({ agentId: id, items }) + '\\n');
} else if (cmd === 'send') {
  const pos = positional();
  const id = pos[1];
  if (id === 'planner-1') state.plannerSends += 1;
  if (id === 'coder-1') {
    state.coderSends += 1;
    fs.writeFileSync(path.join(process.cwd(), 'fixed.txt'), 'fix applied\\n');
  }
  save();
  process.stdout.write(JSON.stringify({ id, status: 'completed' }) + '\\n');
} else if (cmd === 'inspect') {
  const id = positional()[1];
  process.stdout.write(JSON.stringify({ Status: process.env.FAKE_PASEO_INSPECT_STATUS || 'completed', Model: id === 'coder-1' ? 'code-model' : 'plan-model', Mode: 'build' }) + '\\n');
} else if (cmd === 'stop') {
  process.stdout.write(JSON.stringify({ ok: true }) + '\\n');
} else if (cmd === 'usage') {
  process.stdout.write(process.env.FAKE_PASEO_USAGE_JSON || '[]');
} else {
  process.stdout.write(JSON.stringify({ ok: true }) + '\\n');
}
`;

function makeTempRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Relay Test'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n');
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: dir });

  const fakeBin = path.join(dir, 'fake-paseo.js');
  fs.writeFileSync(fakeBin, FAKE_PASEO_SRC);
  fs.chmodSync(fakeBin, 0o755);

  const callsFile = path.join(dir, 'fake-calls.jsonl');
  const stateFile = path.join(dir, 'fake-state.json');
  return { dir, fakeBin, callsFile, stateFile };
}

function readCalls(callsFile) {
  if (!fs.existsSync(callsFile)) return [];
  return fs.readFileSync(callsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

// Fake `opencode` binary: `opencode models` prints the given model ids.
function makeFakeOpencode(dir, lines) {
  const bin = path.join(dir, 'fake-opencode.js');
  const output = lines.length ? `${lines.join('\n')}\n` : '';
  fs.writeFileSync(bin, [
    '#!/usr/bin/env node',
    "'use strict';",
    "const args = process.argv.slice(2);",
    "if (args[0] === 'models') {",
    `  process.stdout.write(${JSON.stringify(output)});`,
    '}'
  ].join('\n') + '\n');
  fs.chmodSync(bin, 0o755);
  return bin;
}

function startFakeBridge(t, quota = undefined, hydrogenCycle = undefined) {
  const server = http.createServer((req, res) => {
    if (req.url === '/api/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        connected: true,
        platform: 'Gemini Enterprise',
        tabs: [{ platform: 'Gemini Enterprise', model: 'Gemini Enterprise', url: 'https://vertexaisearch.cloud.google/x/home' }],
        quota
      }));
    } else if (req.url === '/v1/usage' && hydrogenCycle) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ hydrogen_cycle: hydrogenCycle }));
    } else {
      res.writeHead(404);
      res.end('{}');
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      t.after(() => new Promise((r) => server.close(r)));
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });
}

function runRelay({ args, cwd, fakeBin, callsFile, stateFile, env, stdin }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [RELAY_SCRIPT, ...args], {
      cwd,
      env: {
        ...process.env,
        PASEO_BIN: fakeBin,
        FAKE_PASEO_CALLS: callsFile,
        FAKE_PASEO_STATE: stateFile,
        RELAY_NOW_ISO: '2026-12-21T00:30:00Z',
        RELAY_USAGE_STATE_FILE: path.join(cwd, 'relay-usage-state.json'),
        RELAY_FREE_STATE_FILE: path.join(cwd, 'relay-free-state.json'),
        // Isolate the Hydrogen soft cap from the real usage log:
        // default is a nonexistent file (0 sent tokens, Hydrogen available).
        BRIDGE_USAGE_LOG: path.join(cwd, 'bridge-usage.jsonl'),
        RELAY_OPENCODE_STATS_JSON: '{}',
        ...(env || {})
      },
      stdio: [stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe']
    });
    if (stdin !== undefined) {
      child.stdin.end(stdin);
    }
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function findRun(calls, mode) {
  return calls.find((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === mode);
}

function runFreeState({ args, cwd, env }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [FREE_STATE_SCRIPT, ...args], {
      cwd,
      env: {
        ...process.env,
        RELAY_FREE_STATE_FILE: path.join(cwd, 'free-state.json'),
        // Isolate the Hydrogen soft cap from the real usage log.
        BRIDGE_USAGE_LOG: path.join(cwd, 'bridge-usage.jsonl'),
        ...(env || {})
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('integration: --yes full run plans in plan mode, codes in build mode, saves plan, lists changed file', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const bridge = await startFakeBridge(t);

  const r = await runRelay({
    args: ['add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes'],
    cwd: dir, fakeBin, callsFile, stateFile
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);

  const calls = readCalls(callsFile);
  const plannerRun = findRun(calls, 'plan');
  const coderRun = findRun(calls, 'build');
  assert.ok(plannerRun, 'planner run recorded');
  assert.ok(coderRun, 'coder run recorded');
  assert.equal(plannerRun[plannerRun.indexOf('--provider') + 1], 'opencode/gemini-bridge/gemini-enterprise');
  assert.equal(coderRun[coderRun.indexOf('--provider') + 1], DEEPSEEK_FREE);

  const coderPromptArg = coderRun[coderRun.length - 1];
  assert.match(coderPromptArg, /## Goal\nAdd the implemented file\./);
  assert.ok(!coderPromptArg.includes('[[section'), 'markers stripped from the plan sent to the coder');

  const plans = fs.readdirSync(path.join(dir, '.bridge', 'plans'));
  assert.equal(plans.length, 1);
  const planContent = fs.readFileSync(path.join(dir, '.bridge', 'plans', plans[0]), 'utf8');
  assert.match(planContent, /add the implemented file/);
  assert.match(planContent, /planner-1/);
  assert.match(planContent, /## Goal/);
  assert.match(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), /^\.bridge\/$/m);

  assert.match(r.stdout, /planner-1/);
  assert.match(r.stdout, /coder-1/);
  assert.match(r.stdout, /implemented\.txt/);
  assert.match(r.stdout, /paseo logs coder-1/);
  assert.match(r.stdout, /paseo attach coder-1/);
});

test('integration: primary DeepSeek Free failure retries once with Hydrogen fallback and completes', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const bridge = await startFakeBridge(t);
  const r = await runRelay({
    args: ['add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes'],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: { FAKE_PASEO_FAIL_FIRST_CODER_RUN: '1' }
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  assert.match(r.stdout + r.stderr, /fallback/);

  const calls = readCalls(callsFile);
  const coderRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
  assert.equal(coderRuns.length, 2, 'primary run plus one fallback retry');
  assert.equal(coderRuns[0][coderRuns[0].indexOf('--provider') + 1], DEEPSEEK_FREE);
  assert.equal(coderRuns[1][coderRuns[1].indexOf('--provider') + 1], HYDROGEN);
  assert.equal(coderRuns[1][coderRuns[1].length - 1], coderRuns[0][coderRuns[0].length - 1], 'same prompt reused for fallback');
  assert.ok(fs.existsSync(path.join(dir, 'implemented.txt')), 'fallback coder created implemented.txt');
  assert.match(r.stdout, /coder-1/);
});

test('integration: DeepSeek Free and Hydrogen fail and paid DeepSeek completes in off-peak chain order', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const bridge = await startFakeBridge(t);
  const r = await runRelay({
    args: ['add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes'],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: { FAKE_PASEO_FAIL_CODER_RUNS: '2' }
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);

  const calls = readCalls(callsFile);
  const coderRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
  assert.equal(coderRuns.length, 3, 'DeepSeek Free plus Hydrogen plus paid DeepSeek');
  assert.deepEqual(
    coderRuns.map((a) => a[a.indexOf('--provider') + 1]),
    [DEEPSEEK_FREE, HYDROGEN, DEEPSEEK_GO]
  );
  assert.equal(coderRuns[1][coderRuns[1].length - 1], coderRuns[0][coderRuns[0].length - 1], 'same prompt reused for Hydrogen');
  assert.equal(coderRuns[2][coderRuns[2].length - 1], coderRuns[0][coderRuns[0].length - 1], 'same prompt reused for paid DeepSeek');
  assert.ok(fs.existsSync(path.join(dir, 'implemented.txt')), 'paid DeepSeek coder created implemented.txt');
  assert.ok(!calls.some((a) => a.includes(EMBER_GO)), 'paid Ember not reached after paid DeepSeek succeeded');
  assert.match(r.stdout, /coder-1/);
});

test('integration: all configured coder attempts fail, exit nonzero, output names every attempted model', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const bridge = await startFakeBridge(t);
  const r = await runRelay({
    args: ['add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes', '--coder-free-fallbacks', 'off'],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: { FAKE_PASEO_FAIL_CODER_RUNS: '4' }
  });
  assert.notEqual(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  assert.match(r.stdout + r.stderr, /deepseek-v4\.1-flash-free/);
  assert.match(r.stdout + r.stderr, /gemini-enterprise-hydrogen/);
  assert.match(r.stdout + r.stderr, /opencode-go\/deepseek-v4\.1-flash/);
  assert.match(r.stdout + r.stderr, /opencode-go\/muse-ember-1\.1/);
  assert.match(r.stdout + r.stderr, /coding failed/);

  const calls = readCalls(callsFile);
  const coderRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
  assert.equal(coderRuns.length, 4, 'all four configured chain entries attempted');
  assert.deepEqual(
    coderRuns.map((a) => a[a.indexOf('--provider') + 1]),
    [DEEPSEEK_FREE, HYDROGEN, DEEPSEEK_GO, EMBER_GO]
  );
  assert.equal(fs.existsSync(path.join(dir, 'implemented.txt')), false, 'no coder run succeeded');
});

test('integration: on-peak DeepSeek Free and Hydrogen fail then paid Ember completes', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const bridge = await startFakeBridge(t);
  const r = await runRelay({
    args: ['add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes'],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: {
      RELAY_NOW_ISO: '2026-12-21T02:00:00Z',
      FAKE_PASEO_FAIL_CODER_RUNS: '2'
    }
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);

  const calls = readCalls(callsFile);
  const coderRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
  assert.equal(coderRuns.length, 3, 'DeepSeek Free plus Hydrogen plus paid Ember');
  assert.deepEqual(
    coderRuns.map((a) => a[a.indexOf('--provider') + 1]),
    [DEEPSEEK_FREE, HYDROGEN, EMBER_GO]
  );
  assert.equal(coderRuns[1][coderRuns[1].length - 1], coderRuns[0][coderRuns[0].length - 1], 'same prompt reused for Hydrogen');
  assert.equal(coderRuns[2][coderRuns[2].length - 1], coderRuns[0][coderRuns[0].length - 1], 'same prompt reused for paid Ember');
  assert.ok(fs.existsSync(path.join(dir, 'implemented.txt')), 'paid Ember coder created implemented.txt');
  assert.ok(!calls.some((a) => a.includes(DEEPSEEK_GO)), 'paid DeepSeek not reached after paid Ember succeeded');
});

test('integration: low monthly quota runs the red chain before Paid Go in all entries', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const bridge = await startFakeBridge(t);
  const r = await runRelay({
    args: ['add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes'],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: {
      FAKE_PASEO_USAGE_JSON: JSON.stringify(monthlyQuotaFixture(28)),
      RELAY_USAGE_STATE_FILE: path.join(dir, 'relay-usage-state.json'),
      FAKE_PASEO_FAIL_CODER_RUNS: '3'
    }
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  assert.match(r.stdout, /OpenCode Go monthly quota: 28\.0% remaining/);
  assert.match(r.stdout, /2% monthly reserve floor kept \(usable 26\.0%\)/);
  assert.match(r.stdout, /-> red chain/);

  const calls = readCalls(callsFile);
  const coderRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
  assert.equal(coderRuns.length, 4, 'DeepSeek Free plus Hydrogen plus Ember Go plus DeepSeek Go');
  assert.deepEqual(
    coderRuns.map((a) => a[a.indexOf('--provider') + 1]),
    [DEEPSEEK_FREE, HYDROGEN, EMBER_GO, DEEPSEEK_GO]
  );
  assert.ok(fs.existsSync(path.join(dir, 'implemented.txt')), 'DeepSeek Go last created implemented.txt');
});

test('integration: monthly quota at or below the 2 percent reserve floor is always red', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const bridge = await startFakeBridge(t);
  const r = await runRelay({
    args: ['add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes'],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: {
      FAKE_PASEO_USAGE_JSON: JSON.stringify(monthlyQuotaFixture(2, '2027-02-10T00:30:00Z')),
      RELAY_USAGE_STATE_FILE: path.join(dir, 'relay-usage-state.json')
    }
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  assert.match(r.stdout, /OpenCode Go monthly quota: 2\.0% remaining/);
  assert.match(r.stdout, /2% monthly reserve floor kept \(usable 0\.0%\)/);
  assert.match(r.stdout, /-> red chain/);

  const calls = readCalls(callsFile);
  const coderRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
  assert.equal(coderRuns.length, 1);
  assert.equal(coderRuns[0][coderRuns[0].indexOf('--provider') + 1], DEEPSEEK_FREE);
});

test('integration: green monthly quota runs Daily Free First off-peak: DeepSeek Free -> Hydrogen -> DeepSeek Go -> Ember Go', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const bridge = await startFakeBridge(t);
  const r = await runRelay({
    args: ['add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes', '--coder-free-fallbacks', 'off'],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: {
      FAKE_PASEO_USAGE_JSON: JSON.stringify(monthlyQuotaFixture(72)),
      RELAY_USAGE_STATE_FILE: path.join(dir, 'relay-usage-state.json'),
      FAKE_PASEO_FAIL_CODER_RUNS: '3'
    }
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  assert.match(r.stdout, /OpenCode Go monthly quota: 72\.0% remaining/);
  assert.match(r.stdout, /-> green chain$/m);

  const calls = readCalls(callsFile);
  const coderRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
  assert.deepEqual(
    coderRuns.map((a) => a[a.indexOf('--provider') + 1]),
    [DEEPSEEK_FREE, HYDROGEN, DEEPSEEK_GO, EMBER_GO]
  );
});

test('integration: green monthly quota runs Daily Free First on peak: DeepSeek Free -> Hydrogen -> Ember Go -> DeepSeek Go', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const bridge = await startFakeBridge(t);
  const r = await runRelay({
    args: ['add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes', '--coder-free-fallbacks', 'off'],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: {
      RELAY_NOW_ISO: PEAK_NOW.toISOString(),
      FAKE_PASEO_USAGE_JSON: JSON.stringify(monthlyQuotaFixture(72, '2027-01-10T02:00:00Z')),
      RELAY_USAGE_STATE_FILE: path.join(dir, 'relay-usage-state.json'),
      FAKE_PASEO_FAIL_CODER_RUNS: '3'
    }
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  assert.match(r.stdout, /-> green chain$/m);

  const calls = readCalls(callsFile);
  const coderRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
  assert.deepEqual(
    coderRuns.map((a) => a[a.indexOf('--provider') + 1]),
    [DEEPSEEK_FREE, HYDROGEN, EMBER_GO, DEEPSEEK_GO]
  );
});

test('integration: green monthly quota above 3.5%/day skips Hydrogen off-peak and on-peak', async (t) => {
  for (const [label, nowIso, resetsAt, expectedPaid] of [
    ['off-peak', OFF_PEAK_NOW.toISOString(), QUOTA_RESET_20D_AFTER_DEFAULT_NOW, DEEPSEEK_GO],
    ['peak', PEAK_NOW.toISOString(), '2027-01-10T02:00:00Z', EMBER_GO]
  ]) {
    const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
    const bridge = await startFakeBridge(t);
    const r = await runRelay({
      args: ['add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes', '--coder-free-fallbacks', 'off'],
      cwd: dir, fakeBin, callsFile, stateFile,
      env: {
        RELAY_NOW_ISO: nowIso,
        FAKE_PASEO_USAGE_JSON: JSON.stringify(monthlyQuotaFixture(80, resetsAt)),
        RELAY_USAGE_STATE_FILE: path.join(dir, 'relay-usage-state.json'),
        FAKE_PASEO_FAIL_CODER_RUNS: '1'
      }
    });
    assert.equal(r.code, 0, `${label} stdout:
${r.stdout}
stderr:
${r.stderr}`);
    assert.match(r.stdout, /-> green chain \(Hydrogen skipped\)/, label);

    const calls = readCalls(callsFile);
    const coderRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
    assert.deepEqual(
      coderRuns.map((a) => a[a.indexOf('--provider') + 1]),
      [DEEPSEEK_FREE, expectedPaid],
      label
    );
    assert.ok(!calls.some((a) => a.includes(HYDROGEN)), `${label}: Hydrogen never called`);
  }
});

test('integration: green monthly quota below 3.0%/day keeps Daily Free First with DeepSeek Free first', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const bridge = await startFakeBridge(t);
  const usageStatePath = path.join(dir, 'relay-usage-state.json');
  const now = new Date('2026-12-21T00:30:00Z');
  seedUsageSnapshots(usageStatePath, [
    { at: new Date(now.getTime() - 4 * 86400000).toISOString(), remainingPct: 64 }
  ]);
  const r = await runRelay({
    args: ['add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes'],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: {
      FAKE_PASEO_USAGE_JSON: JSON.stringify(monthlyQuotaFixture(60)),
      RELAY_USAGE_STATE_FILE: usageStatePath,
      FAKE_PASEO_FAIL_CODER_RUNS: '0'
    }
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  assert.match(r.stdout, /OpenCode Go monthly quota: 60\.0% remaining/);
  assert.match(r.stdout, /2\.90%\/day/);
  assert.match(r.stdout, /-> green chain$/m);

  const calls = readCalls(callsFile);
  const coderRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
  assert.equal(coderRuns.length, 1);
  assert.equal(coderRuns[0][coderRuns[0].indexOf('--provider') + 1], DEEPSEEK_FREE);
});

test('integration: burn-driven yellow runs DeepSeek Free and Hydrogen then the off-peak paid overflow', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const bridge = await startFakeBridge(t);
  const statePath = path.join(dir, 'relay-usage-state.json');
  const now = new Date('2026-12-21T00:30:00Z');
  seedUsageSnapshots(statePath, [
    { at: new Date(now.getTime() - 4 * 86400000).toISOString(), remainingPct: 70 }
  ]);
  const r = await runRelay({
    args: ['add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes', '--coder-free-fallbacks', 'off'],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: {
      FAKE_PASEO_USAGE_JSON: JSON.stringify(monthlyQuotaFixture(60)),
      RELAY_USAGE_STATE_FILE: statePath,
      FAKE_PASEO_FAIL_CODER_RUNS: '2'
    }
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  assert.match(r.stdout, /burn rate 2\.50%\/day/);
  assert.match(r.stdout, /-> yellow chain/);

  const calls = readCalls(callsFile);
  const coderRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
  assert.equal(coderRuns.length, 3, 'DeepSeek Free plus Hydrogen plus the single off-peak paid model');
  assert.deepEqual(
    coderRuns.map((a) => a[a.indexOf('--provider') + 1]),
    [DEEPSEEK_FREE, HYDROGEN, DEEPSEEK_GO]
  );
  assert.ok(!calls.some((a) => a.includes(EMBER_GO)), 'no paid Ember in the off-peak yellow overflow');
});

test('integration: weekly quota cap forces red and Daily Free First even off-peak', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const bridge = await startFakeBridge(t);
  const statePath = path.join(dir, 'relay-usage-state.json');
  const weekly = { remainingPct: 20, resetsAt: '2026-12-24T00:30:00Z' };
  const r = await runRelay({
    args: ['add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes'],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: {
      FAKE_PASEO_USAGE_JSON: JSON.stringify(monthlyQuotaFixture(90, QUOTA_RESET_20D_AFTER_DEFAULT_NOW, weekly)),
      RELAY_USAGE_STATE_FILE: statePath
    }
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  assert.match(r.stdout, /weekly 20\.0% remaining/);
  assert.match(r.stdout, /-> red chain/);

  const calls = readCalls(callsFile);
  const coderRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
  assert.equal(coderRuns.length, 1);
  assert.equal(coderRuns[0][coderRuns[0].indexOf('--provider') + 1], DEEPSEEK_FREE);
});

test('integration: green zone with enough quota runs Daily Free First off-peak DeepSeek Free and records a snapshot', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const bridge = await startFakeBridge(t);
  const statePath = path.join(dir, 'relay-usage-state.json');
  const now = new Date('2026-12-21T00:30:00Z');
  seedUsageSnapshots(statePath, [
    { at: new Date(now.getTime() - 4 * 86400000).toISOString(), remainingPct: 78 }
  ]);
  const r = await runRelay({
    args: ['add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes'],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: {
      FAKE_PASEO_USAGE_JSON: JSON.stringify(monthlyQuotaFixture(72)),
      RELAY_USAGE_STATE_FILE: statePath
    }
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  assert.match(r.stdout, /burn rate 1\.50%\/day/);
  assert.match(r.stdout, /-> green chain$/m);

  const calls = readCalls(callsFile);
  const coderRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
  assert.equal(coderRuns.length, 1);
  assert.equal(coderRuns[0][coderRuns[0].indexOf('--provider') + 1], DEEPSEEK_FREE);

  const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.ok(Array.isArray(saved));
  assert.equal(saved[saved.length - 1].remainingPct, 72);
  assert.equal(saved[saved.length - 1].at, now.toISOString());
});

test('integration: default runs without usage data never read or write a state file', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const bridge = await startFakeBridge(t);
  const fakeHome = path.join(dir, 'fake-home');
  fs.mkdirSync(fakeHome, { recursive: true });
  const r = await runRelay({
    args: ['add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes'],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: {
      HOME: fakeHome,
      RELAY_USAGE_STATE_FILE: '',
      RELAY_OPENCODE_GO_USAGE_JSON: '',
      FAKE_PASEO_USAGE_JSON: ''
    }
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  assert.match(r.stdout, /OpenCode Go monthly quota unavailable; using time-based chain/);
  assert.equal(fs.existsSync(path.join(fakeHome, '.cache')), false, 'home state directory not created');
  assert.equal(fs.existsSync(path.join(dir, 'relay-usage-state.json')), false);
});

test('integration: low monthly quota keeps an explicit --coder first', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const bridge = await startFakeBridge(t);
  const r = await runRelay({
    args: [
      'add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes',
      '--coder', 'opencode/opencode-go/muse-ember-1.1'
    ],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: {
      FAKE_PASEO_USAGE_JSON: JSON.stringify(monthlyQuotaFixture(28)),
      RELAY_USAGE_STATE_FILE: path.join(dir, 'relay-usage-state.json'),
      FAKE_PASEO_FAIL_CODER_RUNS: '0'
    }
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);

  const calls = readCalls(callsFile);
  const coderRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
  assert.equal(coderRuns.length, 1);
  assert.equal(
    coderRuns[0][coderRuns[0].indexOf('--provider') + 1],
    'opencode/opencode-go/muse-ember-1.1'
  );
  assert.equal(fs.existsSync(path.join(dir, 'relay-usage-state.json')), false, 'explicit --coder skips the quota state file');
});

test('integration: explicit --coder failure falls back to Hydrogen next after its explicit argument', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const bridge = await startFakeBridge(t);

  const r = await runRelay({
    args: ['add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes', '--coder', GENERIC_GO_FREE],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: { FAKE_PASEO_FAIL_FIRST_CODER_RUN: '1' }
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  assert.match(r.stdout + r.stderr, /fallback/);

  const calls = readCalls(callsFile);
  const coderRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
  assert.equal(coderRuns.length, 2, 'explicit coder plus one fallback retry');
  assert.deepEqual(
    coderRuns.map((a) => a[a.indexOf('--provider') + 1]),
    [GENERIC_GO_FREE, HYDROGEN]
  );
  assert.ok(fs.existsSync(path.join(dir, 'implemented.txt')), 'Hydrogen fallback created implemented.txt');
});

test('integration: after the configured chain fails, auto-discovered free models are tried in order', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const bridge = await startFakeBridge(t);
  const opencodeBin = makeFakeOpencode(dir, ['opencode/new-tail-free', 'opencode-go/iceman-contributor-free']);

  const r = await runRelay({
    args: ['add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes'],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: { FAKE_PASEO_FAIL_CODER_RUNS: '4', OPENCODE_BIN: opencodeBin }
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  assert.match(r.stdout, /configured coders failed; trying 1 free opencode model/);

  const calls = readCalls(callsFile);
  const coderRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
  assert.deepEqual(
    coderRuns.map((a) => a[a.indexOf('--provider') + 1]),
    [DEEPSEEK_FREE, HYDROGEN, DEEPSEEK_GO, EMBER_GO, 'opencode/opencode/new-tail-free']
  );
  const providers = coderRuns.map((a) => a[a.indexOf('--provider') + 1]);
  assert.ok(
    providers.indexOf('opencode/opencode/new-tail-free') > providers.indexOf(EMBER_GO),
    'free model run comes after the configured chain'
  );
  assert.ok(!providers.includes('opencode/opencode-go/iceman-contributor-free'), 'excluded free model never called');
  assert.equal(coderRuns[4][coderRuns[4].length - 1], coderRuns[0][coderRuns[0].length - 1], 'same prompt reused for the free model');
  assert.ok(fs.existsSync(path.join(dir, 'implemented.txt')), 'free coder created implemented.txt');
});

test('integration: free usage limit skips the rest of that pool but still tries the other pool', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const bridge = await startFakeBridge(t);

  const r = await runRelay({
    args: [
      'add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes',
      '--coder-free-fallbacks',
      'opencode/opencode/model-a-free,opencode/opencode/model-b-free,opencode/opencode-go/model-c-free'
    ],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: { FAKE_PASEO_FAIL_CODER_RUNS: '4', FAKE_PASEO_FREE_LIMIT_CODER_RUN: '5' }
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);

  const calls = readCalls(callsFile);
  const coderRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
  assert.deepEqual(
    coderRuns.map((a) => a[a.indexOf('--provider') + 1]),
    [DEEPSEEK_FREE, HYDROGEN, DEEPSEEK_GO, EMBER_GO, 'opencode/opencode/model-a-free', 'opencode/opencode-go/model-c-free']
  );
  assert.ok(!calls.some((a) => a.includes('opencode/opencode/model-b-free')), 'same-pool free model skipped, never passed to paseo');
  assert.match(r.stdout + r.stderr, /relay: skipping opencode\/opencode\/model-b-free: opencode free usage limit reached/);
});

test('integration: --coder-free-fallbacks off runs no free model after the configured chain fails', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const bridge = await startFakeBridge(t);

  const r = await runRelay({
    args: ['add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes', '--coder-free-fallbacks', 'off'],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: { FAKE_PASEO_FAIL_CODER_RUNS: '4' }
  });
  assert.notEqual(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  assert.match(r.stdout + r.stderr, /coding failed/);

  const calls = readCalls(callsFile);
  const coderRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
  assert.deepEqual(
    coderRuns.map((a) => a[a.indexOf('--provider') + 1]),
    [DEEPSEEK_FREE, HYDROGEN, DEEPSEEK_GO, EMBER_GO]
  );
  assert.equal(coderRuns.length, 4, 'no free tail model attempted after the configured chain');
});

test('integration: a completed run with lastError counts as failure and moves to the next model', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const bridge = await startFakeBridge(t);

  const r = await runRelay({
    args: ['add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes'],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: {
      FAKE_PASEO_LASTERROR_CODER_RUN: '1',
      FAKE_PASEO_LASTERROR_MESSAGE: 'Free usage limit reached (reported after completion)'
    }
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  assert.match(r.stdout + r.stderr, /coding with opencode\/opencode\/deepseek-v4\.1-flash-free failed/);
  assert.match(r.stdout + r.stderr, /Free usage limit reached \(reported after completion\)/);

  const calls = readCalls(callsFile);
  const coderRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
  assert.equal(coderRuns.length, 2, 'completed-with-lastError run plus the next non-exhausted model');
  assert.deepEqual(
    coderRuns.map((a) => a[a.indexOf('--provider') + 1]),
    [DEEPSEEK_FREE, HYDROGEN],
    'opencode free pool exhausted, so Hydrogen is next before Paid Go'
  );
});

test('integration: --plan-only never calls the coder', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const bridge = await startFakeBridge(t);

  const r = await runRelay({
    args: ['just plan this', '--cwd', dir, '--bridge', bridge, '--plan-only'],
    cwd: dir, fakeBin, callsFile, stateFile
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);

  const calls = readCalls(callsFile);
  assert.ok(findRun(calls, 'plan'), 'planner called');
  assert.equal(findRun(calls, 'build'), undefined, 'coder never called');
  assert.equal(fs.readdirSync(path.join(dir, '.bridge', 'plans')).length, 1);
  assert.match(r.stdout, /plan only/);
});

test('integration: --review CHANGES then APPROVED sends exactly one follow-up to the coder', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const bridge = await startFakeBridge(t);
  fs.appendFileSync(path.join(dir, 'README.md'), 'my own unfinished edit\n');

  const r = await runRelay({
    args: ['review me', '--cwd', dir, '--bridge', bridge, '--yes', '--review', '--rounds', '2', '--test', 'test -f implemented.txt'],
    cwd: dir, fakeBin, callsFile, stateFile
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);

  const calls = readCalls(callsFile);
  const sends = calls.filter((a) => a[0] === 'send');
  const coderSends = sends.filter((a) => a.includes('coder-1'));
  const plannerSends = sends.filter((a) => a.includes('planner-1'));
  assert.equal(coderSends.length, 1, 'one fix follow-up to the coder');
  assert.equal(plannerSends.length, 2, 'two review rounds');
  assert.match(plannerSends[0].join(' '), /\+implemented\n/, 'the reviewer sees the new file');
  assert.doesNotMatch(plannerSends[0].join(' '), /my own unfinished edit/, 'but not what was there before');
  assert.match(coderSends[0].join(' '), /Fix the missing edge case/);
  assert.match(r.stdout, /verdict \(round 1\): CHANGES/);
  assert.match(r.stdout, /verdict \(round 2\): APPROVED/);
  assert.match(r.stdout, /verdict:\s+APPROVED/);
  assert.ok(fs.existsSync(path.join(dir, 'fixed.txt')), 'coder fix created fixed.txt');
});

test('integration: bridge down fails clearly before any paseo run', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  // Port 1 (privileged): nothing listens on it and unprivileged parallel
  // test processes cannot steal it between setup and the relay run.
  const r = await runRelay({
    args: ['do not run', '--cwd', dir, '--bridge', 'http://127.0.0.1:1', '--yes'],
    cwd: dir, fakeBin, callsFile, stateFile
  });
  assert.notEqual(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  assert.match(r.stderr + r.stdout, /bridge is down|not reachable/i);
  const calls = readCalls(callsFile);
  assert.equal(findRun(calls, 'plan'), undefined, 'planner never called');
});

test('integration: persisted exhausted opencode pool skips free models same UTC day, retries next UTC day', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const bridge = await startFakeBridge(t);
  const freeStatePath = path.join(dir, 'relay-free-state.json');
  fs.writeFileSync(freeStatePath, JSON.stringify({
    exhaustedPools: { opencode: '2026-12-21' },
    calibration: {}
  }));

  const sameDay = await runRelay({
    args: ['add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes'],
    cwd: dir, fakeBin, callsFile, stateFile
  });
  assert.equal(sameDay.code, 0, `stdout:\n${sameDay.stdout}\nstderr:\n${sameDay.stderr}`);
  assert.match(sameDay.stdout + sameDay.stderr, /opencode free pool exhausted until 00:00 UTC/);
  let calls = readCalls(callsFile);
  let coderRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
  assert.equal(coderRuns.length, 1, 'only Hydrogen runs on the exhausted opencode day');
  assert.equal(coderRuns[0][coderRuns[0].indexOf('--provider') + 1], HYDROGEN, 'starts with Hydrogen after the opencode free pool is skipped');
  assert.ok(!calls.some((a) => a.includes(DEEPSEEK_FREE)), 'DeepSeek Free never called on the exhausted day');

  fs.rmSync(callsFile, { force: true });
  fs.rmSync(stateFile, { force: true });
  fs.rmSync(path.join(dir, 'implemented.txt'), { force: true });
  const nextDay = await runRelay({
    args: ['add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes'],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: { RELAY_NOW_ISO: '2026-12-22T00:30:00Z' }
  });
  assert.equal(nextDay.code, 0, `stdout:\n${nextDay.stdout}\nstderr:\n${nextDay.stderr}`);
  calls = readCalls(callsFile);
  coderRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
  assert.equal(coderRuns.length, 1);
  assert.equal(coderRuns[0][coderRuns[0].indexOf('--provider') + 1], DEEPSEEK_FREE, 'opencode free retried on the next UTC day');
});

test('integration: soft guard from opencode stats plus calibrated state skips free pool before any 429', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const bridge = await startFakeBridge(t);
  const freeStatePath = path.join(dir, 'relay-free-state.json');
  fs.writeFileSync(freeStatePath, JSON.stringify({
    exhaustedPools: {},
    calibration: { opencode: { stepLimits: [100], tokenLimits: [] } }
  }));
  const stats = JSON.stringify({
    models: [{
      model: { id: 'deepseek-v4.1-flash-free', providerID: 'opencode' },
      steps: 85,
      tokens: { input: 10, output: 5, reasoning: 0 }
    }]
  });
  const r = await runRelay({
    args: ['add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes'],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: { RELAY_OPENCODE_STATS_JSON: stats }
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  assert.match(r.stdout + r.stderr, /opencode free pool soft guard: steps 85 >= 80/);

  const calls = readCalls(callsFile);
  const coderRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
  assert.equal(coderRuns.length, 1, 'only Hydrogen runs when the opencode pool is soft-guarded');
  assert.equal(coderRuns[0][coderRuns[0].indexOf('--provider') + 1], HYDROGEN, 'starts with Hydrogen after the opencode free pool is skipped');
  assert.ok(!calls.some((a) => a.includes(DEEPSEEK_FREE)), 'DeepSeek Free skipped by the soft guard');
});

test('integration: soft guard via RELAY_FREE_STEP_LIMIT override skips free pool before any 429', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const bridge = await startFakeBridge(t);
  const stats = JSON.stringify({
    models: [{
      model: { id: 'sample-free', providerID: 'opencode' },
      steps: 85,
      tokens: { input: 10, output: 5, reasoning: 0 }
    }]
  });
  const r = await runRelay({
    args: ['add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes'],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: { RELAY_OPENCODE_STATS_JSON: stats, RELAY_FREE_STEP_LIMIT: '100' }
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  assert.match(r.stdout + r.stderr, /opencode free pool soft guard: steps 85 >= 80/);

  const calls = readCalls(callsFile);
  const coderRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
  assert.equal(coderRuns.length, 1);
  assert.equal(coderRuns[0][coderRuns[0].indexOf('--provider') + 1], HYDROGEN, 'starts with Hydrogen after the opencode free pool is skipped');
  assert.ok(!calls.some((a) => a.includes(DEEPSEEK_FREE)), 'DeepSeek Free skipped by the step limit override');
});

test('integration: Free usage limit reached writes exhaustedPools and calibration to the free state file', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const bridge = await startFakeBridge(t);
  const freeStatePath = path.join(dir, 'relay-free-state.json');
  const stats = JSON.stringify({
    models: [{
      model: { id: 'deepseek-v4.1-flash-free', providerID: 'opencode' },
      steps: 42,
      tokens: { input: 1000, output: 200, reasoning: 34 }
    }]
  });
  const r = await runRelay({
    args: ['add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes'],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: {
      RELAY_OPENCODE_STATS_JSON: stats,
      FAKE_PASEO_FREE_LIMIT_CODER_RUN: '1'
    }
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);

  const calls = readCalls(callsFile);
  const coderRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
  assert.deepEqual(
    coderRuns.map((a) => a[a.indexOf('--provider') + 1]),
    [DEEPSEEK_FREE, HYDROGEN],
    'clean free models skipped after the opencode pool hits its limit, Hydrogen next'
  );
  assert.ok(fs.existsSync(freeStatePath), 'free state file written on the limit error');
  const saved = JSON.parse(fs.readFileSync(freeStatePath, 'utf8'));
  assert.equal(saved.exhaustedPools.opencode, '2026-12-21');
  assert.deepEqual(saved.calibration.opencode, { stepLimits: [42], tokenLimits: [1234] });
});

test('integration: free-state CLI status shows OK when empty and EXHAUSTED with Bangkok time when populated', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'free-state-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'free-state.json');

  const empty = await runFreeState({ args: ['status'], cwd: dir });
  assert.equal(empty.code, 0, empty.stderr);
  assert.match(empty.stdout, /OK: no active free model\/pool limits/);

  const until = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
  fs.writeFileSync(stateFile, JSON.stringify({
    exhaustedPools: {},
    poolEvents: {
      opencode: {
        exhaustedAt: new Date().toISOString(),
        until,
        provider: 'opencode/opencode/deepseek-v4.1-flash-free',
        reason: 'Free usage limit reached'
      }
    }
  }));
  const populated = await runFreeState({ args: ['status'], cwd: dir });
  assert.equal(populated.code, 0, populated.stderr);
  assert.match(populated.stdout, /EXHAUSTED pool opencode: until /);
  assert.ok(populated.stdout.includes(`until ${formatBangkokTime(until)} Bangkok`), populated.stdout);
  assert.match(populated.stdout, /provider opencode\/opencode\/deepseek-v4\.1-flash-free/);
  assert.match(populated.stdout, /reason: Free usage limit reached/);
});

test('integration: free-state CLI mark records a pool for a limit error and a single model with --until', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'free-state-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'free-state.json');
  const provider = 'opencode/opencode/deepseek-v4.1-flash-free';

  const before = utcDateKey(new Date());
  const poolMark = await runFreeState({
    args: ['mark', '--provider', provider, '--reason', 'Free usage limit reached'],
    cwd: dir
  });
  const after = utcDateKey(new Date());
  assert.equal(poolMark.code, 0, poolMark.stderr);
  let saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.ok([before, after].includes(saved.exhaustedPools.opencode), saved.exhaustedPools.opencode);
  assert.equal(saved.poolEvents.opencode.provider, provider);
  assert.equal(saved.poolEvents.opencode.reason, 'Free usage limit reached');
  assert.equal(saved.exhaustedModels, undefined);

  const modelMark = await runFreeState({
    args: ['mark', '--provider', provider, '--scope', 'model', '--until', '2h', '--reason', 'manual'],
    cwd: dir
  });
  assert.equal(modelMark.code, 0, modelMark.stderr);
  saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const entry = saved.exhaustedModels[provider];
  assert.equal(entry.reason, 'manual');
  const delta = Date.parse(entry.until) - Date.now();
  assert.ok(delta > 90 * 60 * 1000 && delta <= 2 * 60 * 60 * 1000 + 60 * 1000, `until about 2h ahead, got ${entry.until}`);
});

test('integration: free-state CLI check exits 1 when exhausted and 0 when available', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'free-state-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'free-state.json');
  const provider = 'opencode/opencode/deepseek-v4.1-flash-free';

  const available = await runFreeState({ args: ['check', '--provider', provider], cwd: dir });
  assert.equal(available.code, 0);
  assert.ok(available.stdout.includes(`AVAILABLE ${provider}`), available.stdout);

  fs.writeFileSync(stateFile, JSON.stringify({
    exhaustedModels: {
      [provider]: { until: new Date(Date.now() + 60 * 60 * 1000).toISOString(), reason: 'manual' }
    }
  }));
  const exhausted = await runFreeState({ args: ['check', '--provider', provider], cwd: dir });
  assert.equal(exhausted.code, 1);
  assert.match(exhausted.stdout, /EXHAUSTED /);
  assert.match(exhausted.stdout, /until .* Bangkok/);
  assert.match(exhausted.stdout, /reason: manual/);
});

test('integration: free-state CLI clear --all empties pools, pool events, and models', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'free-state-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'free-state.json');
  const until = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  fs.writeFileSync(stateFile, JSON.stringify({
    exhaustedPools: { opencode: utcDateKey(new Date()) },
    poolEvents: { opencode: { until } },
    exhaustedModels: { 'opencode/opencode/deepseek-v4.1-flash-free': { until } },
    calibration: { opencode: { stepLimits: [10], tokenLimits: [] } }
  }));

  const r = await runFreeState({ args: ['clear', '--all'], cwd: dir });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /cleared all free exhaustion entries/);
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.deepEqual(saved.exhaustedPools, {});
  assert.deepEqual(saved.poolEvents, {});
  assert.deepEqual(saved.exhaustedModels, {});
  assert.deepEqual(saved.calibration, { opencode: { stepLimits: [10], tokenLimits: [] } });
});

test('integration: relay skips a free model marked in exhaustedModels until a future timestamp', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const bridge = await startFakeBridge(t);
  const freeStatePath = path.join(dir, 'relay-free-state.json');
  const until = '2026-12-21T10:00:00Z'; // after RELAY_NOW_ISO 2026-12-21T00:30:00Z
  fs.writeFileSync(freeStatePath, JSON.stringify({
    exhaustedPools: {},
    calibration: {},
    exhaustedModels: {
      [DEEPSEEK_FREE]: { exhaustedAt: '2026-12-21T00:00:00Z', until, reason: 'maintenance window' }
    }
  }));

  const r = await runRelay({
    args: ['add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes'],
    cwd: dir, fakeBin, callsFile, stateFile
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  assert.ok(
    (r.stdout + r.stderr).includes(`relay: skipping ${DEEPSEEK_FREE}: model exhausted until ${until}`),
    `skip message missing:\n${r.stdout}\n${r.stderr}`
  );

  const calls = readCalls(callsFile);
  const coderRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
  assert.deepEqual(
    coderRuns.map((a) => a[a.indexOf('--provider') + 1]),
    [HYDROGEN],
    'DeepSeek Free skipped, Hydrogen runs first'
  );
  assert.ok(fs.existsSync(path.join(dir, 'implemented.txt')), 'Hydrogen coder created implemented.txt');
});

function seedHydrogenUsage(file, sentTokens, atIso = '2026-12-21T00:00:00Z') {
  fs.writeFileSync(file, `${JSON.stringify({
    at: atIso,
    model: 'gemini-enterprise-hydrogen',
    served_model: 'Gemini 4 Hydrogen',
    usage: { sent_tokens: sentTokens }
  })}\n`);
}

test('integration: relay uses Hydrogen after DeepSeek Free when under the daily 15:00 Bangkok soft cap', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const bridge = await startFakeBridge(t);
  const usageFile = path.join(dir, 'seed-usage.jsonl');
  seedHydrogenUsage(usageFile, 1000);
  const r = await runRelay({
    args: ['add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes'],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: { BRIDGE_USAGE_LOG: usageFile, FAKE_PASEO_FAIL_CODER_RUNS: '1' }
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);

  const calls = readCalls(callsFile);
  const coderRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
  assert.deepEqual(
    coderRuns.map((a) => a[a.indexOf('--provider') + 1]),
    [DEEPSEEK_FREE, HYDROGEN],
    'Hydrogen runs second, before any Paid Go overflow'
  );
  assert.ok(!calls.some((a) => a.includes(DEEPSEEK_GO)), 'Paid Go not reached after Hydrogen succeeded');
});

test('integration: relay skips Hydrogen at the daily 15:00 Bangkok soft cap and falls through to Paid Go', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const bridge = await startFakeBridge(t);
  const usageFile = path.join(dir, 'seed-usage.jsonl');
  seedHydrogenUsage(usageFile, 500000);
  const r = await runRelay({
    args: ['add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes'],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: { BRIDGE_USAGE_LOG: usageFile, FAKE_PASEO_FAIL_CODER_RUNS: '1' }
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  assert.match(r.stdout + r.stderr, /hydrogen soft cap reached: 500000 sent tokens since 15:00 Bangkok >= 500000/);

  const calls = readCalls(callsFile);
  const coderRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
  assert.deepEqual(
    coderRuns.map((a) => a[a.indexOf('--provider') + 1]),
    [DEEPSEEK_FREE, DEEPSEEK_GO],
    'Hydrogen skipped at the cap, Paid Go DeepSeek next'
  );
  assert.ok(!calls.some((a) => a.includes(HYDROGEN)), 'Hydrogen never passed to paseo at the cap');
});

test('integration: relay counts Hydrogen use on the bridge, which may keep its log on another machine', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const bridge = await startFakeBridge(t, undefined, { sentTokens: 600000, requests: 7 });
  const r = await runRelay({
    args: ['add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes'],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: { BRIDGE_USAGE_LOG: '', BRIDGE_STATE_DIR: dir, FAKE_PASEO_FAIL_CODER_RUNS: '1' }
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  assert.match(r.stdout + r.stderr, /hydrogen soft cap reached: 600000 sent tokens/);
  assert.ok(!readCalls(callsFile).some((a) => a[0] === 'run' && a.includes(HYDROGEN)));
});

test('integration: the bridge reports the Hydrogen use of its own log', async (t) => {
  const { dir } = makeTempRepo(t);
  const port = await new Promise((resolve) => {
    const probe = http.createServer().listen(0, '127.0.0.1', () => {
      const free = probe.address().port;
      probe.close(() => resolve(free));
    });
  });
  const usageFile = path.join(dir, 'server-usage.jsonl');
  seedHydrogenUsage(usageFile, 1234, new Date().toISOString());
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'cli.js'), '--no-repl'], {
    env: { ...process.env, PORT: String(port), BRIDGE_HOST: '127.0.0.1', BRIDGE_STATE_DIR: dir, BRIDGE_USAGE_LOG: usageFile },
    stdio: 'ignore'
  });
  t.after(() => child.kill('SIGKILL'));
  let usage = null;
  for (let i = 0; i < 100 && !usage; i++) {
    await new Promise((r) => setTimeout(r, 100));
    usage = await fetch(`http://127.0.0.1:${port}/v1/usage`).then((r) => r.json()).catch(() => null);
  }
  assert.deepEqual(usage && usage.hydrogen_cycle, { sentTokens: 1234, requests: 1 });
});

test('integration: explicit --coder Hydrogen bypasses the daily 15:00 Bangkok soft cap and an earlier quota mark', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const bridge = await startFakeBridge(t);
  const usageFile = path.join(dir, 'seed-usage.jsonl');
  seedHydrogenUsage(usageFile, 4000000);
  fs.writeFileSync(path.join(dir, 'relay-free-state.json'), JSON.stringify({
    exhaustedModels: { [HYDROGEN]: { exhaustedAt: '2026-12-21T00:10:00Z', until: '2026-12-21T06:00:00Z', reason: 'quota' } }
  }));
  const r = await runRelay({
    args: ['add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes', '--coder', HYDROGEN],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: { BRIDGE_USAGE_LOG: usageFile }
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);

  const calls = readCalls(callsFile);
  const coderRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
  assert.deepEqual(
    coderRuns.map((a) => a[a.indexOf('--provider') + 1]),
    [HYDROGEN],
    'explicitly requested Hydrogen runs first despite the cap and the mark'
  );
});

test('isServerPlan: ssh, uploads and deploys count, file names and "do not deploy" do not', () => {
  for (const plan of [
    'Do NOT edit any files. Steps: 1. Over ssh user@host.example.com list the logs.',
    'Commit the fix, then deploy it to the remote server.',
    'Upload the file via scp (or sftp if needed).',
    'After deployment, check the service.'
  ]) assert.equal(isServerPlan(plan), true, plan);
  for (const plan of [
    'Edit deploy/Dockerfile and scripts/deploy.sh, then run npm test.',
    'Fix the parser. Do not commit, push or deploy.',
    'Read ~/.ssh/config handling in lib/hosts.js.',
    '',
    null
  ]) assert.equal(isServerPlan(plan), false, String(plan));
});

test('integration: a server plan goes to Muse Ember and never to Hydrogen; --coder still wins', async (t) => {
  const plan = 'Over ssh user@host.example.com restart the service.';
  for (const [args, runs] of [
    [[], ['opencode/opencode-go/muse-ember-1.1', DEEPSEEK_GO]],
    [['--coder', HYDROGEN], [HYDROGEN]]
  ]) {
    const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
    const r = await runRelay({
      args: [plan, '--code-only', '--cwd', dir, ...args],
      cwd: dir, fakeBin, callsFile, stateFile,
      env: { FAKE_PASEO_FAIL_CODER_RUNS: String(runs.length - 1) }
    });
    assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    const coderRuns = readCalls(callsFile).filter((a) => a[0] === 'run');
    assert.deepEqual(coderRuns.map((a) => a[a.indexOf('--provider') + 1]), runs);
  }
});

test('integration: Hydrogen quota error marks it exhausted until the next UTC midnight', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const bridge = await startFakeBridge(t);
  const freeStatePath = path.join(dir, 'relay-free-state.json');
  const r = await runRelay({
    args: ['add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes'],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: {
      FAKE_PASEO_FAIL_CODER_RUNS: '1',
      FAKE_PASEO_LASTERROR_CODER_RUN: '2',
      FAKE_PASEO_LASTERROR_MESSAGE: 'quota_exceeded: daily quota reached'
    }
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);

  const calls = readCalls(callsFile);
  const coderRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
  assert.deepEqual(
    coderRuns.map((a) => a[a.indexOf('--provider') + 1]),
    [DEEPSEEK_FREE, HYDROGEN, DEEPSEEK_GO]
  );
  const saved = JSON.parse(fs.readFileSync(freeStatePath, 'utf8'));
  assert.equal(saved.exhaustedModels[HYDROGEN].until, '2026-12-22T00:00:00.000Z');
  assert.match(saved.exhaustedModels[HYDROGEN].reason, /quota_exceeded/);
});

for (const [name, blockedUntil, runs, until] of [
  ['goes on with Hydrogen while another account has quota', null, [HYDROGEN, HYDROGEN], null],
  ['marks Hydrogen until the reset once every account is out', '2026-12-22T08:00:00.000Z', [HYDROGEN, DEEPSEEK_GO], '2026-12-22T08:00:00.000Z']
]) {
  test(`integration: a Hydrogen quota error ${name}`, async (t) => {
    const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
    const bridge = await startFakeBridge(t, { 'Gemini Enterprise': { blockedUntil, accounts: { 'Test User One': {} } } });
    const r = await runRelay({
      args: ['add the implemented file', '--cwd', dir, '--bridge', bridge, '--yes'],
      cwd: dir, fakeBin, callsFile, stateFile,
      env: {
        FAKE_PASEO_FAIL_CODER_RUNS: '1',
        FAKE_PASEO_LASTERROR_CODER_RUN: '2',
        FAKE_PASEO_LASTERROR_MESSAGE: 'quota_exceeded: daily quota reached'
      }
    });
    assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    const coderRuns = readCalls(callsFile).filter((a) => a[0] === 'run' && a[a.indexOf('--mode') + 1] === 'build');
    assert.deepEqual(coderRuns.slice(1).map((a) => a[a.indexOf('--provider') + 1]), runs);
    const freeStatePath = path.join(dir, 'relay-free-state.json');
    const saved = fs.existsSync(freeStatePath) ? JSON.parse(fs.readFileSync(freeStatePath, 'utf8')) : {};
    const mark = (saved.exhaustedModels || {})[HYDROGEN];
    assert.equal(mark ? mark.until : null, until);
  });
}

test('integration: free-state status and check report the Hydrogen daily 15:00 Bangkok soft cap', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'free-state-hydrogen-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const usageFile = path.join(dir, 'bridge-usage.jsonl');
  const nowIso = new Date().toISOString();
  seedHydrogenUsage(usageFile, 1000, nowIso);
  const env = { BRIDGE_USAGE_LOG: usageFile };

  const under = await runFreeState({ args: ['status'], cwd: dir, env });
  assert.equal(under.code, 0, under.stderr);
  assert.match(under.stdout, /hydrogen: 1000 \/ 500000 sent tokens \(since 15:00 Bangkok, 1 requests\) AVAILABLE/);

  const underJson = await runFreeState({ args: ['status', '--json'], cwd: dir, env });
  assert.equal(underJson.code, 0, underJson.stderr);
  assert.deepEqual(JSON.parse(underJson.stdout).hydrogen, {
    provider: HYDROGEN, sentTokens: 1000, requests: 1, limit: 500000, guarded: false
  });

  const available = await runFreeState({ args: ['check', '--provider', HYDROGEN], cwd: dir, env });
  assert.equal(available.code, 0, available.stderr);
  assert.ok(available.stdout.includes(`AVAILABLE ${HYDROGEN}`), available.stdout);

  seedHydrogenUsage(usageFile, 4100000, nowIso);
  const over = await runFreeState({ args: ['status'], cwd: dir, env });
  assert.equal(over.code, 0, over.stderr);
  assert.match(over.stdout, /hydrogen: 4100000 \/ 500000 sent tokens \(since 15:00 Bangkok, 1 requests\) EXHAUSTED \(soft cap reached\)/);

  const overJson = await runFreeState({ args: ['status', '--json'], cwd: dir, env });
  assert.equal(overJson.code, 0, overJson.stderr);
  assert.deepEqual(JSON.parse(overJson.stdout).hydrogen, {
    provider: HYDROGEN, sentTokens: 4100000, requests: 1, limit: 500000, guarded: true
  });

  const exhausted = await runFreeState({ args: ['check', '--provider', HYDROGEN], cwd: dir, env });
  assert.equal(exhausted.code, 1);
  assert.match(exhausted.stdout, /EXHAUSTED /);
  assert.match(exhausted.stdout, /hydrogen soft cap reached/);
});

test('parseArgs: --code-only, --title, conflicts, and 14m default timeout', () => {
  const o = parseArgs(['my plan', '--code-only', '--title', 'short-name']);
  assert.equal(o.codeOnly, true);
  assert.equal(o.title, 'short-name');
  assert.equal(o.timeout, '14m');

  const explicit = parseArgs(['my plan', '--code-only', '--timeout', '5m']);
  assert.equal(explicit.timeout, '5m');

  const explicitBefore = parseArgs(['my plan', '--timeout', '5m', '--code-only']);
  assert.equal(explicitBefore.timeout, '5m');

  const stdinTask = parseArgs(['-', '--code-only']);
  assert.equal(stdinTask.task, '-');
  assert.equal(stdinTask.codeOnly, true);

  assert.throws(() => parseArgs(['plan', '--code-only', '--plan-only']), /--code-only.*--plan-only/);
  assert.throws(() => parseArgs(['plan', '--code-only', '--review']), /--code-only.*--review/);

  const dashed = '- change a.js\n- run it with --fast=1';
  assert.equal(parseArgs([dashed, '--code-only']).task, dashed, 'a plan may start with a dash');
  assert.throws(() => parseArgs(['plan', '--code-olny']), /unknown flag --code-olny/);

  const noTaskPrompt = coderPrompt('', '## Goal\nDo it');
  assert.ok(!noTaskPrompt.includes('Task:'));
  assert.match(noTaskPrompt, /^Implement the plan below in this project\.\n\n## Plan/);
});

test('codeReport: first line variants, section order, and 45000 byte cap', () => {
  const passed = codeReport({
    provider: 'opencode/opencode/deepseek-v4.1-flash-free',
    agentId: 'coder-1',
    seconds: 12,
    diffStat: 'a.js | 2 +-',
    newFiles: ['b.js (new)'],
    check: { command: 'npm test', code: 0, output: 'all good' },
    summary: 'Updated a.js and added b.js.',
    diff: 'diff --git a/a.js b/a.js'
  });
  assert.ok(passed.startsWith('RESULT: coder finished, check passed\n'));
  const idxModel = passed.indexOf('Model: opencode/opencode/deepseek-v4.1-flash-free');
  const idxFiles = passed.indexOf('## Changed files');
  const idxCheck = passed.indexOf('## Check');
  const idxSummary = passed.indexOf('## Coder summary');
  const idxDiff = passed.indexOf('## Diff');
  assert.ok(idxModel > 0 && idxFiles > idxModel && idxCheck > idxFiles && idxSummary > idxCheck && idxDiff > idxSummary);
  assert.ok(passed.includes('+ b.js (new)'));

  const failed = codeReport({
    provider: 'p',
    agentId: 'a',
    seconds: 1,
    diffStat: '',
    newFiles: [],
    check: { command: 'npm test', code: 2, output: 'boom' },
    summary: 'Tried.',
    diff: ''
  });
  assert.ok(failed.startsWith('RESULT: coder finished, check FAILED (exit 2)\n'));

  const noCheck = codeReport({
    provider: 'p',
    agentId: 'a',
    seconds: 1,
    diffStat: '',
    newFiles: [],
    check: null,
    summary: 'Done.',
    diff: ''
  });
  assert.ok(noCheck.startsWith('RESULT: coder finished, no check command given\n'));

  const huge = codeReport({
    provider: 'p',
    agentId: 'a',
    seconds: 5,
    diffStat: 'big.txt | 10000 +',
    newFiles: [],
    check: { command: 'npm test', code: 0, output: 'x'.repeat(5000) },
    summary: `${'s'.repeat(7000)} the end`,
    diff: 'ก'.repeat(60000) // three bytes each
  });
  const bytes = Buffer.byteLength(huge);
  assert.ok(bytes <= 45000 && bytes > 44900, `got ${bytes} bytes`);
  assert.ok(huge.includes('the end'), 'the end of what the coder said is its summary');
  assert.match(huge, /ก\n\.\.\. \[diff cut here; read the other changed files directly\]$/);
});

test('integration: --code-only starts one build agent, no .bridge, excludes prior changes, includes new untracked file', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  fs.writeFileSync(path.join(dir, 'README.md'), '# modified before run\n');
  fs.writeFileSync(path.join(dir, 'preexisting-untracked.txt'), 'before\n');

  const r = await runRelay({
    args: ['## Goal\nCreate implemented.txt', '--code-only', '--title', 'create-impl', '--cwd', dir],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: { FAKE_PASEO_DATA_FILE: '1' }
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);

  const calls = readCalls(callsFile);
  assert.equal(findRun(calls, 'plan'), undefined);
  const buildRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
  assert.equal(buildRuns.length, 1);
  assert.equal(buildRuns[0][buildRuns[0].indexOf('--title') + 1], 'code: create-impl');
  assert.equal(fs.existsSync(path.join(dir, '.bridge')), false);

  assert.match(r.stdout, /^RESULT: coder finished, no check command given/);
  assert.match(r.stdout, /\+ implemented\.txt \(new\)/);
  assert.match(r.stdout, /^\+implemented$/m, 'a new file is shown in full');
  assert.match(r.stdout, /\+ dump\.csv \(new, 152 KB, not shown\)/);
  assert.ok(!r.stdout.includes('row of data'), 'a big new file is data, not code to review');
  assert.ok(!r.stdout.includes('modified before run'), 'prior tracked edit should be excluded from diff');
  assert.ok(!r.stdout.includes('preexisting-untracked.txt'), 'prior untracked file should be excluded');
});

test('integration: --code-only reads plan from stdin with apostrophe and " > " unchanged', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const stdinPlan = "Fix user's check where x > y and keep it safe.";

  const r = await runRelay({
    args: ['-', '--code-only', '--cwd', dir],
    cwd: dir, fakeBin, callsFile, stateFile,
    stdin: stdinPlan
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);

  const calls = readCalls(callsFile);
  const coderRun = findRun(calls, 'build');
  assert.ok(coderRun);
  const promptArg = coderRun[coderRun.length - 1];
  assert.ok(promptArg.includes(stdinPlan), `expected plan unchanged in prompt, got:\n${promptArg}`);
});

test('integration: --code-only started through npm --prefix does not pass the prefix to the check', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const r = await runRelay({
    args: ['implement a', '--cwd', dir, '--code-only', '--test', 'node -p "\'prefix \' + process.env.npm_config_prefix"'],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: { npm_lifecycle_event: 'relay', npm_config_prefix: dir }
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  assert.match(r.stdout, /^prefix undefined$/m);
});

test('integration: --code-only failing --test gives exit 1', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);

  const r = await runRelay({
    args: ['Create implemented.txt', '--code-only', '--cwd', dir, '--test', 'node -e "console.log(\'fail-out\'); process.exit(2)"'],
    cwd: dir, fakeBin, callsFile, stateFile
  });
  assert.equal(r.code, 1, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  assert.match(r.stdout, /^RESULT: coder finished, check FAILED \(exit 2\)/);
  assert.match(r.stdout, /fail-out/);
});

test('integration: status "timeout" gives exit 3 and starts no second model', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);

  const r = await runRelay({
    args: ['Create implemented.txt', '--code-only', '--cwd', dir],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: { FAKE_PASEO_CODER_STATUS: '1:timeout' }
  });
  assert.equal(r.code, 3, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  const combined = r.stdout + '\n' + r.stderr;
  assert.match(combined, /coder-1/);
  assert.match(combined, /paseo wait coder-1 --timeout 840/);
  assert.match(combined, /do not start another coder/);

  const calls = readCalls(callsFile);
  const buildRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
  assert.equal(buildRuns.length, 1);
});

test('integration: the folder stays locked while a coder that timed out still works', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-lock-test-'));
  t.after(() => fs.rmSync(lockDir, { recursive: true, force: true }));
  const relay = (env) =>
    runRelay({
      args: ['Create implemented.txt', '--code-only', '--cwd', dir],
      cwd: dir, fakeBin, callsFile, stateFile,
      env: { RELAY_LOCK_DIR: lockDir, ...env }
    });
  const runs = () => readCalls(callsFile).filter((a) => a[0] === 'run').length;

  assert.equal((await relay({ FAKE_PASEO_CODER_STATUS: '1:timeout' })).code, 3);
  const second = await relay({ FAKE_PASEO_INSPECT_STATUS: 'running' });
  assert.equal(second.code, 3, second.stderr);
  assert.match(second.stderr, /agent coder-1/);
  assert.equal(runs(), 1, 'no second coder');

  const third = await relay({ FAKE_PASEO_INSPECT_STATUS: 'idle' });
  assert.equal(third.code, 0, third.stderr);
  assert.equal(runs(), 2);
  assert.deepEqual(fs.readdirSync(lockDir), []);
});

test('integration: relays that find the same stale lock start one coder', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-lock-test-'));
  t.after(() => fs.rmSync(lockDir, { recursive: true, force: true }));
  const hash = crypto.createHash('sha256').update(path.resolve(dir)).digest('hex').slice(0, 16);
  fs.writeFileSync(path.join(lockDir, `${hash}.lock`), JSON.stringify({ pid: null, agentId: 'coder-0', cwd: dir }));
  const results = await Promise.all(
    [1, 2, 3, 4].map(() =>
      runRelay({
        args: ['Create implemented.txt', '--code-only', '--cwd', dir, '--test', 'sleep 2'],
        cwd: dir, fakeBin, callsFile, stateFile,
        env: { RELAY_LOCK_DIR: lockDir }
      })
    )
  );
  assert.deepEqual(results.map((r) => r.code).sort(), [0, 3, 3, 3], results.map((r) => r.stderr).join('\n'));
  assert.equal(readCalls(callsFile).filter((a) => a[0] === 'run').length, 1);
});

test('integration: a coder that waits for an answer is stopped, its quota text counts, the next model runs', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const hydrogen = 'opencode/gemini-bridge/gemini-enterprise-hydrogen';
  const r = await runRelay({
    args: ['Create implemented.txt', '--code-only', '--coder', hydrogen, '--cwd', dir, '--bridge', 'http://127.0.0.1:1'],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: { RELAY_NOW_ISO: '2026-12-21T00:30:00Z', FAKE_PASEO_CODER_STATUS: '1:permission' }
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  assert.match(r.stderr, /daily quota reached/);

  const steps = readCalls(callsFile)
    .filter((a) => a[0] === 'run' || a[0] === 'stop')
    .map((a) => (a[0] === 'run' ? a[a.indexOf('--provider') + 1] : a.join(' ')));
  assert.equal(steps.length, 3);
  assert.deepEqual(steps.slice(0, 2), [hydrogen, 'stop coder-1'], 'stopped before the next model starts');
  assert.notEqual(steps[2], hydrogen);

  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'relay-free-state.json'), 'utf8'));
  assert.equal(saved.exhaustedModels[hydrogen].until, '2026-12-22T00:00:00.000Z');
});

test('integration: rate limit on a free model marks it exhausted for 1 hour', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const freeStatePath = path.join(dir, 'relay-free-state.json');

  const r = await runRelay({
    args: ['Create implemented.txt', '--code-only', '--cwd', dir],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: {
      RELAY_NOW_ISO: '2026-12-21T00:30:00Z',
      FAKE_PASEO_RATE_LIMIT_CODER_RUN: '1',
      FAKE_PASEO_RATE_LIMIT_MESSAGE: '429 rate limit exceeded'
    }
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);

  const calls = readCalls(callsFile);
  const buildRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
  assert.deepEqual(
    buildRuns.map((a) => a[a.indexOf('--provider') + 1]),
    [DEEPSEEK_FREE, HYDROGEN]
  );

  const saved = JSON.parse(fs.readFileSync(freeStatePath, 'utf8'));
  assert.equal(saved.exhaustedModels[DEEPSEEK_FREE].until, '2026-12-21T01:30:00.000Z');
  assert.match(saved.exhaustedModels[DEEPSEEK_FREE].reason, /rate limit/i);
});

test('integration: status "error" with Free usage limit reached in agent logs records exhaustedPools and falls back to Hydrogen', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const freeStatePath = path.join(dir, 'relay-free-state.json');

  const r = await runRelay({
    args: ['Create implemented.txt', '--code-only', '--cwd', dir],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: {
      RELAY_NOW_ISO: '2026-12-21T00:30:00Z',
      FAKE_PASEO_CODER_STATUS: '1:error'
    }
  });
  assert.equal(r.code, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);

  const calls = readCalls(callsFile);
  const buildRuns = calls.filter((a) => a[0] === 'run' && a.includes('--mode') && a[a.indexOf('--mode') + 1] === 'build');
  assert.deepEqual(
    buildRuns.map((a) => a[a.indexOf('--provider') + 1]),
    [DEEPSEEK_FREE, HYDROGEN]
  );

  assert.ok(fs.existsSync(freeStatePath), 'free state file written when error logs contain limit text');
  const saved = JSON.parse(fs.readFileSync(freeStatePath, 'utf8'));
  assert.equal(saved.exhaustedPools.opencode, '2026-12-21');
  assert.match(saved.poolEvents.opencode.reason, /Free usage limit reached/);
});

test('integration: --help prints usage with examples', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const r = await runRelay({ args: ['--help'], cwd: dir, fakeBin, callsFile, stateFile });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /npm run relay/);
  assert.match(r.stdout, /--plan-only/);
  assert.match(r.stdout, /--code-only/);
  assert.match(r.stdout, /--title/);
  assert.match(r.stdout, /--review/);
});

test('integration: per-cwd lock rejects live concurrent coder with exit 3 and clears stale dead-pid lock', async (t) => {
  const { dir, fakeBin, callsFile, stateFile } = makeTempRepo(t);
  const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-lock-test-'));
  t.after(() => fs.rmSync(lockDir, { recursive: true, force: true }));
  const hash = crypto.createHash('sha256').update(fs.realpathSync(dir)).digest('hex').slice(0, 16);
  const hashRaw = crypto.createHash('sha256').update(path.resolve(dir)).digest('hex').slice(0, 16);
  const lockFile = path.join(lockDir, `${hashRaw}.lock`);

  // (a) Active lock with live pid -> exit 3, no paseo spawned
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, cwd: dir, title: 'live', startedAt: new Date().toISOString() }));
  const blocked = await runRelay({
    args: ['Create implemented.txt', '--code-only', '--cwd', dir],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: { RELAY_LOCK_DIR: lockDir }
  });
  assert.equal(blocked.code, 3, `stdout:\n${blocked.stdout}\nstderr:\n${blocked.stderr}`);
  assert.match(blocked.stderr, new RegExp(`another coder is already running for .* \\(pid ${process.pid}\\); do not start another coder`));
  assert.equal(readCalls(callsFile).length, 0, 'paseo must not be spawned when lock is active');
  if (hash !== hashRaw) assert.ok(true);

  // (b) Stale lock with dead pid -> cleared and relay proceeds normally
  const deadChild = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  await new Promise((resolve) => deadChild.on('close', resolve));
  fs.writeFileSync(lockFile, JSON.stringify({ pid: deadChild.pid, cwd: dir, title: 'stale', startedAt: new Date().toISOString() }));
  const proceeded = await runRelay({
    args: ['Create implemented.txt', '--code-only', '--cwd', dir],
    cwd: dir, fakeBin, callsFile, stateFile,
    env: { RELAY_LOCK_DIR: lockDir }
  });
  assert.equal(proceeded.code, 0, `stdout:\n${proceeded.stdout}\nstderr:\n${proceeded.stderr}`);
  assert.ok(readCalls(callsFile).some((a) => a[0] === 'run'), 'paseo ran after clearing stale lock');
  assert.equal(fs.existsSync(lockFile), false, 'lockfile removed on clean exit');
});
