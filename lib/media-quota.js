'use strict';

/**
 * Hybrid quota ledger for Media Gateway (Phase 1B).
 *
 * Combines worker-scraped UI state with local rolling-window usage. Flow
 * still-image pools use a 24-hour rolling window from the first successful
 * generation; Gemini Web compute uses a 5-hour status from Settings > Usage.
 * UI state wins when it reports exhaustion or a missing login.
 */

const fs = require('fs');
const path = require('path');
const { statePath } = require('./statedir');

const PLAN_TIERS = Object.freeze({
  FREE: 0,
  AI_PLUS: 1,
  AI_PRO: 2,
  AI_ULTRA: 3
});

const PLAN_FLOW_POOL_LIMITS = Object.freeze({
  FREE: Object.freeze({
    'flow:nb3_1k': 20,
    'flow:nb3_2k': 0,
    'flow:nb2_shared': 400,
    'flow:upscale_2k': 200
  }),
  AI_PLUS: Object.freeze({
    'flow:nb3_1k': 150,
    'flow:nb3_2k': 75,
    'flow:nb2_shared': 1000,
    'flow:upscale_2k': 500
  }),
  AI_PRO: Object.freeze({
    'flow:nb3_1k': 150,
    'flow:nb3_2k': 75,
    'flow:nb2_shared': 1000,
    'flow:upscale_2k': 500
  }),
  AI_ULTRA: Object.freeze({
    'flow:nb3_1k': 600,
    'flow:nb3_2k': 300,
    'flow:nb2_shared': 1000,
    'flow:upscale_2k': 500
  })
});

const GEMINI_PLAN_SPECS = Object.freeze({
  FREE: Object.freeze({ download_resolution: '1K', batch_limit: 4 }),
  AI_PLUS: Object.freeze({ download_resolution: '2K', batch_limit: 4 }),
  AI_PRO: Object.freeze({ download_resolution: '2K', batch_limit: 10 }),
  AI_ULTRA: Object.freeze({ download_resolution: '2K', batch_limit: 10 })
});

const FLOW_POOLS = Object.freeze([
  'flow:nb3_1k',
  'flow:nb3_2k',
  'flow:nb2_shared',
  'flow:upscale_2k'
]);

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const FIVE_HOURS_MS = 5 * HOUR_MS;
const MAX_EVENTS = 200;
const ALL_PLANS = Object.freeze(['FREE', 'AI_PLUS', 'AI_PRO', 'AI_ULTRA']);
const ANTIGRAVITY_MIN_FRACTION = 0.25;

