'use strict';

/**
 * Smart Media Router (Phase 1B).
 *
 * Plans candidate profiles from the hybrid quota ledger using the account
 * drain policy: Free Flow first for 1K, paid-only for native 2K, Gemini Web as
 * fallback only for auto aliases, and explicit pins never leaving their
 * platform/profile. Everything that opens Flow runs one job at a time, across
 * all accounts.
 */

const http = require('http');
const { GEMINI_PLAN_SPECS, normalizePlan } = require('./media-quota');

class MediaGatewayError extends Error {
  constructor(message, { status = 500, code = 'media_error', details = null } = {}) {
    super(message);
    this.name = 'MediaGatewayError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const RETIRED_MODELS = new Set(['flow/nano-banana-pro', 'nano-banana-pro']);

const KNOWN_MODELS = new Set([
  'image-auto',
  'nano-banana-3',
  'nano-banana-3-2k',
  'nano-banana-2.1',
  'nano-banana-2-lite',
  'flow/nano-banana-3',
  'flow/nano-banana-3-2k',
  'flow/nano-banana-2.1',
  'flow/nano-banana-2-lite',
  'gemini-web/nano-banana-3',
  'antigravity/nano-banana-pro'
]);

const VIDEO_MODELS = new Set(['flow/omni-flash-1.2', 'flow/veo-3.1-lite']);
const VIDEO_ASPECT_RATIOS = new Set(['16:9', '9:16', '1:1']);

const PAID_PLANS = Object.freeze(['AI_PLUS', 'AI_PRO', 'AI_ULTRA']);
const ALL_PLANS = Object.freeze(['FREE', 'AI_PLUS', 'AI_PRO', 'AI_ULTRA']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

function normalizeLoopbackUrl(baseUrl) {
  let url;
  try {
    url = new URL(String(baseUrl));
  } catch {
    throw new Error('Worker baseUrl must be a valid URL');
  }
  if (url.protocol !== 'http:') {
    throw new Error('Worker baseUrl must use http on a loopback host');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error('Worker baseUrl must be a loopback address (127.0.0.1, localhost, or ::1)');
  }
  return url;
}

function codeForStatus(status) {
  if (status === 429) return 'quota_exhausted';
  if (status === 401) return 'needs_login';
  if (status === 409) return 'profile_locked';
  if (status === 422) return 'safety_filtered';
  if (status === 403) return 'blocked_paid_action';
  if (status === 400) return 'invalid_request';
  return 'worker_error';
}

// Must outlast the worker, which first waits up to 300 s for Flow and then does the job: giving up
// sooner would report a failure for a picture or clip that still gets made.
function createHttpWorkerClient({ baseUrl = 'http://127.0.0.1:3199', timeoutMs = 900000, videoTimeoutMs = 1200000 } = {}) {
  normalizeLoopbackUrl(baseUrl);

  function request(method, endpoint, body, reqTimeoutMs = timeoutMs) {
    const url = new URL(endpoint, baseUrl);
    return new Promise((resolve, reject) => {
      const raw = body === undefined ? null : JSON.stringify(body);
      const headers = { accept: 'application/json' };
      if (raw != null) {
        headers['content-type'] = 'application/json';
        headers['content-length'] = Buffer.byteLength(raw);
      }
      const req = http.request(
        {
          hostname: url.hostname.replace(/^\[|\]$/g, ''),
          port: url.port || 80,
          path: url.pathname + url.search,
          method,
          headers
        },
        (res) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            text += chunk;
          });
          res.on('end', () => {
            let parsed = null;
            if (text) {
              try {
                parsed = JSON.parse(text);
              } catch {
                parsed = text;
              }
            }
            if (res.statusCode >= 200 && res.statusCode < 300) {
              resolve(parsed);
              return;
            }
            const status = res.statusCode || 500;
            const errPayload =
              parsed && typeof parsed === 'object' && parsed.error && typeof parsed.error === 'object'
                ? parsed.error
                : parsed && typeof parsed === 'object'
                  ? parsed
                  : {};
            const code = errPayload.code || errPayload.type || codeForStatus(status);
            const message =
              errPayload.message ||
              (typeof parsed === 'string' && parsed) ||
              `Worker request failed with HTTP ${status}`;
            reject(
              new MediaGatewayError(message, {
                status,
                code: String(code),
                details: parsed && typeof parsed === 'object' ? parsed : null
              })
            );
          });
        }
      );
      req.on('error', (err) => {
        reject(
          new MediaGatewayError(`Worker request failed: ${err.message}`, {
            status: 502,
            code: 'worker_unavailable',
            details: null
          })
        );
      });
      if (Number.isFinite(reqTimeoutMs) && reqTimeoutMs > 0) {
        req.setTimeout(reqTimeoutMs, () => {
          req.destroy(new Error(`Worker request timed out after ${reqTimeoutMs}ms`));
        });
      }
      if (raw != null) req.write(raw);
      req.end();
    });
  }

