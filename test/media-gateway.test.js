'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const {
  PLAN_TIERS,
  PLAN_FLOW_POOL_LIMITS,
  GEMINI_PLAN_SPECS,
  normalizePlan,
  MediaQuotaLedger
} = require('../lib/media-quota');
const {
  MediaGatewayError,
  RETIRED_MODELS,
  VIDEO_MODELS,
  estimateVideoCredits,
  createHttpWorkerClient,
  MediaRouter
} = require('../lib/media-router');

const NOW = Date.parse('2026-12-30T05:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;

function tempLedgerPath(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-gateway-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, filePath: path.join(dir, 'media-quota.json') };
}

function makeLedger(t) {
  const { dir, filePath } = tempLedgerPath(t);
  return { ledger: new MediaQuotaLedger({ filePath }), dir, filePath };
}

function syncSixProfileScenario(ledger, nowMs = NOW) {
  ledger.syncProbeResults(
    [
      {
        profile: 'plus_1',
        plan: 'AI Plus',
        needs_login: false,
        flow_credits: 250,
        gemini_web: {
          compute_5h: { status: 'available' },
          weekly: { status: 'available' }
        }
      },
      { profile: 'plus_2', plan: 'AI Plus', needs_login: false, flow_credits: 222 },
      { profile: 'acct_free_1', plan: 'Free', needs_login: false, flow_credits: 50 },
      { profile: 'default', plan: 'Free', needs_login: false, flow_credits: 50 },
      { profile: 'free_2', plan: 'Free', needs_login: false, flow_credits: 50 },
      {
        profile: 'pending_login',
        plan: 'unknown',
        status: 'needs_login',
        needs_login: true,
        flow_credits: null
      }
    ],
    nowMs
  );
}

function makeRouter(ledger, worker, activeChatProfiles) {
  return new MediaRouter({
    ledger,
    workerClient:
      worker ||
      ({
        generate: async () => {
          throw new Error('worker should not have been called');
        }
      }),
    getActiveChatProfiles: activeChatProfiles || null
  });
}

test('media-quota constants and normalizePlan map all plan spellings', () => {
  assert.deepEqual(PLAN_TIERS, { FREE: 0, AI_PLUS: 1, AI_PRO: 2, AI_ULTRA: 3 });
  assert.equal(PLAN_FLOW_POOL_LIMITS.FREE['flow:nb3_1k'], 20);
  assert.equal(PLAN_FLOW_POOL_LIMITS.FREE['flow:nb3_2k'], 0);
  assert.equal(PLAN_FLOW_POOL_LIMITS.FREE['flow:nb2_shared'], 400);
  assert.equal(PLAN_FLOW_POOL_LIMITS.AI_PLUS['flow:nb3_1k'], 150);
  assert.equal(PLAN_FLOW_POOL_LIMITS.AI_PLUS['flow:nb3_2k'], 75);
  assert.equal(PLAN_FLOW_POOL_LIMITS.AI_PLUS['flow:nb2_shared'], 1000);
  assert.equal(PLAN_FLOW_POOL_LIMITS.AI_ULTRA['flow:nb3_1k'], 600);
  assert.equal(PLAN_FLOW_POOL_LIMITS.AI_ULTRA['flow:nb3_2k'], 300);
  assert.equal(GEMINI_PLAN_SPECS.FREE.download_resolution, '1K');
  assert.equal(GEMINI_PLAN_SPECS.AI_PLUS.download_resolution, '2K');
  assert.equal(GEMINI_PLAN_SPECS.AI_PRO.batch_limit, 10);
  assert.equal(normalizePlan('Free'), 'FREE');
  assert.equal(normalizePlan('AI Plus'), 'AI_PLUS');
  assert.equal(normalizePlan('PLUS'), 'AI_PLUS');
  assert.equal(normalizePlan('ai_pro'), 'AI_PRO');
  assert.equal(normalizePlan('AI Ultra'), 'AI_ULTRA');
  assert.equal(normalizePlan('unknown'), 'UNKNOWN');
  assert.equal(normalizePlan(null), 'UNKNOWN');
});

test('syncProbeResults populates pool limits and preserves local used count inside the rolling 24h window', (t) => {
  const { ledger } = makeLedger(t);
  ledger.syncProbeResults(
    [
      { profile: 'free1', plan: 'FREE', needs_login: false },
      { profile: 'plus1', plan: 'AI Plus', needs_login: false }
    ],
    NOW
  );

  let free1 = ledger.getPoolState('free1', 'flow:nb3_1k', NOW);
  assert.equal(free1.used, 0);
  assert.equal(free1.limit, 20);
  assert.equal(free1.remaining, 20);
  assert.equal(ledger.getPoolState('free1', 'flow:nb3_2k', NOW).remaining, 0);
  assert.equal(ledger.getPoolState('free1', 'flow:nb2_shared', NOW).limit, 400);
  assert.equal(ledger.getPoolState('free1', 'flow:upscale_2k', NOW).limit, 200);

  let plus1 = ledger.getPoolState('plus1', 'flow:nb3_1k', NOW);
  assert.equal(plus1.limit, 150);
  assert.equal(ledger.getPoolState('plus1', 'flow:nb3_2k', NOW).limit, 75);
  assert.equal(ledger.getPoolState('plus1', 'flow:nb2_shared', NOW).limit, 1000);
  assert.equal(ledger.getPoolState('plus1', 'flow:upscale_2k', NOW).limit, 500);

  ledger.recordSuccess({ profile: 'free1', pool: 'flow:nb3_1k', count: 3, jobId: 'job_test_1', nowMs: NOW });
  const used = ledger.getPoolState('free1', 'flow:nb3_1k', NOW);
  assert.equal(used.used, 3);
  assert.equal(used.remaining, 17);
  assert.equal(used.resets_at, new Date(NOW + 24 * HOUR).toISOString());

  // Re-probe inside the same window: UI limits refresh, local usage stays.
  ledger.syncProbeResults([{ profile: 'free1', plan: 'FREE', needs_login: false }], NOW + HOUR);
  const kept = ledger.getPoolState('free1', 'flow:nb3_1k', NOW + HOUR);
  assert.equal(kept.used, 3);
  assert.equal(kept.remaining, 17);
  assert.equal(kept.resets_at, new Date(NOW + 24 * HOUR).toISOString());

  // After the 24-hour window the counter resets automatically.
  const expired = ledger.getPoolState('free1', 'flow:nb3_1k', NOW + 24 * HOUR + 1);
  assert.equal(expired.used, 0);
  assert.equal(expired.remaining, 20);
  assert.equal(expired.resets_at, null);
});

test('recordSuccess persists atomically and reloads from disk', (t) => {
  const { dir, filePath, ledger } = makeLedger(t);
  ledger.syncProbeResults([{ profile: 'plus1', plan: 'AI_PLUS', needs_login: false }], NOW);
  ledger.recordSuccess({
    profile: 'plus1',
    pool: 'flow:nb3_1k',
    count: 2,
    jobId: 'job_test_reload',
    nowMs: NOW
  });

  assert.ok(fs.existsSync(filePath));
  assert.deepEqual(
    fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')),
    [],
    'temp file must be renamed away'
  );

  const reloaded = new MediaQuotaLedger({ filePath });
  const state = reloaded.getPoolState('plus1', 'flow:nb3_1k', NOW);
  assert.equal(state.used, 2);
  assert.equal(state.remaining, 148);
  assert.equal(state.resets_at, new Date(NOW + 24 * HOUR).toISOString());
  const last = reloaded.state.events[reloaded.state.events.length - 1];
  assert.equal(last.event, 'success');
  assert.equal(last.job_id, 'job_test_reload');
  assert.equal(last.count, 2);
});