function normalizePlan(raw) {
  if (raw == null) return 'UNKNOWN';
  const s = String(raw).trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (!s) return 'UNKNOWN';
  const bare = s.replace(/^AI_/, '');
  if (s === 'FREE' || bare === 'FREE') return 'FREE';
  if (s === 'AI_PLUS' || bare === 'PLUS') return 'AI_PLUS';
  if (s === 'AI_PRO' || bare === 'PRO') return 'AI_PRO';
  if (s === 'AI_ULTRA' || bare === 'ULTRA') return 'AI_ULTRA';
  return 'UNKNOWN';
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function parseMs(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

function freshAntigravity() {
  return {
    status: 'not_configured',
    eligible: false,
    remaining_fraction: null,
    remaining_pct: null,
    resets_at: null,
    exhausted_until: null,
    min_threshold_pct: 25,
    checked_at: null
  };
}

function ensureAntigravityShape(raw) {
  const base = freshAntigravity();
  if (!raw || typeof raw !== 'object') return base;
  return { ...base, ...raw };
}

function freshPool(limit) {
  return {
    used: 0,
    limit: limit == null ? null : limit,
    remaining: limit == null ? null : limit,
    first_success_at: null,
    resets_at: null,
    exhausted_until: null
  };
}

function freshProfile() {
  const pools = {};
  for (const pool of FLOW_POOLS) pools[pool] = freshPool(null);
  return {
    plan: 'UNKNOWN',
    needs_login: false,
    flow_credits: null,
    flow_reset_info: null,
    video_hold: null,
    flow_hold: null,
    pools,
    gemini_web: {
      compute_5h: { status: 'unknown', resets_at: null, exhausted_until: null },
      weekly: { status: 'unknown', resets_at: null },
      download_resolution: null,
      batch_limit: null,
      checked_at: null
    },
    antigravity: { status: 'not_configured' }
  };
}

function ensureProfileShape(p) {
  if (!p || typeof p !== 'object') return freshProfile();
  if (!p.pools || typeof p.pools !== 'object') p.pools = {};
  for (const pool of FLOW_POOLS) {
    const existing = p.pools[pool];
    if (!existing || typeof existing !== 'object') {
      p.pools[pool] = freshPool(null);
    } else {
      if (existing.used == null) existing.used = 0;
      if (existing.limit === undefined) existing.limit = null;
      if (existing.remaining === undefined) existing.remaining = existing.limit == null ? null : existing.limit;
      if (existing.first_success_at === undefined) existing.first_success_at = null;
      if (existing.resets_at === undefined) existing.resets_at = null;
      if (existing.exhausted_until === undefined) existing.exhausted_until = null;
    }
  }
  if (!p.gemini_web || typeof p.gemini_web !== 'object') {
    p.gemini_web = freshProfile().gemini_web;
  } else {
    if (!p.gemini_web.compute_5h || typeof p.gemini_web.compute_5h !== 'object') {
      p.gemini_web.compute_5h = { status: 'unknown', resets_at: null, exhausted_until: null };
    } else {
      if (p.gemini_web.compute_5h.status == null) p.gemini_web.compute_5h.status = 'unknown';
      if (p.gemini_web.compute_5h.resets_at === undefined) p.gemini_web.compute_5h.resets_at = null;
      if (p.gemini_web.compute_5h.exhausted_until === undefined) p.gemini_web.compute_5h.exhausted_until = null;
    }
    if (!p.gemini_web.weekly || typeof p.gemini_web.weekly !== 'object') {
      p.gemini_web.weekly = { status: 'unknown', resets_at: null };
    } else {
      if (p.gemini_web.weekly.status == null) p.gemini_web.weekly.status = 'unknown';
      if (p.gemini_web.weekly.resets_at === undefined) p.gemini_web.weekly.resets_at = null;
    }
    if (p.gemini_web.download_resolution === undefined) p.gemini_web.download_resolution = null;
    if (p.gemini_web.batch_limit === undefined) p.gemini_web.batch_limit = null;
    if (p.gemini_web.checked_at === undefined) p.gemini_web.checked_at = null;
  }
  if (!p.antigravity || typeof p.antigravity !== 'object') p.antigravity = { status: 'not_configured' };
  if (p.plan == null) p.plan = 'UNKNOWN';
  p.needs_login = Boolean(p.needs_login);
  if (p.flow_credits === undefined) p.flow_credits = null;
  if (p.flow_reset_info === undefined) p.flow_reset_info = null;
  if (p.video_hold === undefined) p.video_hold = null;
  if (p.flow_hold === undefined) p.flow_hold = null;
  return p;
}

class MediaQuotaLedger {
  constructor({ filePath = statePath('media-quota.json') } = {}) {
    this.filePath = filePath;
    let loaded = null;
    try {
      loaded = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') loaded = null;
    }
    const profiles = {};
    if (loaded && loaded.profiles && typeof loaded.profiles === 'object') {
      for (const [name, p] of Object.entries(loaded.profiles)) profiles[name] = ensureProfileShape(p);
    }
    this.state = {
      version: 1,
      updated_at: loaded && loaded.updated_at ? loaded.updated_at : iso(Date.now()),
      profiles,
      antigravity: ensureAntigravityShape(loaded && loaded.antigravity),
      events: loaded && Array.isArray(loaded.events) ? loaded.events.slice(-MAX_EVENTS) : []
    };
  }

  _ensureProfile(name) {
    if (!this.state.profiles[name]) this.state.profiles[name] = freshProfile();
    return ensureProfileShape(this.state.profiles[name]);
  }

  save(nowMs = Date.now()) {
    this.state.updated_at = iso(nowMs);
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    fs.renameSync(tmp, this.filePath);
  }

  _appendEvent(event) {
    this.state.events.push(event);
    if (this.state.events.length > MAX_EVENTS) {
      this.state.events = this.state.events.slice(-MAX_EVENTS);
    }
  }

  _evaluatePool(profileName, pool, nowMs) {
    const profile = this._ensureProfile(profileName);
    if (pool === 'gemini:compute_5h') {
      const g = profile.gemini_web.compute_5h;
      let changed = false;
      const ex = parseMs(g.exhausted_until);
      if (ex != null && ex <= nowMs) {
        g.exhausted_until = null;
        if (g.status === 'exhausted') g.status = 'available';
        changed = true;
      }
      const rt = parseMs(g.resets_at);
      if (g.status === 'exhausted' && rt != null && rt <= nowMs) {
        g.resets_at = null;
        g.exhausted_until = null;
        g.status = 'available';
        changed = true;
      }
      return { changed, state: g };
    }

    const ps = profile.pools[pool];
    if (!ps) return { changed: false, state: null };
    let changed = false;
    if (typeof pool === 'string' && pool.startsWith('flow:')) {
      const rt = parseMs(ps.resets_at);
      if (rt != null && rt <= nowMs) {
        ps.used = 0;
        ps.first_success_at = null;
        ps.resets_at = null;
        ps.remaining = ps.limit == null ? null : Math.max(0, ps.limit);
        changed = true;
      }
    }
    const ex = parseMs(ps.exhausted_until);
    if (ex != null && ex <= nowMs) {
      ps.exhausted_until = null;
      if (ps.limit != null) {
        ps.remaining = Math.max(0, ps.limit - (Number(ps.used) || 0));
      }
      changed = true;
    }
    return { changed, state: ps };
  }

  _applyAntigravityProbe(raw, nowMs) {
    if (!raw || typeof raw !== 'object') return;
    const ag = this.state.antigravity || (this.state.antigravity = freshAntigravity());
    if (raw.status !== undefined && raw.status !== null) {
      const st = String(raw.status).trim().toLowerCase();
      ag.status = st === 'ok' || st === 'ready' ? 'available' : st;
    }
    if (typeof raw.remaining_fraction === 'number' && Number.isFinite(raw.remaining_fraction)) {
      ag.remaining_fraction = raw.remaining_fraction;
    } else if (raw.remaining_fraction === null) {
      ag.remaining_fraction = null;
    }
    if (typeof raw.remaining_pct === 'number' && Number.isFinite(raw.remaining_pct)) {
      ag.remaining_pct = raw.remaining_pct;
    } else if (ag.remaining_fraction != null) {
      ag.remaining_pct = Math.round(ag.remaining_fraction * 10000) / 100;
    } else {
      ag.remaining_pct = null;
    }
    if (raw.resets_at !== undefined) {
      const reset = parseMs(raw.resets_at);
      ag.resets_at = reset != null ? iso(reset) : null;
    }
    ag.checked_at = raw.checked_at || iso(nowMs);
    if (ag.status === 'available' && ag.remaining_fraction != null && ag.remaining_fraction > ANTIGRAVITY_MIN_FRACTION) {
      ag.exhausted_until = null;
    }
    ag.eligible = ag.status === 'available' && ag.remaining_fraction != null && ag.remaining_fraction > ANTIGRAVITY_MIN_FRACTION;
  }

  syncProbeResults(results, nowMs = Date.now()) {
    let list = [];
    if (Array.isArray(results)) list = results;
    else if (results && Array.isArray(results.results)) list = results.results;
    else if (results && typeof results === 'object') list = [results];

    if (results && !Array.isArray(results) && typeof results === 'object' && results.antigravity !== undefined) {
      this._applyAntigravityProbe(results.antigravity, nowMs);
    }

    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      if (item.platform === 'antigravity') {
        this._applyAntigravityProbe(item, nowMs);
        continue;
      }
      const name = item.profile || item.name || item.profile_name;
      if (!name) continue;
      const profile = this._ensureProfile(String(name));

      if (item.plan !== undefined && item.plan !== null) {
        profile.plan = normalizePlan(item.plan);
      }

      let needsLogin;
      if (item.needs_login !== undefined) needsLogin = Boolean(item.needs_login);
      else if (item.status === 'needs_login') needsLogin = true;
      else if (item.status === 'ok' || item.status === 'ready') needsLogin = false;
      if (needsLogin !== undefined) profile.needs_login = needsLogin;

      const flow = item.flow && typeof item.flow === 'object' ? item.flow : null;
      if (item.status === 'unusual_activity' || (flow && flow.unusual_activity)) {
        const reason = item.error || 'unusual_activity';
        profile.flow_hold = { until: iso(nowMs + DAY_MS), reason };
        this._appendEvent({ ts: iso(nowMs), profile: String(name), pool: 'flow', event: 'flow_hold', reason });
      }
      if (item.flow_credits !== undefined) profile.flow_credits = item.flow_credits;
      else if (flow && flow.credits !== undefined) profile.flow_credits = flow.credits;
      else if (item.video_credits !== undefined) profile.flow_credits = item.video_credits;
      if (item.flow_reset_info !== undefined) profile.flow_reset_info = item.flow_reset_info;
      else if (flow && flow.reset_info !== undefined) profile.flow_reset_info = flow.reset_info;

      const limits = PLAN_FLOW_POOL_LIMITS[profile.plan] || null;
      for (const pool of FLOW_POOLS) {
        if (!profile.pools[pool]) profile.pools[pool] = freshPool(null);
        const ps = profile.pools[pool];
        this._evaluatePool(String(name), pool, nowMs);
        const activeWindow = parseMs(ps.resets_at) != null && parseMs(ps.resets_at) > nowMs;
        const limit = limits ? limits[pool] : null;
        ps.limit = limit == null ? null : limit;
        const ex = parseMs(ps.exhausted_until);
        if (!(ex != null && ex > nowMs)) ps.exhausted_until = null;
        if (activeWindow) {
          ps.remaining = limit == null ? null : Math.max(0, limit - (Number(ps.used) || 0));
        } else {
          ps.used = 0;
          ps.first_success_at = null;
          ps.resets_at = null;
          ps.remaining = limit == null ? null : Math.max(0, limit);
        }
      }

      const gw = item.gemini_web && typeof item.gemini_web === 'object' ? item.gemini_web : {};
      const computeRaw = gw.compute_5h !== undefined ? gw.compute_5h : item.compute_5h;
      const compute = profile.gemini_web.compute_5h;
      if (computeRaw !== undefined) {
        if (typeof computeRaw === 'string') {
          const st = computeRaw.trim().toLowerCase();
          if (st === 'exhausted' || st === 'rate_limited' || st === 'limit_reached') {
            compute.status = 'exhausted';
            const until = parseMs(compute.resets_at);
            compute.exhausted_until = iso(until != null && until > nowMs ? until : nowMs + FIVE_HOURS_MS);
          } else {
            compute.status = st === 'ok' ? 'available' : st;
            if (compute.status === 'available') {
              compute.resets_at = null;
              compute.exhausted_until = null;
            }
          }
        } else if (computeRaw && typeof computeRaw === 'object') {
          if (computeRaw.status !== undefined) {
            const st = String(computeRaw.status).trim().toLowerCase();
            if (st === 'exhausted' || st === 'rate_limited' || st === 'limit_reached') {
              compute.status = 'exhausted';
              const reset = parseMs(computeRaw.resets_at);
              const ex = parseMs(computeRaw.exhausted_until);
              const until = reset != null ? reset : (ex != null ? ex : (parseMs(compute.resets_at) != null ? parseMs(compute.resets_at) : nowMs + FIVE_HOURS_MS));
              compute.exhausted_until = iso(until);
              if (computeRaw.resets_at !== undefined) compute.resets_at = reset != null ? iso(reset) : null;
            } else {
              compute.status = st === 'ok' ? 'available' : st;
              if (compute.status === 'available') {
                compute.exhausted_until = null;
                compute.resets_at = null;
              }
              if (computeRaw.resets_at !== undefined) {
                const reset = parseMs(computeRaw.resets_at);
                compute.resets_at = reset != null ? iso(reset) : null;
              }
            }
          } else if (computeRaw.resets_at !== undefined) {
            const reset = parseMs(computeRaw.resets_at);
            compute.resets_at = reset != null ? iso(reset) : null;
          }
          if (computeRaw.exhausted_until !== undefined) {
            const ex = parseMs(computeRaw.exhausted_until);
            compute.exhausted_until = ex != null ? iso(ex) : null;
            if (compute.exhausted_until && compute.status !== 'needs_login') compute.status = 'exhausted';
          }
        }
      } else if (compute.status === 'unknown' && !profile.needs_login) {
        compute.status = 'available';
      }

      const weeklyRaw = gw.weekly !== undefined ? gw.weekly : item.weekly;
      const weekly = profile.gemini_web.weekly;
      if (weeklyRaw !== undefined) {
        if (typeof weeklyRaw === 'string') {
          const st = weeklyRaw.trim().toLowerCase();
          weekly.status = st === 'ok' ? 'available' : st;
        } else if (weeklyRaw && typeof weeklyRaw === 'object') {
          if (weeklyRaw.status !== undefined) {
            const st = String(weeklyRaw.status).trim().toLowerCase();
            weekly.status = st === 'ok' ? 'available' : st;
          }
          if (weeklyRaw.resets_at !== undefined) {
            const reset = parseMs(weeklyRaw.resets_at);
            weekly.resets_at = reset != null ? iso(reset) : null;
          }
        }
      } else if (weekly.status === 'unknown' && !profile.needs_login) {
        weekly.status = 'available';
      }

      const specs = GEMINI_PLAN_SPECS[profile.plan] || null;
      if (gw.download_resolution !== undefined) profile.gemini_web.download_resolution = gw.download_resolution;
      else if (specs) profile.gemini_web.download_resolution = specs.download_resolution;
      if (gw.batch_limit !== undefined) profile.gemini_web.batch_limit = gw.batch_limit;
      else if (specs) profile.gemini_web.batch_limit = specs.batch_limit;
      profile.gemini_web.checked_at = gw.checked_at || item.checked_at || iso(nowMs);
    }

    this.save(nowMs);
    return this.state;
  }

  getAntigravityState(nowMs = Date.now()) {
    const ag = this.state.antigravity || (this.state.antigravity = freshAntigravity());
    const fraction =
      typeof ag.remaining_fraction === 'number' && Number.isFinite(ag.remaining_fraction)
        ? ag.remaining_fraction
        : null;
    const remainingPct =
      typeof ag.remaining_pct === 'number' && Number.isFinite(ag.remaining_pct)
        ? ag.remaining_pct
        : fraction != null
          ? Math.round(fraction * 10000) / 100
          : null;
    const exhaustedUntil = parseMs(ag.exhausted_until);
    const storedReset = parseMs(ag.resets_at);
    let status = ag.status || 'not_configured';
    let eligible = false;
    let resetsAt = storedReset != null ? iso(storedReset) : null;

    if (exhaustedUntil != null && exhaustedUntil > nowMs) {
      status = 'exhausted';
      eligible = false;
      resetsAt = iso(exhaustedUntil);
    } else if (fraction != null) {
      if (fraction <= 0) {
        status = 'exhausted';
        eligible = false;
      } else if (fraction <= ANTIGRAVITY_MIN_FRACTION) {
        status = 'low_quota';
        eligible = false;
      } else if (status === 'available') {
        eligible = true;
      }
    }

    return {
      status,
      eligible,
      remaining_fraction: fraction,
      remaining_pct: remainingPct,
      resets_at: resetsAt,
      min_threshold_pct: 25,
      checked_at: ag.checked_at || null
    };
  }

  setProfileNeedsLogin(profile, needsLogin, nowMs = Date.now()) {
    const p = this._ensureProfile(String(profile));
    p.needs_login = Boolean(needsLogin);
    this.save(nowMs);
    return p;
  }

  /** Real balance read from Flow, which wins over what this ledger worked out. */
  setFlowCredits(profile, credits, nowMs = Date.now()) {
    this._ensureProfile(String(profile)).flow_credits = credits;
    this.save(nowMs);
  }

  /** Google refused this account for unusual activity: no video from it for a day. */
  holdVideo({ profile, reason = null, nowMs = Date.now() } = {}) {
    const name = String(profile);
    this._ensureProfile(name).video_hold = { until: iso(nowMs + DAY_MS), reason };
    this._appendEvent({ ts: iso(nowMs), profile: name, pool: 'flow:video_credits', event: 'video_hold', reason });
    this.save(nowMs);
  }

  /** Google refused this account for unusual activity: no Flow launch from it for a day. */
  holdFlow({ profile, reason = null, nowMs = Date.now() } = {}) {
    const name = String(profile);
    this._ensureProfile(name).flow_hold = { until: iso(nowMs + DAY_MS), reason };
    this._appendEvent({ ts: iso(nowMs), profile: name, pool: 'flow', event: 'flow_hold', reason });
    this.save(nowMs);
  }

  /** The active Flow hold of one profile, or of any profile when none is named. */
  getFlowHold(profile = null, nowMs = Date.now()) {
    const names = profile == null ? Object.keys(this.state.profiles) : [String(profile)];
    for (const name of names) {
      const p = this.state.profiles[name];
      for (const hold of [p && p.flow_hold, p && p.video_hold]) {
        if (hold && parseMs(hold.until) > nowMs) return { profile: name, ...hold };
      }
    }
    return null;
  }

  /** The active hold of one profile, or of any profile when none is named. */
  getVideoHold(profile = null, nowMs = Date.now()) {
    const names = profile == null ? Object.keys(this.state.profiles) : [String(profile)];
    for (const name of names) {
      const p = this.state.profiles[name];
      for (const hold of [p && p.video_hold, p && p.flow_hold]) {
        if (hold && parseMs(hold.until) > nowMs) return { profile: name, ...hold };
      }
    }
    return null;
  }

  getPoolState(profile, pool, nowMs = Date.now()) {
    const name = String(profile);
    const p = this.state.profiles[name];
    if (!p) return null;
    this._ensureProfile(name);
    this._evaluatePool(name, pool, nowMs);

    if (pool === 'gemini:compute_5h') {
      const g = p.gemini_web.compute_5h;
      const ex = parseMs(g.exhausted_until);
      const exhausted = g.status === 'exhausted' || (ex != null && ex > nowMs);
      let status;
      if (p.needs_login || g.status === 'needs_login') status = 'needs_login';
      else if (exhausted) status = 'exhausted';
      else if (!g.status || g.status === 'exhausted' || g.status === 'unknown') status = 'available';
      else status = g.status;
      return {
        available: !p.needs_login && !exhausted,
        status,
        exhausted_until: g.exhausted_until || null,
        resets_at: g.resets_at || null,
        weekly_status: p.gemini_web.weekly.status || 'unknown'
      };
    }

    const ps = p.pools[pool];
    if (!ps) return null;
    const ex = parseMs(ps.exhausted_until);
    const exhausted = ex != null && ex > nowMs;
    const remaining = ps.remaining == null ? null : Number(ps.remaining);
    return {
      used: Number(ps.used) || 0,
      limit: ps.limit == null ? null : Number(ps.limit),
      remaining,
      resets_at: ps.resets_at || null,
      exhausted_until: ps.exhausted_until || null,
      available: !exhausted && remaining != null && remaining > 0
    };
  }

  recordSuccess({ profile, pool, count = 1, jobId = null, nowMs = Date.now(), now = null } = {}) {
    if (now != null) nowMs = now;
    const name = String(profile);
    const n = Number.isFinite(Number(count)) && Number(count) > 0 ? Number(count) : 1;

    if (pool === 'antigravity:weekly' || name === 'antigravity') {
      this._appendEvent({
        ts: iso(nowMs),
        profile: name,
        pool: pool || 'antigravity:weekly',
        event: 'success',
        count: n,
        job_id: jobId
      });
      this.save(nowMs);
      return this.getAntigravityState(nowMs);
    }

    const p = this._ensureProfile(name);

    if (typeof pool === 'string' && pool.startsWith('flow:')) {
      if (!p.pools[pool]) p.pools[pool] = freshPool(null);
      const evalResult = this._evaluatePool(name, pool, nowMs);
      const ps = evalResult.state || p.pools[pool];
      const first = parseMs(ps.first_success_at);
      const resets = parseMs(ps.resets_at);
      if (first == null || resets == null || resets <= nowMs) {
        ps.first_success_at = iso(nowMs);
        ps.resets_at = iso(nowMs + DAY_MS);
      }
      ps.used = (Number(ps.used) || 0) + n;
      if (ps.limit != null) ps.remaining = Math.max(0, Number(ps.limit) - ps.used);
    }

    this._appendEvent({
      ts: iso(nowMs),
      profile: name,
      pool,
      event: 'success',
      count: n,
      job_id: jobId
    });
    this.save(nowMs);
    return this.getPoolState(name, pool, nowMs);
  }

  recordVideoSuccess({ profile, creditsSpent = 0, nowMs = Date.now(), now = null } = {}) {
    if (now != null) nowMs = now;
    const name = String(profile);
    const spent =
      typeof creditsSpent === 'number' && Number.isFinite(creditsSpent) && creditsSpent >= 0 ? creditsSpent : 0;
    const p = this._ensureProfile(name);
    if (typeof p.flow_credits === 'number' && Number.isFinite(p.flow_credits)) {
      p.flow_credits = Math.max(0, p.flow_credits - spent);
    }
    this._appendEvent({
      ts: iso(nowMs),
      profile: name,
      pool: 'flow:video_credits',
      event: 'success',
      count: 1,
      credits_spent: spent
    });
    this.save(nowMs);
    return {
      profile: name,
      pool: 'flow:video_credits',
      credits_spent: spent,
      credits_remaining: p.flow_credits
    };
  }

  markExhausted({ profile = null, pool = null, platform = null, resetsAt = null, reason = null, nowMs = Date.now(), now = null } = {}) {
    if (now != null) nowMs = now;
    const name = String(profile == null ? '' : profile);
    if (platform === 'antigravity' || pool === 'antigravity:weekly' || name === 'antigravity') {
      const ag = this.state.antigravity || (this.state.antigravity = freshAntigravity());
      const parsedAg = parseMs(resetsAt);
      const untilMs = parsedAg != null ? parsedAg : nowMs + FIVE_HOURS_MS;
      ag.status = 'exhausted';
      ag.eligible = false;
      ag.exhausted_until = iso(untilMs);
      this._appendEvent({
        ts: iso(nowMs),
        profile: 'antigravity',
        pool: pool || 'antigravity:weekly',
        event: 'quota_banner',
        reason
      });
      this.save(nowMs);
      return this.getAntigravityState(nowMs);
    }

    const p = this._ensureProfile(name);
    const parsed = parseMs(resetsAt);
    let until;
    if (parsed != null) until = parsed;
    else if (typeof pool === 'string' && pool.startsWith('flow:')) until = nowMs + DAY_MS;
    else if (pool === 'gemini:compute_5h') until = nowMs + FIVE_HOURS_MS;
    else until = nowMs + DAY_MS;

    if (pool === 'gemini:compute_5h') {
      const c = p.gemini_web.compute_5h;
      c.status = 'exhausted';
      c.exhausted_until = iso(until);
      if (parsed != null) c.resets_at = iso(parsed);
    } else {
      this._evaluatePool(name, pool, nowMs);
      if (!p.pools[pool]) p.pools[pool] = freshPool(null);
      const ps = p.pools[pool];
      ps.exhausted_until = iso(until);
      ps.remaining = 0;
    }

    this._appendEvent({
      ts: iso(nowMs),
      profile: name,
      pool,
      event: 'quota_banner',
      reason
    });
    this.save(nowMs);
    return this.getPoolState(name, pool, nowMs);
  }

  getQuotaSummary(nowMs = Date.now()) {
    const names = Object.keys(this.state.profiles);
    const pools = {};
    for (const pool of FLOW_POOLS) {
      pools[pool] = { used: 0, limit: 0, remaining: 0, resets_at: null };
    }
    const profiles = {};
    const videoCredits = [];
    let flowReady = 0;
    let flowNeedsLogin = 0;
    let geminiAvailable = 0;
    let geminiExhausted = 0;

    for (const name of names) {
      const p = this._ensureProfile(name);
      const ready = !p.needs_login;
      if (ready) flowReady += 1;
      else flowNeedsLogin += 1;
      videoCredits.push({ profile: name, credits: p.flow_credits == null ? null : p.flow_credits });

      const profilePools = {};
      for (const pool of FLOW_POOLS) {
        const st = this.getPoolState(name, pool, nowMs);
        if (!st) continue;
        profilePools[pool] = {
          used: st.used,
          limit: st.limit,
          remaining: st.remaining,
          resets_at: st.resets_at
        };
        if (ready && st.limit != null) {
          pools[pool].used += st.used;
          pools[pool].limit += st.limit;
          pools[pool].remaining += st.remaining == null ? 0 : st.remaining;
          if (st.resets_at) {
            const current = parseMs(pools[pool].resets_at);
            const next = parseMs(st.resets_at);
            if (current == null || (next != null && next < current)) pools[pool].resets_at = st.resets_at;
          }
        }
      }

      const gem = this.getPoolState(name, 'gemini:compute_5h', nowMs);
      if (ready && gem.available) geminiAvailable += 1;
      else if (ready && gem.status === 'exhausted') geminiExhausted += 1;

      profiles[name] = {
        profile: name,
        plan: p.plan,
        status: ready ? 'ok' : 'needs_login',
        needs_login: !ready,
        flow_credits: p.flow_credits == null ? null : p.flow_credits,
        flow_reset_info: p.flow_reset_info || null,
        video_hold: this.getVideoHold(name, nowMs),
        flow_hold: this.getFlowHold(name, nowMs),
        pools: profilePools,
        gemini_web: {
          compute_5h: {
            status: ready ? gem.status : 'needs_login',
            resets_at: p.gemini_web.compute_5h.resets_at || null
          },
          weekly: {
            status: ready ? (p.gemini_web.weekly.status || 'unknown') : 'needs_login',
            resets_at: p.gemini_web.weekly.resets_at || null
          },
          download_resolution: p.gemini_web.download_resolution,
          batch_limit: p.gemini_web.batch_limit,
          checked_at: p.gemini_web.checked_at || null
        },
        antigravity: { status: p.antigravity && p.antigravity.status ? p.antigravity.status : 'not_configured' }
      };
    }

    return {
      generated_at: iso(nowMs),
      platforms: {
        flow: {
          profiles_total: names.length,
          profiles_ready: flowReady,
          profiles_needs_login: flowNeedsLogin,
          pools,
          video_credits: videoCredits
        },
        gemini_web: {
          profiles_total: names.length,
          profiles_ready: flowReady,
          profiles_needs_login: flowNeedsLogin,
          available_profiles: geminiAvailable,
          exhausted_profiles: geminiExhausted,
          shared_with: ['chat', 'tasks', 'deep_research', 'file_uploads'],
          status: geminiAvailable > 0 ? 'available' : 'exhausted'
        },
        antigravity: this.getAntigravityState(nowMs)
      },
      profiles
    };
  }

  getModelsCatalog(nowMs = Date.now()) {
    const summary = this.getQuotaSummary(nowMs);
    const flowPools = summary.platforms.flow.pools;
    const remaining1k = flowPools['flow:nb3_1k'].remaining;
    const remaining2k = flowPools['flow:nb3_2k'].remaining;
    const remainingShared = flowPools['flow:nb2_shared'].remaining;
    const geminiProfiles = Object.values(summary.profiles);
    const geminiPaidAvailable = geminiProfiles
      .filter((p) => !p.needs_login && PLAN_TIERS[p.plan] >= PLAN_TIERS.AI_PLUS && p.gemini_web.compute_5h.status !== 'exhausted')
      .map((p) => p.profile);
    const geminiStatus = summary.platforms.gemini_web.status;
    const aspectRatios = ['1:1', '16:9', '9:16'];
    const nb3Capabilities = [
      'text-to-image',
      'image-edit',
      'transparent-png',
      'object-extraction',
      'reference-images-up-to-14',
      'styles'
    ];
    const nb2Capabilities = ['text-to-image', 'image-edit', 'fast-standard'];
    const ag = summary.platforms.antigravity;
    const readyVideoProfiles = Object.values(summary.profiles).filter(
      (p) => !p.needs_login && typeof p.flow_credits === 'number'
    );
    const totalVideoCredits = readyVideoProfiles.reduce((sum, p) => sum + p.flow_credits, 0);

    const data = [
      {
        id: 'image-auto',
        type: 'alias',
        platform: 'auto',
        capabilities: nb3Capabilities,
        resolutions: ['1K', '2K'],
        aspect_ratios: aspectRatios,
        remaining_capacity: {
          unit: 'images/day',
          '1K_flow': remaining1k,
          '2K_flow': remaining2k,
          gemini_web: 'shared_compute_pool'
        }
      },
      {
        id: 'nano-banana-3',
        type: 'alias',
        platform: 'auto',
        capabilities: nb3Capabilities,
        resolutions: ['1K', '2K'],
        aspect_ratios: aspectRatios,
        remaining_capacity: {
          unit: 'images/day',
          '1K_flow': remaining1k,
          '2K_flow': remaining2k,
          gemini_web: 'shared_compute_pool'
        }
      },
      {
        id: 'nano-banana-3-2k',
        type: 'alias',
        platform: 'auto',
        capabilities: ['text-to-image', 'native-2k', 'transparent-png', 'object-extraction', 'reference-images-up-to-14'],
        resolutions: ['2K'],
        aspect_ratios: aspectRatios,
        remaining_capacity: {
          unit: 'images/day',
          '2K_flow': remaining2k,
          gemini_web_profiles: geminiPaidAvailable
        }
      },
      {
        id: 'nano-banana-2.1',
        type: 'alias',
        platform: 'auto',
        capabilities: nb2Capabilities,
        resolutions: ['standard'],
        aspect_ratios: aspectRatios,
        remaining_capacity: {
          unit: 'images/day',
          standard: remainingShared,
          shared_with: ['flow/nano-banana-2-lite']
        }
      },
      {
        id: 'nano-banana-2-lite',
        type: 'alias',
        platform: 'auto',
        capabilities: nb2Capabilities,
        resolutions: ['standard'],
        aspect_ratios: aspectRatios,
        remaining_capacity: {
          unit: 'images/day',
          standard: remainingShared,
          shared_with: ['flow/nano-banana-2.1']
        }
      },
      {
        id: 'flow/nano-banana-3',
        type: 'platform',
        platform: 'flow',
        capabilities: nb3Capabilities,
        resolutions: ['1K'],
        aspect_ratios: aspectRatios,
        remaining_capacity: {
          unit: 'images/day',
          '1K': remaining1k
        }
      },
      {
        id: 'flow/nano-banana-3-2k',
        type: 'platform',
        platform: 'flow',
        capabilities: ['text-to-image', 'native-2k', 'transparent-png', 'object-extraction', 'reference-images-up-to-14'],
        resolutions: ['2K'],
        aspect_ratios: aspectRatios,
        remaining_capacity: {
          unit: 'images/day',
          '2K': remaining2k
        }
      },
      {
        id: 'flow/nano-banana-2.1',
        type: 'platform',
        platform: 'flow',
        capabilities: nb2Capabilities,
        resolutions: ['standard'],
        aspect_ratios: aspectRatios,
        remaining_capacity: {
          unit: 'images/day',
          standard: remainingShared,
          shared_with: ['flow/nano-banana-2-lite']
        }
      },
      {
        id: 'flow/nano-banana-2-lite',
        type: 'platform',
        platform: 'flow',
        capabilities: nb2Capabilities,
        resolutions: ['standard'],
        aspect_ratios: aspectRatios,
        remaining_capacity: {
          unit: 'images/day',
          standard: remainingShared,
          shared_with: ['flow/nano-banana-2.1']
        }
      },
      {
        id: 'gemini-web/nano-banana-3',
        type: 'platform',
        platform: 'gemini_web',
        capabilities: ['text-to-image', 'transparent-png', 'animated-gif-paid-plans'],
        resolutions: ['1K', '2K'],
        aspect_ratios: aspectRatios,
        remaining_capacity: {
          unit: 'compute-pool',
          status: geminiStatus,
          available_profiles: summary.platforms.gemini_web.available_profiles,
          exhausted_profiles: summary.platforms.gemini_web.exhausted_profiles,
          shared_with: ['chat', 'tasks', 'deep_research', 'file_uploads']
        }
      },
      {
        id: 'antigravity/nano-banana-pro',
        type: 'platform',
        platform: 'antigravity',
        capabilities: ['text-to-image'],
        resolutions: ['1K'],
        aspect_ratios: aspectRatios,
        remaining_capacity: {
          unit: 'percent_weekly',
          remaining_pct: ag.remaining_pct,
          eligible: ag.eligible,
          min_threshold_pct: 25,
          status: ag.status,
          resets_at: ag.resets_at
        }
      },
      {
        id: 'flow/omni-flash-1.2',
        type: 'video',
        platform: 'flow',
        capabilities: ['text-to-video', 'image-to-video'],
        resolutions: ['360p', '720p'],
        aspect_ratios: ['16:9', '9:16', '1:1'],
        duration_sec: { min: 3, max_free: 10, max_paid_360p: 15, max_720p: 10 },
        remaining_capacity: {
          unit: 'flow_credits',
          total_credits: totalVideoCredits,
          credit_rate: { '360p': '1/sec', '720p': '3/sec' }
        }
      },
      {
        id: 'flow/veo-3.1-lite',
        type: 'video',
        platform: 'flow',
        capabilities: ['text-to-video', 'image-to-video'],
        resolutions: ['720p'],
        aspect_ratios: ['16:9', '9:16', '1:1'],
        duration_sec: [4, 6, 8],
        remaining_capacity: {
          unit: 'flow_credits',
          total_credits: totalVideoCredits,
          credit_cost: { default: 10, AI_ULTRA: 5 }
        }
      }
    ];

    return {
      object: 'list',
      generated_at: iso(nowMs),
      data
    };
  }
}

module.exports = {
  PLAN_TIERS,
  PLAN_FLOW_POOL_LIMITS,
  GEMINI_PLAN_SPECS,
  FLOW_POOLS,
  ALL_PLANS,
  ANTIGRAVITY_MIN_FRACTION,
  normalizePlan,
  MediaQuotaLedger
};