  return {
    health: () => request('GET', '/health'),
    probe: (profile) => {
      const suffix = profile != null && profile !== '' ? `?profile=${encodeURIComponent(profile)}` : '';
      return request('GET', `/probe${suffix}`);
    },
    generate: (payload) => request('POST', '/generate', payload),
    generateVideo: (payload) => request('POST', '/generate-video', payload, videoTimeoutMs),
    login: (profile, timeoutSec = 300) =>
      request('POST', '/login', { profile, timeout_sec: timeoutSec })
  };
}

function requestedCount(n) {
  const value = Number(n);
  if (!Number.isFinite(value) || value < 1) return 1;
  return Math.floor(value);
}

function extractResetsAt(err) {
  if (!err) return null;
  const values = [
    err.resets_at,
    err.resetsAt,
    err.details && err.details.resets_at,
    err.details && err.details.resetsAt,
    err.body && err.body.resets_at
  ];
  for (const value of values) {
    if (value != null && value !== '') return value;
  }
  return null;
}

function invalidVideoRequest(message) {
  return new MediaGatewayError(message, { status: 400, code: 'invalid_request_error' });
}

function estimateVideoCredits({ model, plan = 'UNKNOWN', duration = 5, resolution = '720p' } = {}) {
  if (!VIDEO_MODELS.has(model)) throw invalidVideoRequest(`Unknown video model: ${model}`);
  if (!Number.isInteger(duration)) throw invalidVideoRequest('Video duration must be an integer');

  const normPlan = normalizePlan(plan);

  if (model === 'flow/omni-flash-1.2') {
    if (resolution !== '360p' && resolution !== '720p') {
      throw invalidVideoRequest(`Unsupported resolution for ${model}: ${resolution}`);
    }
    const maxDur = normPlan === 'FREE' || normPlan === 'UNKNOWN' || resolution === '720p' ? 10 : 15;
    if (normPlan === 'FREE' && resolution === '360p' && duration > 10 && duration <= 15) {
      throw new MediaGatewayError(`Plan ${normPlan} is not eligible for ${model} at ${duration}s ${resolution}`, {
        status: 400,
        code: 'plan_ineligible',
        details: { model, plan: normPlan, duration, resolution }
      });
    }
    if (duration < 3 || duration > maxDur) {
      throw invalidVideoRequest(`Video duration must be 3-${maxDur}s for ${model} at ${resolution}`);
    }
    return duration * (resolution === '360p' ? 1 : 3);
  }

  if (model === 'flow/veo-3.1-lite') {
    if (resolution !== '720p') throw invalidVideoRequest(`Unsupported resolution for ${model}: ${resolution}`);
    if (duration !== 4 && duration !== 6 && duration !== 8) {
      throw invalidVideoRequest(`Video duration must be 4, 6, or 8s for ${model}`);
    }
    return normPlan === 'AI_ULTRA' ? 5 : 10;
  }

  throw invalidVideoRequest(`Unknown video model: ${model}`);
}