test('markExhausted zeroes remaining until resetsAt and appends a quota_banner event', (t) => {
  const { ledger } = makeLedger(t);
  ledger.syncProbeResults([{ profile: 'plus1', plan: 'AI_PLUS', needs_login: false }], NOW);
  const resetsAt = new Date(NOW + 2 * HOUR).toISOString();
  const state = ledger.markExhausted({
    profile: 'plus1',
    pool: 'flow:nb3_1k',
    resetsAt,
    reason: 'quota_banner_ui',
    nowMs: NOW
  });
  assert.equal(state.remaining, 0);
  assert.equal(state.available, false);
  assert.equal(state.exhausted_until, resetsAt);

  const last = ledger.state.events[ledger.state.events.length - 1];
  assert.equal(last.event, 'quota_banner');
  assert.equal(last.reason, 'quota_banner_ui');
  assert.equal(last.pool, 'flow:nb3_1k');

  const after = ledger.getPoolState('plus1', 'flow:nb3_1k', NOW + 2 * HOUR + 1);
  assert.equal(after.exhausted_until, null);
  assert.equal(after.available, true);
  assert.equal(after.remaining, 150);

  const gemini = ledger.markExhausted({
    profile: 'plus1',
    pool: 'gemini:compute_5h',
    reason: 'rate_limit_banner',
    nowMs: NOW
  });
  assert.equal(gemini.status, 'exhausted');
  assert.equal(gemini.available, false);
  assert.equal(gemini.exhausted_until, new Date(NOW + 5 * HOUR).toISOString());
});

test('syncProbeResults lets UI exhaustion and needs_login take precedence', (t) => {
  const { ledger } = makeLedger(t);
  ledger.syncProbeResults([{ profile: 'plus1', plan: 'AI_PLUS', needs_login: false }], NOW);
  assert.equal(ledger.getPoolState('plus1', 'gemini:compute_5h', NOW).available, true);

  const until = new Date(NOW + 3 * HOUR).toISOString();
  ledger.syncProbeResults(
    [
      {
        profile: 'plus1',
        plan: 'AI_PLUS',
        gemini_web: {
          compute_5h: { status: 'exhausted', resets_at: until },
          weekly: { status: 'exhausted' }
        }
      }
    ],
    NOW
  );
  const gem = ledger.getPoolState('plus1', 'gemini:compute_5h', NOW);
  assert.equal(gem.available, false);
  assert.equal(gem.status, 'exhausted');
  assert.equal(gem.weekly_status, 'exhausted');
  assert.equal(gem.exhausted_until, until);

  ledger.setProfileNeedsLogin('plus1', true, NOW);
  const needs = ledger.getPoolState('plus1', 'gemini:compute_5h', NOW);
  assert.equal(needs.available, false);
  assert.equal(needs.status, 'needs_login');
});

test('getQuotaSummary and getModelsCatalog match the six-profile capacity scenario', (t) => {
  const { ledger } = makeLedger(t);
  syncSixProfileScenario(ledger);

  const summary = ledger.getQuotaSummary(NOW);
  assert.equal(summary.generated_at, new Date(NOW).toISOString());
  assert.equal(summary.platforms.flow.profiles_total, 6);
  assert.equal(summary.platforms.flow.profiles_ready, 5);
  assert.equal(summary.platforms.flow.profiles_needs_login, 1);
  assert.equal(summary.platforms.flow.pools['flow:nb3_1k'].remaining, 360);
  assert.equal(summary.platforms.flow.pools['flow:nb3_2k'].remaining, 150);
  assert.equal(summary.platforms.flow.pools['flow:nb2_shared'].remaining, 3200);
  assert.equal(summary.platforms.flow.pools['flow:upscale_2k'].remaining, 1600);
  assert.equal(summary.platforms.flow.video_credits.length, 6);
  assert.equal(
    summary.platforms.flow.video_credits.find((entry) => entry.profile === 'pending_login').credits,
    null
  );
  assert.equal(summary.platforms.gemini_web.profiles_ready, 5);
  assert.equal(summary.platforms.gemini_web.profiles_needs_login, 1);
  assert.equal(summary.platforms.gemini_web.available_profiles, 5);
  assert.equal(summary.platforms.gemini_web.exhausted_profiles, 0);
  assert.equal(summary.profiles.plus_1.plan, 'AI_PLUS');
  assert.equal(summary.profiles.plus_1.pools['flow:nb3_1k'].remaining, 150);
  assert.equal(summary.profiles.pending_login.status, 'needs_login');
  assert.equal(summary.profiles.pending_login.needs_login, true);
  assert.equal(summary.profiles.pending_login.pools['flow:nb3_1k'].limit, null);

  const catalog = ledger.getModelsCatalog(NOW);
  assert.equal(catalog.object, 'list');
  assert.equal(catalog.generated_at, new Date(NOW).toISOString());
  const ids = catalog.data.map((model) => model.id);
  for (const id of [
    'image-auto',
    'nano-banana-3',
    'nano-banana-3-2k',
    'nano-banana-2.1',
    'nano-banana-2-lite',
    'flow/nano-banana-3',
    'flow/nano-banana-3-2k',
    'flow/nano-banana-2.1',
    'flow/nano-banana-2-lite',
    'gemini-web/nano-banana-3'
  ]) {
    assert.ok(ids.includes(id), `catalog includes ${id}`);
  }
  const auto = catalog.data.find((model) => model.id === 'image-auto');
  assert.equal(auto.remaining_capacity['1K_flow'], 360);
  assert.equal(auto.remaining_capacity['2K_flow'], 150);
  const nb21 = catalog.data.find((model) => model.id === 'flow/nano-banana-2.1');
  assert.equal(nb21.remaining_capacity.standard, 3200);
  const gemini = catalog.data.find((model) => model.id === 'gemini-web/nano-banana-3');
  assert.equal(gemini.remaining_capacity.status, 'available');
  assert.ok(catalog.data.every((model) => Array.isArray(model.capabilities) && Array.isArray(model.aspect_ratios)));
});

test('MediaRouter rejects retired and unknown models before planning', (t) => {
  const { ledger } = makeLedger(t);
  syncSixProfileScenario(ledger);
  const router = makeRouter(ledger);

  assert.ok(RETIRED_MODELS.has('flow/nano-banana-pro'));
  assert.throws(
    () => router.selectCandidates({ model: 'flow/nano-banana-pro' }, NOW),
    (err) => err instanceof MediaGatewayError && err.status === 400 && err.code === 'retired_model'
  );
  assert.throws(
    () => router.selectCandidates({ model: 'nano-banana-pro' }, NOW),
    (err) => err instanceof MediaGatewayError && err.status === 400 && err.code === 'retired_model'
  );
  assert.throws(
    () => router.selectCandidates({ model: 'not-a-real-model' }, NOW),
    (err) => err instanceof MediaGatewayError && err.status === 400 && err.code === 'invalid_model'
  );
});

test('image-auto / nano-banana-3 1K drains Free Flow, then paid Flow, then Gemini Web (non-active chats first), then 429', (t) => {
  const { ledger } = makeLedger(t);
  syncSixProfileScenario(ledger);
  const router = makeRouter(ledger, null, () => new Set(['plus_1']));

  const candidates = router.selectCandidates({ model: 'image-auto' }, NOW);
  assert.ok(candidates.every((candidate) => candidate.profile !== 'pending_login'));
  assert.equal(candidates.length, 10, '3 free + 2 paid flow plus 5 gemini fallbacks');

  const firstFive = candidates.slice(0, 5);
  assert.deepEqual(
    firstFive.slice(0, 3).map((candidate) => candidate.profile).sort(),
    ['acct_free_1', 'default', 'free_2']
  );
  assert.ok(firstFive.slice(0, 3).every((candidate) => candidate.platform === 'flow' && candidate.plan === 'FREE'));
  assert.deepEqual(
    firstFive.slice(3).map((candidate) => candidate.profile).sort(),
    ['plus_1', 'plus_2']
  );
  assert.ok(
    firstFive
      .slice(3)
      .every(
        (candidate) =>
          candidate.platform === 'flow' &&
          candidate.plan !== 'FREE' &&
          candidate.pool === 'flow:nb3_1k' &&
          candidate.workerModel === 'flow/nano-banana-3'
      )
  );

  const gemini = candidates.slice(5);
  assert.ok(gemini.every((candidate) => candidate.platform === 'gemini_web' && candidate.pool === 'gemini:compute_5h'));
  assert.equal(gemini[gemini.length - 1].profile, 'plus_1', 'active chat profile comes last');

  // Drain all Free Flow NB3 1K pools.
  for (const name of ['acct_free_1', 'default', 'free_2']) {
    ledger.markExhausted({ profile: name, pool: 'flow:nb3_1k', reason: 'test_drain', nowMs: NOW });
  }
  const paidFirst = router.selectCandidates({ model: 'nano-banana-3' }, NOW);
  assert.ok(paidFirst[0].platform === 'flow' && paidFirst[0].plan === 'AI_PLUS');
  assert.ok(paidFirst[0].pool === 'flow:nb3_1k');

  // Drain paid Flow NB3 1K pools -> Gemini Web fallback only.
  for (const name of ['plus_1', 'plus_2']) {
    ledger.markExhausted({ profile: name, pool: 'flow:nb3_1k', reason: 'test_drain', nowMs: NOW });
  }
  const geminiOnly = router.selectCandidates({ model: 'nano-banana-3' }, NOW);
  assert.ok(geminiOnly.length > 0);
  assert.ok(geminiOnly.every((candidate) => candidate.platform === 'gemini_web'));

  // Drain every ready Gemini Web compute pool -> 429.
  for (const name of ['plus_1', 'plus_2', 'acct_free_1', 'default', 'free_2']) {
    ledger.markExhausted({ profile: name, pool: 'gemini:compute_5h', reason: 'test_drain', nowMs: NOW });
  }
  assert.throws(
    () => router.selectCandidates({ model: 'nano-banana-3' }, NOW),
    (err) => err instanceof MediaGatewayError && err.status === 429 && err.code === 'media_quota_exhausted'
  );
});

test('nano-banana-3-2k never selects Free profiles and falls back only to paid Gemini Web', (t) => {
  const { ledger } = makeLedger(t);
  syncSixProfileScenario(ledger);
  const router = makeRouter(ledger);

  const candidates = router.selectCandidates({ model: 'nano-banana-3-2k' }, NOW);
  assert.equal(candidates.length, 4, '2 paid Flow + 2 paid Gemini Web');
  assert.ok(candidates.every((candidate) => candidate.plan !== 'FREE'));
  assert.ok(candidates.every((candidate) => candidate.resolution === '2K'));
  assert.ok(
    !candidates.some((candidate) =>
      ['acct_free_1', 'default', 'free_2', 'pending_login'].includes(candidate.profile)
    )
  );
  assert.deepEqual(
    candidates.slice(0, 2).map((candidate) => candidate.platform),
    ['flow', 'flow']
  );
  assert.ok(candidates.slice(0, 2).every((candidate) => candidate.pool === 'flow:nb3_2k'));
  assert.ok(
    candidates.slice(2).every(
      (candidate) =>
        candidate.platform === 'gemini_web' &&
        candidate.pool === 'gemini:compute_5h' &&
        candidate.workerModel === 'gemini-web/nano-banana-3'
    )
  );

  for (const name of ['plus_1', 'plus_2']) {
    ledger.markExhausted({ profile: name, pool: 'flow:nb3_2k', reason: 'test_drain', nowMs: NOW });
  }
  const geminiOnly = router.selectCandidates({ model: 'nano-banana-3-2k' }, NOW);
  assert.equal(geminiOnly.length, 2);
  assert.ok(geminiOnly.every((candidate) => candidate.platform === 'gemini_web' && candidate.plan !== 'FREE'));

  for (const name of ['plus_1', 'plus_2']) {
    ledger.markExhausted({ profile: name, pool: 'gemini:compute_5h', reason: 'test_drain', nowMs: NOW });
  }
  assert.throws(
    () => router.selectCandidates({ model: 'nano-banana-3-2k' }, NOW),
    (err) => err instanceof MediaGatewayError && err.status === 429 && err.code === 'media_quota_exhausted'
  );
});

test('nano-banana-2.1 and nano-banana-2-lite share nb2_shared Free then paid and never cross to NB3 or Gemini Web', (t) => {
  const { ledger } = makeLedger(t);
  syncSixProfileScenario(ledger);
  const router = makeRouter(ledger);

  const candidates21 = router.selectCandidates({ model: 'nano-banana-2.1' }, NOW);
  assert.ok(candidates21.length > 0);
  assert.ok(
    candidates21.every(
      (candidate) => candidate.platform === 'flow' && candidate.pool === 'flow:nb2_shared'
    )
  );
  assert.ok(candidates21.slice(0, 3).every((candidate) => candidate.plan === 'FREE'));
  assert.ok(candidates21.slice(3).every((candidate) => candidate.plan !== 'FREE'));

  const candidatesLite = router.selectCandidates({ model: 'nano-banana-2-lite' }, NOW);
  assert.ok(candidatesLite.every((candidate) => candidate.pool === 'flow:nb2_shared'));
  assert.ok(candidatesLite.some((candidate) => candidate.workerModel === 'flow/nano-banana-2-lite'));

  for (const name of ['plus_1', 'plus_2', 'acct_free_1', 'default', 'free_2']) {
    ledger.markExhausted({ profile: name, pool: 'flow:nb2_shared', reason: 'test_drain', nowMs: NOW });
  }
  // NB3 pools and Gemini are still available, but explicit NB2.1 must not cross over.
  assert.throws(
    () => router.selectCandidates({ model: 'nano-banana-2.1' }, NOW),
    (err) => err instanceof MediaGatewayError && err.status === 429 && err.code === 'media_quota_exhausted'
  );
  assert.throws(
    () => router.selectCandidates({ model: 'nano-banana-2-lite' }, NOW),
    (err) => err instanceof MediaGatewayError && err.status === 429 && err.code === 'media_quota_exhausted'
  );
});

test('explicit platform pin flow/nano-banana-3 stays on Flow and returns 429 without crossing to Gemini Web', (t) => {
  const { ledger } = makeLedger(t);
  syncSixProfileScenario(ledger);
  const router = makeRouter(ledger);

  const candidates = router.selectCandidates({ model: 'flow/nano-banana-3' }, NOW);
  assert.equal(candidates.length, 5);
  assert.ok(
    candidates.every(
      (candidate) =>
        candidate.platform === 'flow' &&
        candidate.pool === 'flow:nb3_1k' &&
        candidate.workerModel === 'flow/nano-banana-3'
    )
  );

  for (const name of ['plus_1', 'plus_2', 'acct_free_1', 'default', 'free_2']) {
    ledger.markExhausted({ profile: name, pool: 'flow:nb3_1k', reason: 'test_drain', nowMs: NOW });
  }
  assert.throws(
    () => router.selectCandidates({ model: 'flow/nano-banana-3' }, NOW),
    (err) => err instanceof MediaGatewayError && err.status === 429 && err.code === 'media_quota_exhausted'
  );

  const geminiPinned = router.selectCandidates({ model: 'gemini-web/nano-banana-3' }, NOW);
  assert.ok(geminiPinned.length > 0);
  assert.ok(
    geminiPinned.every(
      (candidate) =>
        candidate.platform === 'gemini_web' && candidate.workerModel === 'gemini-web/nano-banana-3'
    )
  );
});