function buildTiers(model, resolution) {
  const flowTier = (pool, workerModel, res, plans) => ({
    platform: 'flow',
    pool,
    workerModel,
    resolution: res,
    plans
  });
  const geminiTier = (res, plans) => ({
    platform: 'gemini_web',
    pool: 'gemini:compute_5h',
    workerModel: 'gemini-web/nano-banana-3',
    resolution: res,
    plans,
    preferNonActiveChat: true
  });

  if (model === 'image-auto' || model === 'nano-banana-3') {
    if (resolution === '2K') {
      return [
        flowTier('flow:nb3_2k', 'flow/nano-banana-3-2k', '2K', PAID_PLANS),
        geminiTier('2K', PAID_PLANS)
      ];
    }
    return [
      flowTier('flow:nb3_1k', 'flow/nano-banana-3', '1K', ['FREE']),
      flowTier('flow:nb3_1k', 'flow/nano-banana-3', '1K', PAID_PLANS),
      geminiTier('1K', ALL_PLANS)
    ];
  }

  if (model === 'nano-banana-3-2k') {
    return [
      flowTier('flow:nb3_2k', 'flow/nano-banana-3-2k', '2K', PAID_PLANS),
      geminiTier('2K', PAID_PLANS)
    ];
  }

  if (model === 'nano-banana-2.1' || model === 'nano-banana-2-lite') {
    const workerModel = `flow/${model}`;
    if (resolution === '2K') {
      return [flowTier('flow:nb2_shared', workerModel, '2K', PAID_PLANS)];
    }
    return [
      flowTier('flow:nb2_shared', workerModel, resolution, ['FREE']),
      flowTier('flow:nb2_shared', workerModel, resolution, PAID_PLANS)
    ];
  }

  if (model.startsWith('flow/')) {
    if (model === 'flow/nano-banana-3') {
      if (resolution === '2K') {
        return [flowTier('flow:nb3_1k', model, '2K', PAID_PLANS)];
      }
      return [
        flowTier('flow:nb3_1k', model, '1K', ['FREE']),
        flowTier('flow:nb3_1k', model, '1K', PAID_PLANS)
      ];
    }
    if (model === 'flow/nano-banana-3-2k') {
      return [flowTier('flow:nb3_2k', model, '2K', PAID_PLANS)];
    }
    if (model === 'flow/nano-banana-2.1' || model === 'flow/nano-banana-2-lite') {
      if (resolution === '2K') {
        return [flowTier('flow:nb2_shared', model, '2K', PAID_PLANS)];
      }
      return [
        flowTier('flow:nb2_shared', model, resolution, ['FREE']),
        flowTier('flow:nb2_shared', model, resolution, PAID_PLANS)
      ];
    }
  }

  if (model === 'gemini-web/nano-banana-3') {
    if (resolution === '2K') return [geminiTier('2K', PAID_PLANS)];
    return [geminiTier('1K', ALL_PLANS)];
  }

  return [];
}

class MediaRouter {
  constructor({ ledger, workerClient = null, getActiveChatProfiles = null } = {}) {
    this.ledger = ledger;
    this.workerClient = workerClient;
    this.getActiveChatProfiles = getActiveChatProfiles;
    this.busyProfiles = new Set();
    this._flowQueue = Promise.resolve();
  }

  _activeChatSet() {
    if (typeof this.getActiveChatProfiles !== 'function') return new Set();
    try {
      const value = this.getActiveChatProfiles();
      if (!value) return new Set();
      if (value instanceof Set) return new Set([...value].map(String));
      if (value instanceof Map) return new Set([...value.keys()].map(String));
      if (Array.isArray(value)) return new Set(value.map(String));
      if (typeof value === 'object') {
        return new Set(
          Object.entries(value)
            .filter(([, active]) => Boolean(active))
            .map(([name]) => name)
        );
      }
    } catch {
      return new Set();
    }
    return new Set();
  }