test('explicit profile override returns only that profile and fails with 409 needs_login / profile_locked', (t) => {
  const { ledger } = makeLedger(t);
  syncSixProfileScenario(ledger);
  const router = makeRouter(ledger);

  assert.throws(
    () => router.selectCandidates({ model: 'nano-banana-3', profile: 'pending_login' }, NOW),
    (err) => err instanceof MediaGatewayError && err.status === 409 && err.code === 'needs_login'
  );

  router.busyProfiles.add('acct_free_1');
  assert.throws(
    () => router.selectCandidates({ model: 'nano-banana-3', profile: 'acct_free_1' }, NOW),
    (err) => err instanceof MediaGatewayError && err.status === 409 && err.code === 'profile_locked'
  );
  router.busyProfiles.delete('acct_free_1');

  const single = router.selectCandidates({ model: 'nano-banana-3', profile: 'acct_free_1' }, NOW);
  assert.equal(single.length, 1);
  assert.equal(single[0].profile, 'acct_free_1');
  assert.equal(single[0].platform, 'flow');
  assert.equal(single[0].pool, 'flow:nb3_1k');

  assert.throws(
    () => router.selectCandidates({ model: 'nano-banana-3-2k', profile: 'acct_free_1' }, NOW),
    (err) => err instanceof MediaGatewayError && err.status === 400 && err.code === 'plan_ineligible'
  );

  assert.throws(
    () => router.selectCandidates({ model: 'nano-banana-3', profile: 'missing_profile' }, NOW),
    (err) => err instanceof MediaGatewayError && err.status === 404 && err.code === 'profile_not_found'
  );

  ledger.markExhausted({
    profile: 'acct_free_1',
    pool: 'flow:nb3_1k',
    resetsAt: new Date(NOW + 24 * HOUR).toISOString(),
    reason: 'test_drain',
    nowMs: NOW
  });
  assert.throws(
    () => router.selectCandidates({ model: 'flow/nano-banana-3', profile: 'acct_free_1' }, NOW),
    (err) => err instanceof MediaGatewayError && err.status === 429 && err.code === 'media_quota_exhausted'
  );
});

test('reactive self-healing marks a quota-banner pool exhausted and retries the next candidate transparently', async (t) => {
  const { ledger } = makeLedger(t);
  syncSixProfileScenario(ledger);
  const resetsAt = new Date(NOW + 3 * HOUR).toISOString();
  const calls = [];
  const worker = {
    async generate(payload) {
      calls.push(payload);
      if (calls.length === 1) {
        throw new MediaGatewayError('quota banner in UI', {
          status: 429,
          code: 'quota_exhausted',
          details: { resets_at: resetsAt }
        });
      }
      return { job_id: 'job_test_ok', data: [{ b64_json: 'placeholder' }] };
    }
  };
  const router = makeRouter(ledger, worker);

  const result = await router.generate({ model: 'image-auto', prompt: 'test prompt' }, NOW);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].profile, 'acct_free_1');
  assert.equal(calls[1].profile, 'default');
  assert.equal(calls[1].mode, 'Auto');
  assert.equal(calls[1].aspect_ratio, '1:1');
  assert.equal(calls[1].n, 1);
  assert.equal(calls[1].resolution, '1K');
  assert.equal(calls[1].plan, 'FREE');

  assert.equal(result.job_id, 'job_test_ok');
  assert.equal(result.routing.platform, 'flow');
  assert.equal(result.routing.profile, 'default');
  assert.equal(result.routing.pool, 'flow:nb3_1k');
  assert.equal(result.routing.attempts.length, 1);
  assert.equal(result.routing.attempts[0].profile, 'acct_free_1');
  assert.equal(result.routing.attempts[0].status, 429);

  const failedPool = ledger.getPoolState('acct_free_1', 'flow:nb3_1k', NOW);
  assert.equal(failedPool.remaining, 0);
  assert.equal(failedPool.available, false);
  assert.equal(failedPool.exhausted_until, resetsAt);
  const banner = ledger.state.events.find((event) => event.event === 'quota_banner');
  assert.ok(banner);
  assert.equal(banner.profile, 'acct_free_1');
  assert.equal(banner.pool, 'flow:nb3_1k');

  const successPool = ledger.getPoolState('default', 'flow:nb3_1k', NOW);
  assert.equal(successPool.used, 1);
  assert.equal(successPool.remaining, 19);
});

test('safety-filtered (422) and blocked paid action (403) do not deduct quota and do not retry another profile', async (t) => {
  const { ledger } = makeLedger(t);
  syncSixProfileScenario(ledger);

  let calls = 0;
  const safetyWorker = {
    async generate() {
      calls += 1;
      throw new MediaGatewayError('safety filtered', { status: 422, code: 'safety_filtered' });
    }
  };
  const safetyRouter = makeRouter(ledger, safetyWorker);
  await assert.rejects(
    () => safetyRouter.generate({ model: 'image-auto', prompt: 'blocked content' }, NOW),
    (err) => err instanceof MediaGatewayError && err.status === 422 && err.code === 'safety_filtered'
  );
  assert.equal(calls, 1);
  assert.equal(ledger.getPoolState('acct_free_1', 'flow:nb3_1k', NOW).used, 0);
  assert.equal(ledger.getPoolState('acct_free_1', 'flow:nb3_1k', NOW).remaining, 20);
  assert.equal(
    ledger.state.events.filter((event) => event.event === 'success').length,
    0
  );

  let blockedCalls = 0;
  const blockedWorker = {
    async generate() {
      blockedCalls += 1;
      throw new MediaGatewayError('blocked paid action', { status: 403, code: 'blocked_paid_action' });
    }
  };
  const blockedRouter = makeRouter(ledger, blockedWorker);
  await assert.rejects(
    () => blockedRouter.generate({ model: 'image-auto', prompt: 'try to buy' }, NOW),
    (err) => err instanceof MediaGatewayError && err.status === 403 && err.code === 'blocked_paid_action'
  );
  assert.equal(blockedCalls, 1);
  assert.equal(ledger.getPoolState('acct_free_1', 'flow:nb3_1k', NOW).used, 0);
  assert.equal(ledger.getPoolState('acct_free_1', 'flow:nb3_1k', NOW).available, true);
  assert.equal(
    ledger.state.events.filter((event) => event.event === 'success').length,
    0
  );
});

test('worker 401 and 409 on auto routing heal the ledger and continue; pinned profile surfaces them', async (t) => {
  const { ledger } = makeLedger(t);
  syncSixProfileScenario(ledger);

  const calls = [];
  const worker = {
    async generate(payload) {
      calls.push(payload.profile);
      if (calls.length === 1) {
        throw new MediaGatewayError('session expired', { status: 401, code: 'needs_login' });
      }
      if (calls.length === 2) {
        throw new MediaGatewayError('profile busy', { status: 409, code: 'profile_locked' });
      }
      return { job_id: 'job_test_after_heal' };
    }
  };
  const router = makeRouter(ledger, worker);
  const result = await router.generate({ model: 'image-auto', prompt: 'test' }, NOW);
  assert.equal(result.routing.profile, 'free_2');
  assert.equal(result.routing.attempts.length, 2);
  assert.equal(result.routing.attempts[0].error, 'needs_login');
  assert.equal(result.routing.attempts[1].error, 'profile_locked');
  assert.equal(ledger.getPoolState('acct_free_1', 'gemini:compute_5h', NOW).status, 'needs_login');
  assert.equal(ledger.state.profiles.acct_free_1.needs_login, true);

  // Pinned profile: a worker 401 becomes a 409 needs_login without switching profile.
  const { ledger: pinLedger } = makeLedger(t);
  syncSixProfileScenario(pinLedger);
  const pinnedWorker = {
    async generate() {
      throw new MediaGatewayError('session expired', { status: 401, code: 'needs_login' });
    }
  };
  const pinnedRouter = makeRouter(pinLedger, pinnedWorker);
  await assert.rejects(
    () => pinnedRouter.generate({ model: 'nano-banana-3', profile: 'acct_free_1', prompt: 'test' }, NOW),
    (err) => err instanceof MediaGatewayError && err.status === 409 && err.code === 'needs_login'
  );
});