  _tierMetrics(name, p, tier, nowMs) {
    if (tier.platform === 'flow') {
      const st = this.ledger.getPoolState(name, tier.pool, nowMs);
      if (!st || st.limit == null || st.remaining == null) return null;
      return {
        state: st,
        available: st.available,
        limit: st.limit,
        remaining: st.remaining
      };
    }
    const st = this.ledger.getPoolState(name, 'gemini:compute_5h', nowMs);
    if (!st || !st.available) return null;
    if (tier.resolution === '2K') {
      const spec = GEMINI_PLAN_SPECS[p.plan];
      if (!spec || spec.download_resolution !== '2K') return null;
    }
    return {
      state: st,
      available: true,
      limit: null,
      remaining: null
    };
  }

  _profileCanServe(name, p, tier, n, nowMs) {
    if (p.needs_login) return false;
    if (!tier.plans.includes(p.plan)) return false;
    const metrics = this._tierMetrics(name, p, tier, nowMs);
    if (!metrics || !metrics.available) return false;
    if (tier.platform === 'flow') return metrics.remaining >= n;
    return true;
  }

  /** Finish one account before starting on the next: the fewest pictures left goes first. */
  _orderProfiles(items, tier, activeChats) {
    const inChat = (item) => (tier.preferNonActiveChat && activeChats.has(item.name) ? 1 : 0);
    // Gemini Web has no count, so there the first account stays first until it runs out.
    return [...items].sort((a, b) => inChat(a) - inChat(b) || a.metrics.remaining - b.metrics.remaining);
  }

  selectCandidates(request = {}, nowMs = Date.now()) {
    const model = request && request.model ? String(request.model) : 'image-auto';
    if (RETIRED_MODELS.has(model)) {
      throw new MediaGatewayError(`Model ${model} is retired and cannot be used`, {
        status: 400,
        code: 'retired_model'
      });
    }
    if (!KNOWN_MODELS.has(model)) {
      throw new MediaGatewayError(`Unknown media model: ${model}`, {
        status: 400,
        code: 'invalid_model'
      });
    }

    if (model === 'antigravity/nano-banana-pro') {
      const ag = this.ledger.getAntigravityState(nowMs);
      if (!ag.eligible) {
        throw new MediaGatewayError('No eligible profile has remaining quota', {
          status: 429,
          code: 'media_quota_exhausted',
          details: { model, resolution: '1K', status: ag.status }
        });
      }
      return [
        {
          platform: 'antigravity',
          profile: 'antigravity',
          workerModel: 'antigravity/nano-banana-pro',
          pool: 'antigravity:weekly',
          plan: 'ANTIGRAVITY',
          resolution: '1K'
        }
      ];
    }

    const resolutionWas2K = String((request && request.resolution) || '').toUpperCase() === '2K';
    const resolution =
      model === 'nano-banana-3-2k' || model === 'flow/nano-banana-3-2k' || resolutionWas2K ? '2K' : '1K';
    const n = requestedCount(request && request.n);
    const profiles = (this.ledger && this.ledger.state && this.ledger.state.profiles) || {};
    const tiers = buildTiers(model, resolution);
    const flowHold = this.ledger.getFlowHold(null, nowMs);

    const explicitName = request && request.profile != null && request.profile !== '' ? String(request.profile) : null;
    if (explicitName) {
      const p = profiles[explicitName];
      if (!p) {
        throw new MediaGatewayError(`Profile not found: ${explicitName}`, {
          status: 404,
          code: 'profile_not_found',
          details: { profile: explicitName }
        });
      }
      if (p.needs_login) {
        throw new MediaGatewayError(`Profile ${explicitName} needs login`, {
          status: 409,
          code: 'needs_login',
          details: { profile: explicitName }
        });
      }
      if (this.busyProfiles.has(explicitName)) {
        throw new MediaGatewayError(`Profile ${explicitName} is locked by another request`, {
          status: 409,
          code: 'profile_locked',
          details: { profile: explicitName }
        });
      }
      const planTier = tiers.find((tier) => tier.plans.includes(p.plan));
      if (!planTier) {
        throw new MediaGatewayError(`Plan ${p.plan} is not eligible for ${model} at ${resolution}`, {
          status: 400,
          code: 'plan_ineligible',
          details: { profile: explicitName, plan: p.plan, model, resolution }
        });
      }
      let chosen = null;
      for (const tier of tiers) {
        if (!tier.plans.includes(p.plan)) continue;
        if (tier.platform === 'flow' && flowHold) continue;
        if (this._profileCanServe(explicitName, p, tier, n, nowMs)) {
          chosen = tier;
          break;
        }
      }
      if (!chosen) {
        if (flowHold && tiers.some((tier) => tier.platform === 'flow' && tier.plans.includes(p.plan))) {
          throw this._flowHoldError(flowHold);
        }
        throw new MediaGatewayError('No eligible profile has remaining quota', {
          status: 429,
          code: 'media_quota_exhausted',
          details: { profile: explicitName, model, resolution }
        });
      }
      return [
        {
          platform: chosen.platform,
          profile: explicitName,
          workerModel: chosen.workerModel,
          pool: chosen.pool,
          plan: p.plan,
          resolution: chosen.resolution
        }
      ];
    }

    const activeChats = this._activeChatSet();
    const candidates = [];
    for (const tier of tiers) {
      if (tier.platform === 'flow' && flowHold) continue;
      const eligible = [];
      for (const name of Object.keys(profiles)) {
        const p = profiles[name];
        if (!p || p.needs_login) continue;
        if (this.busyProfiles.has(name)) continue;
        if (!tier.plans.includes(p.plan)) continue;
        const metrics = this._tierMetrics(name, p, tier, nowMs);
        if (!metrics || !metrics.available) continue;
        if (tier.platform === 'flow' && metrics.remaining < n) continue;
        eligible.push({ name, plan: p.plan, metrics });
      }
      if (!eligible.length) continue;
      const ordered = this._orderProfiles(eligible, tier, activeChats);
      for (const item of ordered) {
        candidates.push({
          platform: tier.platform,
          profile: item.name,
          workerModel: tier.workerModel,
          pool: tier.pool,
          plan: item.plan,
          resolution: tier.resolution
        });
      }
    }

    if (
      (model === 'image-auto' || (model === 'nano-banana-3' && resolution !== '2K')) &&
      this.ledger.getAntigravityState(nowMs).eligible
    ) {
      candidates.push({
        platform: 'antigravity',
        profile: 'antigravity',
        workerModel: 'antigravity/nano-banana-pro',
        pool: 'antigravity:weekly',
        plan: 'ANTIGRAVITY',
        resolution: '1K'
      });
    }

    if (!candidates.length) {
      if (flowHold && tiers.some((t) => t.platform === 'flow')) throw this._flowHoldError(flowHold);
      throw new MediaGatewayError('No eligible profile has remaining quota', {
        status: 429,
        code: 'media_quota_exhausted',
        details: { model, resolution, n }
      });
    }
    return candidates;
  }

  /** Google refused this account for unusual activity: Flow stays shut for a day. */
  _flowHoldError(hold) {
    return new MediaGatewayError(
      `Google refused ${hold.profile} for unusual activity, so Flow is paused until ${hold.until}.`,
      { status: 503, code: 'flow_on_hold', details: hold }
    );
  }

  /** One refusal stops every account: trying the next one would be dodging Google's check. */
  _assertVideoNotHeld(nowMs) {
    const hold = this.ledger.getVideoHold(null, nowMs);
    if (!hold) return;
    throw new MediaGatewayError(
      `Google refused ${hold.profile} for unusual activity, so video is paused until ${hold.until}. Make the clip in Flow by hand.`,
      { status: 503, code: 'video_on_hold', details: hold }
    );
  }

  planVideoCandidates(req = {}, nowMs = Date.now()) {
    const model = req.model || 'flow/omni-flash-1.2';
    const aspectRatio = req.aspect_ratio || '16:9';
    const resolution = req.resolution || '720p';
    const duration =
      req.duration === undefined ? (model === 'flow/veo-3.1-lite' ? 4 : 5) : req.duration;

    if (!VIDEO_MODELS.has(model)) throw invalidVideoRequest(`Unknown video model: ${model}`);
    if (!VIDEO_ASPECT_RATIOS.has(aspectRatio)) {
      throw invalidVideoRequest(`Unsupported video aspect ratio: ${aspectRatio}`);
    }

    estimateVideoCredits({ model, plan: 'AI_ULTRA', duration, resolution });

    const summary = this.ledger.getQuotaSummary(nowMs);
    const profiles = summary.profiles || {};
    const pinnedName = req.profile != null && req.profile !== '' ? String(req.profile) : null;
    this._assertVideoNotHeld(nowMs);

    if (pinnedName) {
      const p = profiles[pinnedName];
      if (!p || p.needs_login) {
        throw new MediaGatewayError(`Profile ${pinnedName} needs login`, {
          status: 409,
          code: 'needs_login',
          details: { profile: pinnedName }
        });
      }
      const credits = estimateVideoCredits({ model, plan: p.plan, duration, resolution });
      if (typeof p.flow_credits !== 'number' || p.flow_credits < credits) {
        throw new MediaGatewayError('All eligible Flow video credit pools are exhausted; paid overage is disabled', {
          status: 429,
          code: 'media_quota_exhausted',
          details: { profile: pinnedName, model, resolution, duration, required_credits: credits }
        });
      }
      return [
        {
          platform: 'flow',
          profile: p.profile,
          model,
          pool: 'flow:video_credits',
          plan: p.plan,
          resolution,
          aspect_ratio: aspectRatio,
          duration,
          estimated_credits: credits,
          available_credits: p.flow_credits
        }
      ];
    }

    const candidates = [];
    for (const p of Object.values(profiles)) {
      if (!p || p.needs_login) continue;
      if (typeof p.flow_credits !== 'number') continue;
      let credits;
      try {
        credits = estimateVideoCredits({ model, plan: p.plan, duration, resolution });
      } catch (err) {
        if (err && err.code === 'plan_ineligible') continue;
        throw err;
      }
      if (p.flow_credits < credits) continue;
      candidates.push({
        platform: 'flow',
        profile: p.profile,
        model,
        pool: 'flow:video_credits',
        plan: p.plan,
        resolution,
        aspect_ratio: aspectRatio,
        duration,
        estimated_credits: credits,
        available_credits: p.flow_credits
      });
    }

    candidates.sort((a, b) => {
      const aFree = a.plan === 'FREE' ? 0 : 1;
      const bFree = b.plan === 'FREE' ? 0 : 1;
      if (aFree !== bFree) return aFree - bFree;
      // Fewest credits first: finish one account before starting on the next.
      if (b.available_credits !== a.available_credits) return a.available_credits - b.available_credits;
      return String(a.profile).localeCompare(String(b.profile));
    });

    return candidates;
  }