test('createHttpWorkerClient rejects non-loopback URLs and exposes the worker methods', () => {
  assert.throws(() => createHttpWorkerClient({ baseUrl: 'http://example.com:3199' }), /loopback/);
  assert.throws(() => createHttpWorkerClient({ baseUrl: 'https://127.0.0.1:3199' }), /http/);
  assert.throws(() => createHttpWorkerClient({ baseUrl: 'not a url' }), /valid URL/);
  const client = createHttpWorkerClient({ baseUrl: 'http://127.0.0.1:3199', timeoutMs: 1000 });
  assert.equal(typeof client.health, 'function');
  assert.equal(typeof client.probe, 'function');
  assert.equal(typeof client.generate, 'function');
  assert.equal(typeof client.login, 'function');
});

test('worker client rejects health and generate with worker_unavailable when the loopback port is closed', async () => {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));

  const client = createHttpWorkerClient({ baseUrl: `http://127.0.0.1:${port}`, timeoutMs: 2000 });
  for (const call of [
    () => client.health(),
    () => client.generate({ model: 'flow/nano-banana-3', prompt: 'test' })
  ]) {
    await assert.rejects(
      call,
      (err) =>
        err instanceof MediaGatewayError && err.status === 502 && err.code === 'worker_unavailable'
    );
  }
});

test('constructing the media router and worker client performs zero worker calls until a job is requested', async (t) => {
  const { ledger } = makeLedger(t);
  syncSixProfileScenario(ledger);

  const calls = [];
  const countingClient = {
    health: async () => {
      calls.push('health');
      return { ok: true };
    },
    probe: async () => {
      calls.push('probe');
      return {};
    },
    generate: async () => {
      calls.push('generate');
      return { job_id: 'job_test_lazy', data: [] };
    },
    generateVideo: async () => {
      calls.push('generateVideo');
      return { job_id: 'vid_test_lazy' };
    },
    login: async () => {
      calls.push('login');
      return {};
    }
  };

  const router = new MediaRouter({ ledger, workerClient: countingClient });
  const httpClient = createHttpWorkerClient({ baseUrl: 'http://127.0.0.1:3199', timeoutMs: 1000 });
  assert.equal(typeof httpClient.generate, 'function');
  assert.deepEqual(calls, [], 'constructing the router and client must not call the worker');

  const result = await router.generate({ model: 'flow/nano-banana-3', prompt: 'test' }, NOW);
  assert.equal(result.job_id, 'job_test_lazy');
  assert.deepEqual(calls, ['generate'], 'only a requested media job calls the worker');
});

test('syncProbeResults reads nested flow.credits and flow.reset_info from media_quota_probe.py shape', (t) => {
  const { ledger } = makeLedger(t);
  ledger.syncProbeResults(
    {
      profile: 'acct_free_1',
      plan: 'Free',
      status: 'ok',
      flow: {
        credits: 50,
        reset_info: { resets_at: new Date(NOW + 24 * HOUR).toISOString(), label: 'daily' }
      },
      gemini_web: {
        compute_5h: { status: 'available' },
        weekly: { status: 'available' }
      }
    },
    NOW
  );

  const summary = ledger.getQuotaSummary(NOW);
  assert.equal(summary.profiles.acct_free_1.flow_credits, 50);
  assert.deepEqual(summary.profiles.acct_free_1.flow_reset_info, {
    resets_at: new Date(NOW + 24 * HOUR).toISOString(),
    label: 'daily'
  });
  assert.equal(summary.profiles.acct_free_1.plan, 'FREE');
});

test('createHttpWorkerClient sends GET /probe?profile= and POST /login with timeout_sec', async (t) => {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const client = createHttpWorkerClient({ baseUrl: `http://127.0.0.1:${port}`, timeoutMs: 2000 });

  await client.probe('acct_free_1');
  await client.login('acct_free_1', 30);

  assert.equal(requests.length, 2);
  assert.equal(requests[0].method, 'GET');
  assert.equal(requests[0].url, '/probe?profile=acct_free_1');
  assert.equal(requests[1].method, 'POST');
  assert.equal(requests[1].url, '/login');
  assert.deepEqual(requests[1].body, { profile: 'acct_free_1', timeout_sec: 30 });
});

test('syncProbeResults tracks Antigravity quota: 74% eligible, 25% low_quota, 0% exhausted', (t) => {
  const { ledger } = makeLedger(t);

  ledger.syncProbeResults(
    {
      antigravity: {
        platform: 'antigravity',
        status: 'available',
        remaining_fraction: 0.74,
        remaining_pct: 74,
        resets_at: new Date(NOW + 2 * 24 * HOUR).toISOString(),
        checked_at: new Date(NOW).toISOString()
      }
    },
    NOW
  );
  let ag = ledger.getAntigravityState(NOW);
  assert.equal(ag.status, 'available');
  assert.equal(ag.eligible, true);
  assert.equal(ag.remaining_pct, 74);
  assert.equal(ag.min_threshold_pct, 25);

  ledger.syncProbeResults(
    {
      results: [],
      antigravity: {
        platform: 'antigravity',
        status: 'low_quota',
        remaining_fraction: 0.25,
        remaining_pct: 25,
        resets_at: new Date(NOW + 2 * 24 * HOUR).toISOString()
      }
    },
    NOW
  );
  ag = ledger.getAntigravityState(NOW);
  assert.equal(ag.status, 'low_quota');
  assert.equal(ag.eligible, false);

  ledger.syncProbeResults(
    [{ platform: 'antigravity', status: 'exhausted', remaining_fraction: 0, remaining_pct: 0 }],
    NOW
  );
  ag = ledger.getAntigravityState(NOW);
  assert.equal(ag.status, 'exhausted');
  assert.equal(ag.eligible, false);
  assert.equal(ledger.getQuotaSummary(NOW).platforms.antigravity.status, 'exhausted');
});

test('image-auto falls back to Antigravity after Flow and Gemini Web are exhausted, only above 25%', (t) => {
  const { ledger } = makeLedger(t);
  syncSixProfileScenario(ledger);
  const router = makeRouter(ledger);

  for (const name of ['plus_1', 'plus_2', 'acct_free_1', 'default', 'free_2']) {
    ledger.markExhausted({ profile: name, pool: 'flow:nb3_1k', reason: 'test_drain', nowMs: NOW });
    ledger.markExhausted({ profile: name, pool: 'gemini:compute_5h', reason: 'test_drain', nowMs: NOW });
  }

  ledger.syncProbeResults(
    { antigravity: { platform: 'antigravity', status: 'available', remaining_fraction: 0.74, remaining_pct: 74 } },
    NOW
  );
  const candidates = router.selectCandidates({ model: 'image-auto' }, NOW);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].platform, 'antigravity');
  assert.equal(candidates[0].profile, 'antigravity');
  assert.equal(candidates[0].workerModel, 'antigravity/nano-banana-pro');
  assert.equal(candidates[0].pool, 'antigravity:weekly');
  assert.equal(candidates[0].resolution, '1K');

  ledger.syncProbeResults(
    { antigravity: { platform: 'antigravity', status: 'low_quota', remaining_fraction: 0.25, remaining_pct: 25 } },
    NOW
  );
  assert.throws(
    () => router.selectCandidates({ model: 'image-auto' }, NOW),
    (err) => err instanceof MediaGatewayError && err.status === 429 && err.code === 'media_quota_exhausted'
  );
});