  /** One Flow job at a time across all accounts, whatever it is: the next starts when the last has finished. */
  runFlow(job) {
    const run = this._flowQueue.then(job);
    this._flowQueue = run.catch(() => {});
    return run;
  }

  generateVideo(req = {}, nowMs, onStart = () => {}) {
    return this.runFlow(() => {
      onStart();
      return this._generateVideoNow(req, nowMs);
    });
  }

  async _generateVideoNow(req, nowMs = Date.now()) {
    const candidates = this.planVideoCandidates(req, nowMs);
    const pinned = req.profile != null && req.profile !== '';
    if (!candidates.length) {
      throw new MediaGatewayError('All eligible Flow video credit pools are exhausted; paid overage is disabled', {
        status: 429,
        code: 'media_quota_exhausted',
        details: { model: req.model || 'flow/omni-flash-1.2' }
      });
    }

    let lastError = null;
    for (const candidate of candidates) {
      try {
        const res = await this.workerClient.generateVideo({
          profile: candidate.profile,
          prompt: req.prompt,
          model: candidate.model,
          plan: candidate.plan,
          aspect_ratio: candidate.aspect_ratio,
          resolution: candidate.resolution,
          duration: candidate.duration,
          reference_images: req.reference_images,
          available_credits: candidate.available_credits
        });

        const creditsSpent =
          Number.isFinite(res && res.credits_spent) ? res.credits_spent : candidate.estimated_credits;
        const rec = this.ledger.recordVideoSuccess({
          profile: candidate.profile,
          creditsSpent,
          now: Date.now()
        });
        if (Number.isFinite(res && res.flow_credits)) {
          this.ledger.setFlowCredits(candidate.profile, res.flow_credits);
          rec.credits_remaining = res.flow_credits;
        }
        return {
          ...res,
          routing: {
            platform: 'flow',
            profile: candidate.profile,
            model: candidate.model,
            pool: 'flow:video_credits',
            credits_spent: creditsSpent,
            credits_remaining: rec.credits_remaining
          }
        };
      } catch (err) {
        const status = err && err.status;
        const code = err && err.code;
        const realCredits = err && err.details && err.details.flow_credits;
        if (Number.isFinite(realCredits)) this.ledger.setFlowCredits(candidate.profile, realCredits);
        if (code === 'unusual_activity') {
          this.ledger.holdVideo({ profile: candidate.profile, reason: err.details && err.details.google_code });
        }
        if (status === 403 || code === 'blocked_paid_action' || status === 422 || code === 'safety_filtered') {
          throw err;
        }
        if (pinned) throw err;
        if (status === 401) {
          this.ledger.setProfileNeedsLogin(candidate.profile, true, nowMs);
          continue;
        }
        if (status === 429 || status === 409) {
          lastError = err;
          continue;
        }
        throw err;
      }
    }

    if (lastError) throw lastError;
    throw new MediaGatewayError('All eligible Flow video credit pools are exhausted; paid overage is disabled', {
      status: 429,
      code: 'media_quota_exhausted'
    });
  }