test('explicit antigravity/nano-banana-pro stays on Antigravity and returns 429 when ineligible even if Flow has quota', async (t) => {
  const { ledger } = makeLedger(t);
  syncSixProfileScenario(ledger);
  const router = makeRouter(ledger);

  // Antigravity is not_configured while Flow still has quota: must return 429, never cross platforms.
  assert.throws(
    () => router.selectCandidates({ model: 'antigravity/nano-banana-pro' }, NOW),
    (err) => err instanceof MediaGatewayError && err.status === 429 && err.code === 'media_quota_exhausted'
  );

  ledger.syncProbeResults(
    { antigravity: { platform: 'antigravity', status: 'available', remaining_fraction: 0.74, remaining_pct: 74 } },
    NOW
  );
  const candidates = router.selectCandidates({ model: 'antigravity/nano-banana-pro' }, NOW);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].platform, 'antigravity');
  assert.equal(candidates[0].pool, 'antigravity:weekly');

  const calls = [];
  const worker = {
    async generate(payload) {
      calls.push(payload);
      if (calls.length === 1) {
        throw new MediaGatewayError('quota exhausted', { status: 429, code: 'quota_exhausted' });
      }
      return { job_id: 'job_ag_ok' };
    }
  };
  const agRouter = makeRouter(ledger, worker);
  await assert.rejects(
    () => agRouter.generate({ model: 'antigravity/nano-banana-pro', prompt: 'test prompt' }, NOW),
    (err) => err instanceof MediaGatewayError && err.status === 429 && err.code === 'media_quota_exhausted'
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].platform, 'antigravity');
  assert.equal(calls[0].profile, 'antigravity');
  assert.equal(calls[0].model, 'antigravity/nano-banana-pro');
  assert.equal(calls[0].resolution, '1K');
  assert.equal(ledger.getAntigravityState(NOW).status, 'exhausted');

  // Fresh probe with >25% clears the exhaustion and succeeds.
  ledger.syncProbeResults(
    { antigravity: { platform: 'antigravity', status: 'available', remaining_fraction: 0.74, remaining_pct: 74 } },
    NOW
  );
  const result = await agRouter.generate({ model: 'antigravity/nano-banana-pro', prompt: 'test prompt' }, NOW);
  assert.equal(result.job_id, 'job_ag_ok');
  assert.equal(result.routing.platform, 'antigravity');
  assert.equal(result.routing.pool, 'antigravity:weekly');
  assert.equal(result.routing.model, 'antigravity/nano-banana-pro');
});

test('estimateVideoCredits rates Flow video models by resolution, duration, and plan', () => {
  assert.ok(VIDEO_MODELS.has('flow/omni-flash-1.2'));
  assert.ok(VIDEO_MODELS.has('flow/veo-3.1-lite'));

  assert.equal(estimateVideoCredits({ model: 'flow/omni-flash-1.2', plan: 'FREE', duration: 5, resolution: '360p' }), 5);
  assert.equal(estimateVideoCredits({ model: 'flow/omni-flash-1.2', plan: 'AI_ULTRA', duration: 10, resolution: '360p' }), 10);
  assert.equal(estimateVideoCredits({ model: 'flow/omni-flash-1.2', plan: 'AI_PLUS', duration: 15, resolution: '360p' }), 15);
  assert.equal(estimateVideoCredits({ model: 'flow/omni-flash-1.2', plan: 'FREE', duration: 5, resolution: '720p' }), 15);
  assert.equal(estimateVideoCredits({ model: 'flow/omni-flash-1.2', plan: 'AI_PRO', duration: 10, resolution: '720p' }), 30);

  assert.throws(
    () => estimateVideoCredits({ model: 'flow/omni-flash-1.2', plan: 'FREE', duration: 11, resolution: '360p' }),
    (err) => err instanceof MediaGatewayError && err.status === 400 && err.code === 'plan_ineligible'
  );
  assert.throws(
    () => estimateVideoCredits({ model: 'flow/omni-flash-1.2', plan: 'AI_ULTRA', duration: 11, resolution: '720p' }),
    (err) => err instanceof MediaGatewayError && err.status === 400 && err.code === 'invalid_request_error'
  );
  assert.throws(
    () => estimateVideoCredits({ model: 'flow/omni-flash-1.2', plan: 'AI_ULTRA', duration: 2, resolution: '360p' }),
    (err) => err instanceof MediaGatewayError && err.status === 400 && err.code === 'invalid_request_error'
  );
  assert.throws(
    () => estimateVideoCredits({ model: 'flow/omni-flash-1.2', plan: 'AI_ULTRA', duration: 5.5, resolution: '360p' }),
    (err) => err instanceof MediaGatewayError && err.status === 400 && err.code === 'invalid_request_error'
  );
  assert.throws(
    () => estimateVideoCredits({ model: 'flow/omni-flash-1.2', plan: 'AI_ULTRA', duration: 5, resolution: '1080p' }),
    (err) => err instanceof MediaGatewayError && err.status === 400 && err.code === 'invalid_request_error'
  );

  assert.equal(estimateVideoCredits({ model: 'flow/veo-3.1-lite', plan: 'AI_PLUS', duration: 4, resolution: '720p' }), 10);
  assert.equal(estimateVideoCredits({ model: 'flow/veo-3.1-lite', plan: 'AI_PLUS', duration: 6, resolution: '720p' }), 10);
  assert.equal(estimateVideoCredits({ model: 'flow/veo-3.1-lite', plan: 'FREE', duration: 8, resolution: '720p' }), 10);
  assert.equal(estimateVideoCredits({ model: 'flow/veo-3.1-lite', plan: 'AI_ULTRA', duration: 8, resolution: '720p' }), 5);
  assert.throws(
    () => estimateVideoCredits({ model: 'flow/veo-3.1-lite', plan: 'AI_ULTRA', duration: 5, resolution: '720p' }),
    (err) => err instanceof MediaGatewayError && err.status === 400 && err.code === 'invalid_request_error'
  );
  assert.throws(
    () => estimateVideoCredits({ model: 'flow/veo-3.1-lite', plan: 'AI_ULTRA', duration: 4, resolution: '360p' }),
    (err) => err instanceof MediaGatewayError && err.status === 400 && err.code === 'invalid_request_error'
  );
  assert.throws(
    () => estimateVideoCredits({ model: 'not-a-video-model', plan: 'AI_ULTRA', duration: 4, resolution: '720p' }),
    (err) => err instanceof MediaGatewayError && err.status === 400 && err.code === 'invalid_request_error'
  );
});

test('recordVideoSuccess deducts only flow_credits and leaves still-image pools untouched', (t) => {
  const { ledger } = makeLedger(t);
  syncSixProfileScenario(ledger);
  const before = {
    nb3_1k: ledger.getPoolState('plus_1', 'flow:nb3_1k', NOW),
    nb3_2k: ledger.getPoolState('plus_1', 'flow:nb3_2k', NOW),
    nb2_shared: ledger.getPoolState('plus_1', 'flow:nb2_shared', NOW)
  };

  const rec = ledger.recordVideoSuccess({ profile: 'plus_1', creditsSpent: 15, now: NOW });
  assert.deepEqual(rec, {
    profile: 'plus_1',
    pool: 'flow:video_credits',
    credits_spent: 15,
    credits_remaining: 235
  });
  assert.equal(ledger.getQuotaSummary(NOW).profiles.plus_1.flow_credits, 235);

  const event = ledger.state.events[ledger.state.events.length - 1];
  assert.equal(event.pool, 'flow:video_credits');
  assert.equal(event.event, 'success');
  assert.equal(event.count, 1);
  assert.equal(event.credits_spent, 15);

  assert.deepEqual(ledger.getPoolState('plus_1', 'flow:nb3_1k', NOW), before.nb3_1k);
  assert.deepEqual(ledger.getPoolState('plus_1', 'flow:nb3_2k', NOW), before.nb3_2k);
  assert.deepEqual(ledger.getPoolState('plus_1', 'flow:nb2_shared', NOW), before.nb2_shared);

  const drained = ledger.recordVideoSuccess({ profile: 'acct_free_1', creditsSpent: 100, now: NOW });
  assert.equal(drained.credits_remaining, 0);
  const missing = ledger.recordVideoSuccess({ profile: 'brand_new', creditsSpent: 5, now: NOW });
  assert.equal(missing.credits_remaining, null);
});