  async generate(request = {}, nowMs, onStart = () => {}) {
    const job = () => {
      onStart();
      return this._generateNow(request, nowMs);
    };
    // These two never open Flow, so they do not wait for it.
    return /^(gemini-web|antigravity)\//.test(request.model) ? job() : this.runFlow(job);
  }

  async _generateNow(request, nowMs = Date.now()) {
    const candidates = this.selectCandidates(request, nowMs);
    const explicitProfile =
      request && request.profile != null && request.profile !== '' ? String(request.profile) : null;
    const n = requestedCount(request && request.n);
    const attempts = [];

    for (const candidate of candidates) {
      if (this.busyProfiles.has(candidate.profile)) {
        attempts.push({
          platform: candidate.platform,
          profile: candidate.profile,
          model: candidate.workerModel,
          pool: candidate.pool,
          status: 409,
          error: 'profile_locked'
        });
        if (explicitProfile) {
          throw new MediaGatewayError(`Profile ${candidate.profile} is locked by another request`, {
            status: 409,
            code: 'profile_locked',
            details: { profile: candidate.profile, attempts }
          });
        }
        continue;
      }

      this.busyProfiles.add(candidate.profile);
      try {
        if (!this.workerClient || typeof this.workerClient.generate !== 'function') {
          throw new MediaGatewayError('Worker client is not configured', {
            status: 503,
            code: 'worker_unavailable'
          });
        }

        const payload = {
          platform: candidate.platform,
          profile: candidate.profile,
          model: candidate.workerModel,
          prompt: request.prompt,
          plan: candidate.plan,
          resolution: candidate.resolution,
          aspect_ratio: request.aspect_ratio || '1:1',
          n,
          reference_images: Array.isArray(request.reference_images) ? request.reference_images : [],
          mode: 'Auto'
        };

        let result;
        try {
          result = await this.workerClient.generate(payload);
        } catch (err) {
          const status = err && Number.isFinite(Number(err.status)) ? Number(err.status) : null;
          const rawCode = String((err && (err.code || err.type || err.name)) || '').toLowerCase();
          const message = (err && err.message) || 'Worker request failed';
          const isQuota =
            status === 429 ||
            /quota/.test(rawCode) ||
            /exhaust/.test(rawCode) ||
            /ratelimit/.test(rawCode) ||
            /rate_limit/.test(rawCode);
          const isNeedsLogin = status === 401 || /login/.test(rawCode);
          const isLocked = status === 409 || /profile[_-]?lock|^lock(ed)?$|_locked$/.test(rawCode);
          const isSafety = status === 422 || /safety/.test(rawCode);
          const isBlockedPaid = status === 403 || /paid|blocked/.test(rawCode);
          const isUnusualActivity = rawCode === 'unusual_activity';

          if (isUnusualActivity) {
            if (candidate.platform === 'flow') {
              this.ledger.holdFlow({
                profile: candidate.profile,
                reason: (err && err.details && err.details.google_code) || message,
                nowMs
              });
            }
            if (err instanceof MediaGatewayError) throw err;
            throw new MediaGatewayError(message, {
              status: status || 503,
              code: 'unusual_activity',
              details: (err && err.details) || null
            });
          }

          if (isQuota) {
            this.ledger.markExhausted({
              profile: candidate.profile,
              pool: candidate.pool,
              platform: candidate.platform,
              resetsAt: extractResetsAt(err),
              reason: message,
              nowMs
            });
            attempts.push({
              platform: candidate.platform,
              profile: candidate.profile,
              model: candidate.workerModel,
              pool: candidate.pool,
              status: 429,
              error: 'quota_exhausted'
            });
            continue;
          }

          if (isNeedsLogin) {
            this.ledger.setProfileNeedsLogin(candidate.profile, true, nowMs);
            attempts.push({
              platform: candidate.platform,
              profile: candidate.profile,
              model: candidate.workerModel,
              pool: candidate.pool,
              status: 401,
              error: 'needs_login'
            });
            if (explicitProfile) {
              throw new MediaGatewayError(`Profile ${candidate.profile} needs login`, {
                status: 409,
                code: 'needs_login',
                details: { profile: candidate.profile, attempts }
              });
            }
            continue;
          }

          if (isLocked) {
            attempts.push({
              platform: candidate.platform,
              profile: candidate.profile,
              model: candidate.workerModel,
              pool: candidate.pool,
              status: 409,
              error: 'profile_locked'
            });
            if (explicitProfile) {
              throw new MediaGatewayError(`Profile ${candidate.profile} is locked by another request`, {
                status: 409,
                code: 'profile_locked',
                details: { profile: candidate.profile, attempts }
              });
            }
            continue;
          }

          if (isSafety) {
            if (err instanceof MediaGatewayError) throw err;
            throw new MediaGatewayError(message, {
              status: status || 422,
              code: 'safety_filtered',
              details: (err && err.details) || null
            });
          }

          if (isBlockedPaid) {
            if (err instanceof MediaGatewayError) throw err;
            throw new MediaGatewayError(message, {
              status: status || 403,
              code: 'blocked_paid_action',
              details: (err && err.details) || null
            });
          }

          if (status === 400) {
            if (err instanceof MediaGatewayError) throw err;
            throw new MediaGatewayError(message, {
              status: 400,
              code: (err && err.code) || 'invalid_request',
              details: (err && err.details) || null
            });
          }

          if (err instanceof MediaGatewayError) throw err;
          throw new MediaGatewayError(message, {
            status: status || 500,
            code: (err && err.code) || 'media_error',
            details: (err && err.details) || null
          });
        }

        const jobId = (result && (result.job_id || result.jobId || result.id)) || null;
        this.ledger.recordSuccess({
          profile: candidate.profile,
          pool: candidate.pool,
          count: n,
          jobId,
          nowMs
        });
        return {
          ...(result && typeof result === 'object' ? result : {}),
          routing: {
            platform: candidate.platform,
            profile: candidate.profile,
            model: candidate.workerModel,
            pool: candidate.pool,
            attempts
          }
        };
      } finally {
        this.busyProfiles.delete(candidate.profile);
      }
    }

    throw new MediaGatewayError('All eligible media pools are exhausted; paid overage is disabled', {
      status: 429,
      code: 'media_quota_exhausted',
      details: { attempts }
    });
  }
}

module.exports = {
  MediaGatewayError,
  RETIRED_MODELS,
  KNOWN_MODELS,
  VIDEO_MODELS,
  estimateVideoCredits,
  createHttpWorkerClient,
  MediaRouter
};