test('getModelsCatalog includes Flow video models with summed ready video credits', (t) => {
  const { ledger } = makeLedger(t);
  syncSixProfileScenario(ledger);

  const catalog = ledger.getModelsCatalog(NOW);
  const omni = catalog.data.find((model) => model.id === 'flow/omni-flash-1.2');
  const veo = catalog.data.find((model) => model.id === 'flow/veo-3.1-lite');

  assert.ok(omni);
  assert.equal(omni.type, 'video');
  assert.equal(omni.platform, 'flow');
  assert.deepEqual(omni.resolutions, ['360p', '720p']);
  assert.equal(omni.remaining_capacity.unit, 'flow_credits');
  assert.equal(omni.remaining_capacity.total_credits, 622);
  assert.deepEqual(omni.duration_sec, { min: 3, max_free: 10, max_paid_360p: 15, max_720p: 10 });

  assert.ok(veo);
  assert.equal(veo.type, 'video');
  assert.deepEqual(veo.duration_sec, [4, 6, 8]);
  assert.equal(veo.remaining_capacity.total_credits, 622);
  assert.deepEqual(veo.remaining_capacity.credit_cost, { default: 10, AI_ULTRA: 5 });
});

test('planVideoCandidates drains Free video credits first, skips insufficient pools, and finishes one account before the next', (t) => {
  const { ledger } = makeLedger(t);
  syncSixProfileScenario(ledger);
  const router = makeRouter(ledger);

  const candidates = router.planVideoCandidates(
    { model: 'flow/omni-flash-1.2', resolution: '360p', duration: 10 },
    NOW
  );
  assert.deepEqual(
    candidates.map((candidate) => candidate.profile),
    ['acct_free_1', 'default', 'free_2', 'plus_2', 'plus_1']
  );
  assert.ok(candidates.slice(0, 3).every((candidate) => candidate.plan === 'FREE'));
  assert.ok(candidates.every((candidate) => candidate.estimated_credits === 10));
  assert.ok(candidates.every((candidate) => candidate.pool === 'flow:video_credits'));

  ledger.state.profiles.default.flow_credits = 8;
  const afterSkip = router.planVideoCandidates(
    { model: 'flow/omni-flash-1.2', resolution: '360p', duration: 10 },
    NOW
  );
  assert.ok(!afterSkip.some((candidate) => candidate.profile === 'default'));
  assert.equal(afterSkip[0].profile, 'acct_free_1');

  const pinned = router.planVideoCandidates(
    { model: 'flow/omni-flash-1.2', resolution: '360p', duration: 10, profile: 'plus_1' },
    NOW
  );
  assert.equal(pinned.length, 1);
  assert.equal(pinned[0].profile, 'plus_1');
  assert.equal(pinned[0].available_credits, 250);

  assert.throws(
    () => router.planVideoCandidates({ model: 'flow/omni-flash-1.2', aspect_ratio: '4:3' }, NOW),
    (err) => err instanceof MediaGatewayError && err.status === 400 && err.code === 'invalid_request_error'
  );
  assert.throws(
    () => router.planVideoCandidates({ model: 'flow/omni-flash-1.2', profile: 'pending_login' }, NOW),
    (err) => err instanceof MediaGatewayError && err.status === 409 && err.code === 'needs_login'
  );
  assert.throws(
    () => router.planVideoCandidates({ model: 'flow/omni-flash-1.2', resolution: '360p', duration: 10, profile: 'default' }, NOW),
    (err) => err instanceof MediaGatewayError && err.status === 429 && err.code === 'media_quota_exhausted'
  );
});

test('generateVideo deducts credits on success and retries the next candidate on 429', async (t) => {
  const { ledger } = makeLedger(t);
  syncSixProfileScenario(ledger);

  const calls = [];
  const worker = {
    async generateVideo(payload) {
      calls.push(payload);
      if (calls.length === 1) {
        throw new MediaGatewayError('quota exhausted', { status: 429, code: 'quota_exhausted' });
      }
      return { job_id: 'vid_test_ok', credits_spent: 10 };
    }
  };
  const router = makeRouter(ledger, worker);
  const result = await router.generateVideo(
    { model: 'flow/omni-flash-1.2', aspect_ratio: '16:9', resolution: '360p', duration: 10, prompt: 'test video' },
    NOW
  );

  assert.equal(calls.length, 2);
  assert.equal(calls[0].profile, 'acct_free_1');
  assert.equal(calls[1].profile, 'default');
  assert.equal(calls[1].available_credits, 50);
  assert.equal(calls[1].model, 'flow/omni-flash-1.2');
  assert.equal(calls[1].duration, 10);
  assert.equal(result.job_id, 'vid_test_ok');
  assert.equal(result.routing.profile, 'default');
  assert.equal(result.routing.pool, 'flow:video_credits');
  assert.equal(result.routing.credits_spent, 10);
  assert.equal(result.routing.credits_remaining, 40);

  const summary = ledger.getQuotaSummary(NOW);
  assert.equal(summary.profiles.acct_free_1.flow_credits, 50);
  assert.equal(summary.profiles.default.flow_credits, 40);
  assert.equal(summary.profiles['plus_1'].flow_credits, 250);

  // Worker response without credits_spent falls back to estimated credits.
  const fallbackCalls = [];
  const fallbackWorker = {
    async generateVideo(payload) {
      fallbackCalls.push(payload);
      return { job_id: 'vid_test_fallback' };
    }
  };
  const fallbackRouter = makeRouter(ledger, fallbackWorker);
  const fallback = await fallbackRouter.generateVideo(
    { model: 'flow/omni-flash-1.2', resolution: '720p', duration: 5 },
    NOW
  );
  assert.equal(fallbackCalls.length, 1);
  assert.equal(fallbackCalls[0].profile, 'default'); // already started on, so used up first
  assert.equal(fallback.routing.credits_spent, 15);
  assert.equal(fallback.routing.credits_remaining, 25);
});

test('generateVideo never retries or deducts credits on 403 blocked_paid_action or 422 safety_filtered', async (t) => {
  const { ledger } = makeLedger(t);
  syncSixProfileScenario(ledger);

  for (const failure of [
    { status: 403, code: 'blocked_paid_action' },
    { status: 422, code: 'safety_filtered' }
  ]) {
    let calls = 0;
    const worker = {
      async generateVideo() {
        calls += 1;
        throw new MediaGatewayError('blocked', failure);
      }
    };
    const router = makeRouter(ledger, worker);
    await assert.rejects(
      () =>
        router.generateVideo(
          { model: 'flow/omni-flash-1.2', resolution: '360p', duration: 5, prompt: 'test' },
          NOW
        ),
      (err) => err instanceof MediaGatewayError && err.status === failure.status && err.code === failure.code
    );
    assert.equal(calls, 1);
    assert.equal(ledger.getQuotaSummary(NOW).profiles.acct_free_1.flow_credits, 50);
    assert.equal(ledgerstateVideoSuccessCount(ledger), 0);
  }
});

test('generateVideo makes one video at a time across all accounts', async (t) => {
  const { ledger } = makeLedger(t);
  syncSixProfileScenario(ledger);
  let running = 0;
  const log = [];
  const router = makeRouter(ledger, {
    async generateVideo({ profile }) {
      running += 1;
      log.push(`${profile} running ${running}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      if (profile === 'acct_free_1') throw new MediaGatewayError('drift', { status: 502 });
      return {};
    }
  });
  const job = { model: 'flow/veo-3.1-lite', duration: 8, prompt: 'test' };
  await Promise.allSettled(
    ['acct_free_1', 'default'].map((profile) =>
      router.generateVideo({ ...job, profile }, undefined, () => log.push(`${profile} starts`))
    )
  );
  // The second one waits, and still runs after the first one failed.
  assert.deepEqual(log, [
    'acct_free_1 starts',
    'acct_free_1 running 1',
    'default starts',
    'default running 1'
  ]);
});

test('images finish one account before the next, and skip one with too few left', async (t) => {
  const { ledger } = makeLedger(t);
  syncSixProfileScenario(ledger);
  const router = makeRouter(ledger, { generate: async () => ({}) });
  const make = async (n) =>
    (await router.generate({ model: 'image-auto', prompt: 'test', n }, NOW)).routing.profile;

  const used = [];
  for (let i = 0; i < 21; i += 1) used.push(await make(1)); // a Free account makes 20 a day
  assert.deepEqual(new Set(used.slice(0, 20)), new Set(['acct_free_1']));
  assert.equal(used[20], 'default');

  for (let i = 0; i < 4; i += 1) await make(4); // default: 17 used, 3 left
  assert.equal(await make(4), 'free_2');
  assert.equal(await make(1), 'default', 'the started account is still finished first');

  const gemini = () => router.selectCandidates({ model: 'gemini-web/nano-banana-3' }, NOW)[0].profile;
  assert.equal(gemini(), gemini(), 'Gemini Web stays on one account too');
});

test('images and videos share one Flow queue across all accounts; Gemini Web does not wait for it', async (t) => {
  const { ledger } = makeLedger(t);
  syncSixProfileScenario(ledger);
  let running = 0;
  const log = [];
  const work = (kind) => async ({ platform }) => {
    if (platform === 'gemini_web') {
      log.push('gemini');
      return {};
    }
    running += 1;
    log.push(`${kind} running ${running}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
    running -= 1;
    if (kind === 'video') throw new MediaGatewayError('drift', { status: 502 });
    return {};
  };
  const router = makeRouter(ledger, { generate: work('image'), generateVideo: work('video') });
  await Promise.allSettled([
    router.generate({ model: 'image-auto', prompt: 'test' }),
    router.generateVideo({ model: 'flow/veo-3.1-lite', duration: 8, prompt: 'test' }),
    router.generate({ model: 'flow/nano-banana-2.1', prompt: 'test' }),
    router.generate({ model: 'gemini-web/nano-banana-3', prompt: 'test' })
  ]);
  assert.deepEqual(log, ['gemini', 'image running 1', 'video running 1', 'image running 1']);
});

test('generateVideo pauses video after an unusual activity refusal and never moves to another account', async (t) => {
  const { ledger } = makeLedger(t);
  syncSixProfileScenario(ledger);
  const calls = [];
  const worker = {
    async generateVideo(payload) {
      calls.push(payload.profile);
      throw new MediaGatewayError('refused', {
        status: 503,
        code: 'unusual_activity',
        details: { google_code: 'PUBLIC_ERROR_UNUSUAL_ACTIVITY' }
      });
    }
  };
  const router = makeRouter(ledger, worker);
  const job = { model: 'flow/veo-3.1-lite', duration: 8, prompt: 'test' };

  // The second job is already queued behind the first when the refusal arrives.
  const results = await Promise.allSettled([router.generateVideo(job), router.generateVideo(job)]);
  assert.deepEqual(results.map((r) => r.reason.code), ['unusual_activity', 'video_on_hold']);
  assert.deepEqual(calls, ['acct_free_1']);

  assert.throws(() => router.planVideoCandidates(job), { code: 'video_on_hold', status: 503 });
  assert.throws(() => router.planVideoCandidates({ ...job, profile: 'acct_free_1' }), { code: 'video_on_hold' });
  assert.throws(() => router.planVideoCandidates({ ...job, profile: 'default' }), { code: 'video_on_hold' });

  const reloaded = new MediaQuotaLedger({ filePath: ledger.filePath });
  assert.equal(reloaded.getQuotaSummary().profiles.acct_free_1.video_hold.reason, 'PUBLIC_ERROR_UNUSUAL_ACTIVITY');
  assert.equal(reloaded.getVideoHold(null, Date.now() + 25 * 60 * 60 * 1000), null);
});

test('generateVideo stores the real Flow balance the worker read, on success and on failure', async (t) => {
  const { ledger } = makeLedger(t);
  syncSixProfileScenario(ledger);
  const job = { model: 'flow/veo-3.1-lite', duration: 8, prompt: 'test', profile: 'acct_free_1' };

  const ok = await makeRouter(ledger, {
    generateVideo: async () => ({ credits_spent: 10, flow_credits: 20 })
  }).generateVideo(job);
  assert.equal(ok.routing.credits_remaining, 20);
  assert.equal(ledger.getQuotaSummary().profiles.acct_free_1.flow_credits, 20);

  const empty = makeRouter(ledger, {
    async generateVideo() {
      throw new MediaGatewayError('no credits', { status: 429, code: 'quota_exhausted', details: { flow_credits: 0 } });
    }
  });
  await assert.rejects(() => empty.generateVideo(job), { status: 429 });
  assert.equal(ledger.getQuotaSummary().profiles.acct_free_1.flow_credits, 0);
});

function ledgerstateVideoSuccessCount(ledger) {
  return ledger.state.events.filter(
    (event) => event.pool === 'flow:video_credits' && event.event === 'success'
  ).length;
}

test('Flow image unusual_activity pauses Flow for 24 hours across images, video, and other accounts', async (t) => {
  const { ledger } = makeLedger(t);
  syncSixProfileScenario(ledger);
  const calls = [];
  const worker = {
    async generate(payload) {
      calls.push(payload.profile);
      throw new MediaGatewayError('refused', {
        status: 503,
        code: 'unusual_activity',
        details: { google_code: 'PUBLIC_ERROR_UNUSUAL_ACTIVITY' }
      });
    }
  };
  const router = makeRouter(ledger, worker);

  await assert.rejects(
    () => router.generate({ model: 'flow/nano-banana-2.1', prompt: 'test' }, NOW),
    (err) => err instanceof MediaGatewayError && err.code === 'unusual_activity'
  );
  assert.deepEqual(calls, ['acct_free_1']);

  await assert.rejects(
    () => router.generate({ model: 'flow/nano-banana-2.1', prompt: 'test' }, NOW),
    (err) => err instanceof MediaGatewayError && err.status === 503 && err.code === 'flow_on_hold'
  );
  assert.deepEqual(calls, ['acct_free_1']);

  assert.throws(
    () => router.planVideoCandidates({ model: 'flow/veo-3.1-lite', duration: 8, prompt: 'test' }, NOW),
    (err) => err instanceof MediaGatewayError && err.code === 'video_on_hold'
  );

  const later = NOW + 25 * HOUR;
  assert.equal(ledger.getFlowHold(null, later), null);
  assert.ok(router.selectCandidates({ model: 'flow/nano-banana-2.1' }, later).length > 0);
});

test('image-auto skips Flow and routes to Gemini Web while Flow is on hold', async (t) => {
  const { ledger } = makeLedger(t);
  syncSixProfileScenario(ledger);
  ledger.holdFlow({ profile: 'acct_free_1', reason: 'test_hold', nowMs: NOW });
  const calls = [];
  const worker = {
    async generate(payload) {
      calls.push(payload);
      return { job_id: 'job_test_gemini' };
    }
  };
  const router = makeRouter(ledger, worker);

  const result = await router.generate({ model: 'image-auto', prompt: 'test' }, NOW);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].platform, 'gemini_web');
  assert.equal(result.routing.platform, 'gemini_web');
});

test('syncProbeResults unusual_activity sets flow_hold for 24 hours without needing login', (t) => {
  const { ledger } = makeLedger(t);
  ledger.syncProbeResults(
    [{ profile: 'plus_1', plan: 'AI Plus', status: 'unusual_activity', error: 'PUBLIC_ERROR_UNUSUAL_ACTIVITY' }],
    NOW
  );
  const summary = ledger.getQuotaSummary(NOW);
  const p = summary.profiles.plus_1;
  assert.equal(p.needs_login, false);
  assert.equal(p.flow_hold.reason, 'PUBLIC_ERROR_UNUSUAL_ACTIVITY');
  assert.equal(p.flow_hold.until, new Date(NOW + 24 * HOUR).toISOString());
  assert.equal(ledger.getFlowHold('plus_1', NOW + 23 * HOUR) !== null, true);
  assert.equal(ledger.getFlowHold('plus_1', NOW + 25 * HOUR), null);
});
