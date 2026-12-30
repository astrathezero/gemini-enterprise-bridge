'use strict';

/* Gemini Bridge control panel — talks to the local cli.js server. */

const els = {
  bridgePill: document.getElementById('bridgePill'),
  bridgePillText: document.getElementById('bridgePillText'),
  serverLine: document.getElementById('serverLine'),
  installBtn: document.getElementById('installBtn'),
  statPlatform: document.getElementById('statPlatform'),
  statModel: document.getElementById('statModel'),
  statSafety: document.getElementById('statSafety'),
  statUptime: document.getElementById('statUptime'),
  statFiles: document.getElementById('statFiles'),
  statQueue: document.getElementById('statQueue'),
  statSession: document.getElementById('statSession'),
  openTabBtn: document.getElementById('openTabBtn'),
  messages: document.getElementById('messages'),
  emptyState: document.getElementById('emptyState'),
  emptyPlatform: document.getElementById('emptyPlatform'),
  composer: document.getElementById('composer'),
  promptInput: document.getElementById('promptInput'),
  sendBtn: document.getElementById('sendBtn'),
  fileInput: document.getElementById('fileInput'),
  fileChip: document.getElementById('fileChip'),
  clearChat: document.getElementById('clearChat'),
  activityList: document.getElementById('activityList'),
  activityCount: document.getElementById('activityCount'),
  endpointBase: document.getElementById('endpointBase'),
  clock: document.getElementById('clock'),
  toast: document.getElementById('toast'),
  consoleTab: document.getElementById('consoleTab'),
  quotaTab: document.getElementById('quotaTab'),
  consoleView: document.getElementById('consoleView'),
  quotaView: document.getElementById('quotaView'),
  quotaUpdatedAt: document.getElementById('quotaUpdatedAt'),
  quotaRefreshBtn: document.getElementById('quotaRefreshBtn'),
  quotaProbeBtn: document.getElementById('quotaProbeBtn'),
  quotaStatus: document.getElementById('quotaStatus'),
  qReadyProfiles: document.getElementById('qReadyProfiles'),
  qNb31k: document.getElementById('qNb31k'),
  qNb32k: document.getElementById('qNb32k'),
  qNb2Shared: document.getElementById('qNb2Shared'),
  qVideoCredits: document.getElementById('qVideoCredits'),
  needsLoginCard: document.getElementById('needsLoginCard'),
  needsLoginCount: document.getElementById('needsLoginCount'),
  needsLoginList: document.getElementById('needsLoginList'),
  flowProfilesCount: document.getElementById('flowProfilesCount'),
  flowProfilesList: document.getElementById('flowProfilesList'),
  geminiWebPill: document.getElementById('geminiWebPill'),
  geminiWebPillText: document.getElementById('geminiWebPillText'),
  geminiWebBody: document.getElementById('geminiWebBody'),
  antigravityPill: document.getElementById('antigravityPill'),
  antigravityPillText: document.getElementById('antigravityPillText'),
  antigravityBody: document.getElementById('antigravityBody'),
  modelsCount: document.getElementById('modelsCount'),
  mediaModelsList: document.getElementById('mediaModelsList')
};

const state = {
  connected: false,
  platform: 'Gemini',
  model: 'gemini-web',
  safeMode: true,
  pending: false,
  queueDepth: 0,
  stagedFiles: [],
  session: null,
  extensionBackground: false,
  activitySeq: -1,
  busy: false,
  attachment: null,
  serverReachable: false,
  view: 'console',
  quota: null,
  models: null,
  quotaLoading: false,
  quotaError: null
};

/* ---------------- helpers ---------------- */

function toast(message, bad) {
  els.toast.textContent = message;
  els.toast.classList.toggle('bad', !!bad);
  els.toast.classList.add('show');
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => els.toast.classList.remove('show'), 3200);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function relativeTime(ts) {
  const diff = Math.max(0, Date.now() - ts);
  if (diff < 1500) return 'just now';
  if (diff < 60000) return `${Math.round(diff / 1000)}s ago`;
  if (diff < 3600000) return `${Math.round(diff / 60000)}m ago`;
  return `${Math.round(diff / 3600000)}h ago`;
}

function formatDuration(ms) {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function formatNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString() : '—';
}

function formatTs(value) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

function statusPill(text, stateName) {
  const pill = el('span', 'pill');
  pill.dataset.state = stateName;
  const dot = el('span', 'dot');
  dot.setAttribute('aria-hidden', 'true');
  pill.append(dot, el('span', '', text));
  return pill;
}

async function fetchJson(url) {
  const res = await fetch(url, { cache: 'no-store' });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const message = (data && data.error && data.error.message) || `Request failed (HTTP ${res.status})`;
    throw new Error(message);
  }
  if (!data) throw new Error('Invalid JSON response');
  return data;
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const message = (data && data.error && data.error.message) || `Request failed (HTTP ${res.status})`;
    throw new Error(message);
  }
  return data || {};
}

/* ---------------- status ---------------- */

function pillState() {
  if (!state.serverReachable) return ['down', 'server offline'];
  if (state.connected) return ['up', `bridge live · ${state.platform}`];
  return ['wait', 'waiting for tab'];
}

function renderStatus() {
  const [pill, label] = pillState();
  els.bridgePill.dataset.state = pill;
  els.bridgePillText.textContent = label;

  els.statPlatform.textContent = state.platform || '—';
  els.statModel.textContent = state.model || '—';
  els.statSafety.textContent = state.safeMode ? 'humanized' : 'fast';
  els.statUptime.textContent = formatDuration(state.uptimeMs || 0);
  els.statFiles.textContent = String(state.stagedFiles.length);
  els.statQueue.textContent = state.pending ? 'processing' : state.queueDepth > 0 ? `${state.queueDepth} waiting` : 'idle';

  els.emptyPlatform.textContent = state.platform || 'Gemini';

  const strip = els.statSession.parentElement;
  const session = state.session || {};
  if (!state.connected) {
    els.statSession.textContent = 'no webchat tab open';
    strip.dataset.state = 'out';
  } else if (session.signedIn === true) {
    els.statSession.textContent = `real Chrome profile${session.account ? ' · ' + session.account : ' · signed in'}`;
    strip.dataset.state = 'in';
  } else if (session.signedIn === false) {
    els.statSession.textContent = 'not signed in — sign in inside the Chrome tab';
    strip.dataset.state = 'out';
  } else {
    els.statSession.textContent = 'signed-in state unknown for this platform';
    strip.dataset.state = '';
  }

  els.openTabBtn.textContent = state.connected ? 'Focus webchat tab' : 'Open webchat tab';
  els.openTabBtn.disabled = !state.extensionBackground;
  els.endpointBase.textContent = `http://localhost:${state.port || 8765}/v1`;
  els.serverLine.textContent = state.connected
    ? `${state.platform} tab connected · ${state.model}`
    : state.serverReachable
      ? 'server online · open the webchat tab'
      : 'cannot reach the local server';
}

function applyStatus(data) {
  state.serverReachable = true;
  state.connected = !!data.connected;
  state.platform = data.platform || 'Gemini';
  state.model = data.model || 'gemini-web';
  state.safeMode = data.safeMode !== false;
  state.pending = !!data.pending;
  state.queueDepth = data.queueDepth || 0;
  state.stagedFiles = Array.isArray(data.stagedFiles) ? data.stagedFiles : [];
  state.session = data.session || null;
  state.extensionBackground = !!data.extensionBackground;
  state.port = data.port || 8765;
  state.uptimeMs = data.uptimeMs || 0;

  renderStatus();

  if (typeof data.activitySeq === 'number' && data.activitySeq !== state.activitySeq) {
    state.activitySeq = data.activitySeq;
    loadActivity();
  }
}

/* ---------------- streaming ---------------- */

function connect() {
  if (!('EventSource' in window)) {
    setInterval(pollStatus, 3000);
    pollStatus();
    return;
  }

  const source = new EventSource('/api/events');

  source.addEventListener('status', (event) => {
    try {
      applyStatus(JSON.parse(event.data));
    } catch (err) {
      /* ignore malformed frame */
    }
  });

  source.onopen = () => {
    state.serverReachable = true;
  };

  source.onerror = () => {
    state.serverReachable = false;
    state.connected = false;
    renderStatus();
    // EventSource reconnects on its own; this only reflects the UI state.
  };
}

async function pollStatus() {
  try {
    const res = await fetch('/api/status', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    applyStatus(await res.json());
  } catch (err) {
    state.serverReachable = false;
    state.connected = false;
    renderStatus();
  }
}

/* ---------------- chat ---------------- */

function appendMessage(role, text, meta) {
  if (els.emptyState) els.emptyState.remove();

  const wrap = el('div', `msg ${role}`);
  const head = el('div', 'meta');
  head.appendChild(el('span', '', role === 'user' ? 'You' : role === 'error' ? 'Bridge error' : state.platform || 'Bridge'));
  if (meta) head.appendChild(el('span', '', meta));

  const bubble = el('div', 'bubble', text);
  wrap.append(head, bubble);
  els.messages.appendChild(wrap);
  els.messages.scrollTop = els.messages.scrollHeight;
  return wrap;
}

function showTyping() {
  const wrap = el('div', 'msg agent');
  const head = el('div', 'meta');
  head.appendChild(el('span', '', `${state.platform || 'Bridge'} · working`));
  const bubble = el('div', 'bubble typing');
  bubble.append(el('i'), el('i'), el('i'));
  wrap.append(head, bubble);
  els.messages.appendChild(wrap);
  els.messages.scrollTop = els.messages.scrollHeight;
  return wrap;
}

function setBusy(busy) {
  state.busy = busy;
  els.sendBtn.disabled = busy;
  els.sendBtn.textContent = busy ? 'Working…' : 'Send';
}

function fileToPayload(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const base64 = result.includes(',') ? result.split(',')[1] : result;
      resolve({ name: file.name, type: file.type || 'application/octet-stream', data: base64 });
    };
    reader.onerror = () => reject(reader.error || new Error('Could not read file'));
    reader.readAsDataURL(file);
  });
}

async function sendPrompt(text) {
  if (!text.trim() && !state.attachment) return;

  const label = state.attachment ? ` · 📎 ${state.attachment.name}` : '';
  appendMessage('user', text.trim() + label, new Date().toLocaleTimeString());

  const typing = showTyping();
  setBusy(true);

  try {
    const files = state.attachment ? [state.attachment] : [];
    const res = await fetch('/api/prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: text.trim(), files })
    });
    const data = await res.json().catch(() => ({}));
    typing.remove();

    if (!res.ok) {
      const message = (data.error && data.error.message) || `Request failed (HTTP ${res.status})`;
      appendMessage('error', message);
      state.serverReachable = res.status !== 503;
    } else {
      appendMessage('agent', data.text || '(empty response)', `${((data.elapsedMs || 0) / 1000).toFixed(1)}s`);
    }
  } catch (err) {
    typing.remove();
    appendMessage('error', err.message || 'Network error');
    state.serverReachable = false;
  } finally {
    setBusy(false);
    clearAttachment();
    renderStatus();
    pollStatus();
  }
}
/* ---------------- activity ---------------- */

function activityItem(entry) {
  const item = el('li', 'activity-item');

  const top = el('div', 'activity-top');
  const tag = el('span', `tag ${entry.type || 'system'}`, entry.type || 'event');
  top.appendChild(tag);

  if (entry.source) top.appendChild(el('span', '', `via ${entry.source}`));
  top.appendChild(el('span', '', relativeTime(entry.at || Date.now())));

  const body = el('div', 'activity-body');

  let text = '';
  if (entry.type === 'error') text = entry.message || 'unknown error';
  else if (entry.response) text = `${entry.prompt ? entry.prompt + ' → ' : ''}${entry.response}`;
  else text = entry.prompt || entry.message || JSON.stringify(entry);

  if (entry.elapsedMs) {
    const top2 = el('span', 'mono tiny', ` ${(entry.elapsedMs / 1000).toFixed(1)}s`);
    body.appendChild(document.createTextNode(text));
    body.appendChild(top2);
  } else {
    body.textContent = text;
  }

  item.append(top, body);
  return item;
}

async function loadActivity() {
  try {
    const res = await fetch('/api/activity', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    const entries = (data.entries || []).slice(0, 40);

    els.activityList.textContent = '';
    if (!entries.length) {
      els.activityList.appendChild(
        el('li', 'activity-empty', 'No traffic yet. SDK calls, uploads and console prompts show up here.')
      );
    } else {
      entries.forEach((entry) => els.activityList.appendChild(activityItem(entry)));
    }
    els.activityCount.textContent = `${entries.length} event${entries.length === 1 ? '' : 's'}`;
  } catch (err) {
    /* offline: keep the last render */
  }
}

/* ---------------- media quota ---------------- */

const FLOW_POOLS = [
  ['flow:nb3_1k', 'NB3 1K'],
  ['flow:nb3_2k', 'NB3 2K'],
  ['flow:nb2_shared', 'NB2 Shared'],
  ['flow:upscale_2k', 'Upscale 2K']
];

function setQuotaStatus(message, stateName) {
  els.quotaStatus.textContent = message || '';
  if (stateName) els.quotaStatus.dataset.state = stateName;
  else delete els.quotaStatus.dataset.state;
}

function meterRow(label, pool) {
  const p = pool || {};
  const used = typeof p.used === 'number' && Number.isFinite(p.used) ? p.used : 0;
  const limit = typeof p.limit === 'number' && Number.isFinite(p.limit) ? p.limit : 0;
  const remaining = typeof p.remaining === 'number' && Number.isFinite(p.remaining) ? p.remaining : null;

  const row = el('div', 'meter-row');
  const top = el('div', 'meter-top');
  top.appendChild(el('span', 'meter-label', label));
  top.appendChild(el('span', 'meter-value', `${formatNumber(used)} / ${formatNumber(limit)}`));
  row.appendChild(top);

  const track = el('div', 'meter-track');
  const fill = el('div', 'meter-fill');
  const usedPct = limit > 0 ? Math.min(100, Math.max(0, (used / limit) * 100)) : 0;
  fill.style.width = `${usedPct}%`;
  let level = 'bad';
  if (limit > 0 && remaining != null) {
    const ratio = remaining / limit;
    if (ratio > 0.5) level = 'ok';
    else if (ratio > 0.25) level = 'warn';
  }
  fill.dataset.level = level;
  fill.setAttribute('aria-hidden', 'true');
  track.appendChild(fill);
  row.appendChild(track);

  const meta = el('div', 'meter-meta');
  meta.appendChild(el('span', '', `remaining ${remaining == null ? '—' : formatNumber(remaining)}`));
  meta.appendChild(el('span', '', p.resets_at ? `resets ${formatTs(p.resets_at)}` : 'no reset scheduled'));
  row.appendChild(meta);
  return row;
}

function flowProfileCard(profile) {
  const card = el('div', 'profile-card');
  const head = el('div', 'profile-head');
  head.appendChild(el('span', 'profile-name', profile.profile || '—'));
  if (profile.plan) head.appendChild(el('span', 'plan-badge', String(profile.plan)));
  head.appendChild(statusPill(profile.needs_login ? 'needs login' : 'ready', profile.needs_login ? 'down' : 'up'));
  card.appendChild(head);

  const credits = el('div', 'profile-credits');
  credits.appendChild(document.createTextNode('Flow video credits: '));
  credits.appendChild(el('strong', 'num', formatNumber(profile.flow_credits)));
  card.appendChild(credits);

  const pools = profile.pools || {};
  FLOW_POOLS.forEach(([key, label]) => card.appendChild(meterRow(label, pools[key])));
  return card;
}

function loginRow(profile) {
  const row = el('li', 'login-row');
  row.appendChild(el('span', 'profile-name', profile.profile || '—'));
  if (profile.plan) row.appendChild(el('span', 'plan-badge', String(profile.plan)));
  row.appendChild(el('span', 'spacer'));
  const status = el('span', 'login-status', '');
  const btn = el('button', 'btn small', 'Login');
  btn.type = 'button';
  btn.addEventListener('click', () => triggerProfileLogin(profile.profile, btn, status));
  row.append(status, btn);
  return row;
}

function gwMetric(label, status, resetsAt) {
  const wrap = el('span');
  wrap.appendChild(document.createTextNode(`${label} `));
  const value = el('b', '', status || 'unknown');
  value.dataset.status = status || 'unknown';
  wrap.appendChild(value);
  if (resetsAt) wrap.appendChild(document.createTextNode(` · resets ${formatTs(resetsAt)}`));
  return wrap;
}

function gwValue(label, value) {
  const wrap = el('span');
  wrap.appendChild(document.createTextNode(`${label} `));
  wrap.appendChild(el('b', '', value == null || value === '' ? '—' : String(value)));
  return wrap;
}

function capacityText(capacity) {
  if (!capacity || typeof capacity !== 'object') return '';
  const parts = [];
  if (capacity.unit) parts.push(String(capacity.unit).replace(/_/g, ' '));
  Object.entries(capacity).forEach(([key, value]) => {
    if (key === 'unit' || key === 'shared_with' || key === 'capabilities') return;
    const label = key.replace(/_/g, ' ');
    if (typeof value === 'number') {
      parts.push(`${label} ${formatNumber(value)}`);
    } else if (typeof value === 'boolean') {
      parts.push(`${label} ${value ? 'yes' : 'no'}`);
    } else if (typeof value === 'string') {
      parts.push(`${label} ${value.replace(/_/g, ' ')}`);
    } else if (Array.isArray(value)) {
      parts.push(`${label} ${value.join(', ')}`);
    } else if (value && typeof value === 'object') {
      const inner = Object.entries(value)
        .map(([k, v]) => `${k} ${typeof v === 'object' ? JSON.stringify(v) : v}`)
        .join(', ');
      if (inner) parts.push(`${label} ${inner}`);
    }
  });
  return parts.join(' · ');
}

function renderModels() {
  const models = Array.isArray(state.models) ? state.models : [];
  els.mediaModelsList.textContent = '';
  els.modelsCount.textContent = `${models.length} model${models.length === 1 ? '' : 's'}`;
  if (!models.length) {
    els.mediaModelsList.appendChild(el('p', 'empty-note', 'No models reported.'));
    return;
  }
  models.forEach((model) => {
    const item = el('div', 'model-item');
    const top = el('div', 'model-top');
    const type = model.type || 'model';
    top.appendChild(el('span', 'model-id', String(model.id || 'unknown')));
    const badge = el('span', 'type-badge', type);
    badge.dataset.type = type;
    top.appendChild(badge);
    item.appendChild(top);

    const meta = el('div', 'model-meta');
    if (model.platform) meta.appendChild(el('span', '', String(model.platform)));
    if (Array.isArray(model.resolutions) && model.resolutions.length) {
      meta.appendChild(el('span', '', model.resolutions.join(' / ')));
    }
    if (meta.childNodes.length) item.appendChild(meta);

    const cap = capacityText(model.remaining_capacity);
    if (cap) item.appendChild(el('div', 'model-capacity', cap));
    els.mediaModelsList.appendChild(item);
  });
}

function renderGeminiWeb(gw, entries) {
  const platform = gw || {};
  const status = platform.status || 'unknown';
  els.geminiWebPill.dataset.state = status === 'available' ? 'up' : status === 'exhausted' ? 'down' : 'wait';
  els.geminiWebPillText.textContent = status;
  els.geminiWebBody.textContent = '';

  const summary = el('div', 'gw-summary');
  summary.appendChild(el('span', 'num', `${formatNumber(platform.available_profiles)} available`));
  summary.appendChild(el('span', 'num', `${formatNumber(platform.exhausted_profiles)} exhausted`));
  els.geminiWebBody.appendChild(summary);

  if (Array.isArray(platform.shared_with) && platform.shared_with.length) {
    els.geminiWebBody.appendChild(
      el('p', 'gw-note', `Shared compute pool with ${platform.shared_with.join(', ')}.`)
    );
  }

  const list = el('div', 'gw-list');
  if (!entries.length) {
    list.appendChild(el('p', 'empty-note', 'No profiles reported.'));
  }
  entries.forEach((profile) => {
    const row = el('div', 'gw-row');
    const head = el('div', 'gw-row-head');
    head.appendChild(el('span', 'profile-name', profile.profile || '—'));
    if (profile.plan) head.appendChild(el('span', 'plan-badge', String(profile.plan)));
    row.appendChild(head);

    const gem = profile.gemini_web || {};
    const compute = gem.compute_5h || {};
    const weekly = gem.weekly || {};
    const metrics = el('div', 'gw-metrics');
    metrics.appendChild(gwMetric('5h', compute.status, compute.resets_at));
    metrics.appendChild(gwMetric('weekly', weekly.status, weekly.resets_at));
    metrics.appendChild(gwValue('download', gem.download_resolution));
    metrics.appendChild(gwValue('batch', gem.batch_limit));
    row.appendChild(metrics);
    list.appendChild(row);
  });
  els.geminiWebBody.appendChild(list);
}

function renderAntigravity(ag) {
  const data = ag || {};
  const status = data.status || 'not_configured';
  els.antigravityPill.dataset.state = status === 'available' ? 'up' : status === 'exhausted' ? 'down' : 'wait';
  els.antigravityPillText.textContent = status.replace(/_/g, ' ');
  els.antigravityBody.textContent = '';

  const pct =
    typeof data.remaining_pct === 'number' && Number.isFinite(data.remaining_pct) ? data.remaining_pct : null;
  const minPct =
    typeof data.min_threshold_pct === 'number' && Number.isFinite(data.min_threshold_pct)
      ? data.min_threshold_pct
      : 25;

  const meta = el('div', 'ag-meta');
  meta.appendChild(el('span', 'num', pct == null ? '— remaining' : `${formatNumber(pct)}% remaining`));
  const badge = el('span', 'ag-badge', data.eligible ? 'eligible' : 'not eligible');
  badge.dataset.eligible = String(Boolean(data.eligible));
  meta.appendChild(badge);
  meta.appendChild(el('span', '', data.resets_at ? `resets ${formatTs(data.resets_at)}` : 'no reset scheduled'));
  els.antigravityBody.appendChild(meta);

  const row = el('div', 'meter-row');
  const track = el('div', 'meter-track has-threshold');
  const fill = el('div', 'meter-fill');
  fill.style.width = `${Math.min(100, Math.max(0, pct == null ? 0 : pct))}%`;
  let level = 'bad';
  if (pct != null) {
    if (pct > 50) level = 'ok';
    else if (pct > minPct) level = 'warn';
  }
  fill.dataset.level = level;
  fill.setAttribute('aria-hidden', 'true');
  track.appendChild(fill);
  const mark = el('div', 'threshold-mark');
  mark.style.left = `${minPct}%`;
  mark.setAttribute('aria-hidden', 'true');
  track.appendChild(mark);
  row.appendChild(track);

  const caption = el('div', 'meter-meta');
  caption.appendChild(el('span', '', `${formatNumber(minPct)}% minimum threshold`));
  caption.appendChild(el('span', '', data.checked_at ? `checked ${formatTs(data.checked_at)}` : 'not checked'));
  row.appendChild(caption);
  els.antigravityBody.appendChild(row);
}

function renderQuota() {
  const quota = state.quota;
  if (!quota) return;
  const platforms = quota.platforms || {};
  const flow = platforms.flow || {};
  const pools = flow.pools || {};
  const profiles = quota.profiles || {};
  const entries = Object.values(profiles).filter(Boolean);

  els.quotaUpdatedAt.textContent = quota.generated_at ? `Updated ${formatTs(quota.generated_at)}` : 'never updated';

  els.qReadyProfiles.textContent = `${formatNumber(flow.profiles_ready)} / ${formatNumber(flow.profiles_total)}`;
  els.qNb31k.textContent = formatNumber(pools['flow:nb3_1k'] && pools['flow:nb3_1k'].remaining);
  els.qNb32k.textContent = formatNumber(pools['flow:nb3_2k'] && pools['flow:nb3_2k'].remaining);
  els.qNb2Shared.textContent = formatNumber(pools['flow:nb2_shared'] && pools['flow:nb2_shared'].remaining);

  const credits = (flow.video_credits || [])
    .map((entry) => (entry && typeof entry.credits === 'number' && Number.isFinite(entry.credits) ? entry.credits : null))
    .filter((value) => value != null);
  els.qVideoCredits.textContent = credits.length ? formatNumber(credits.reduce((sum, value) => sum + value, 0)) : '—';

  const needsLogin = entries.filter((profile) => profile.needs_login);
  els.needsLoginCard.hidden = needsLogin.length === 0;
  els.needsLoginCount.textContent = `${needsLogin.length} profile${needsLogin.length === 1 ? '' : 's'}`;
  els.needsLoginList.textContent = '';
  needsLogin.forEach((profile) => els.needsLoginList.appendChild(loginRow(profile)));

  els.flowProfilesList.textContent = '';
  els.flowProfilesCount.textContent = `${entries.length} profile${entries.length === 1 ? '' : 's'}`;
  if (!entries.length) {
    els.flowProfilesList.appendChild(el('p', 'empty-note', 'No profiles reported.'));
  } else {
    entries.forEach((profile) => els.flowProfilesList.appendChild(flowProfileCard(profile)));
  }

  renderGeminiWeb(platforms.gemini_web, entries);
  renderAntigravity(platforms.antigravity);
  renderModels();
}

async function loadMediaQuota() {
  if (state.quotaLoading) return;
  state.quotaLoading = true;
  try {
    const [quota, models] = await Promise.all([
      fetchJson('/v1/media/quota'),
      fetchJson('/v1/media/models').catch((err) => ({ __error: err }))
    ]);
    state.quota = quota;
    state.quotaError = null;
    let modelsStale = false;
    if (models && !models.__error) {
      state.models = Array.isArray(models.data) ? models.data : [];
    } else {
      modelsStale = true;
    }
    renderQuota();
    if (modelsStale) {
      setQuotaStatus('Media quota updated, but the models catalog could not be refreshed — showing the last known catalog.', 'stale');
    } else {
      setQuotaStatus('', '');
    }
  } catch (err) {
    state.quotaError = (err && err.message) || 'Network error';
    if (state.quota) {
      renderQuota();
      setQuotaStatus(
        `Offline or server error (${state.quotaError}) — showing stale snapshot from ${formatTs(state.quota.generated_at)}.`,
        'stale'
      );
      if (state.quota.generated_at) {
        els.quotaUpdatedAt.textContent = `Updated ${formatTs(state.quota.generated_at)} (stale)`;
      }
    } else {
      setQuotaStatus(`Cannot load media quota: ${state.quotaError}`, 'error');
      els.quotaUpdatedAt.textContent = 'never updated';
    }
  } finally {
    state.quotaLoading = false;
  }
}

async function triggerProbe() {
  const btn = els.quotaProbeBtn;
  if (btn.disabled) return;
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Probing…';
  try {
    const data = await postJson('/v1/media/probe', {});
    if (data.quota) {
      state.quota = data.quota;
      state.quotaError = null;
      renderQuota();
    }
    let modelsRefreshed = false;
    try {
      const models = await fetchJson('/v1/media/models');
      state.models = Array.isArray(models.data) ? models.data : [];
      renderModels();
      modelsRefreshed = true;
    } catch (err) {
      /* keep the last known catalog */
    }
    if (modelsRefreshed) setQuotaStatus('', '');
    else setQuotaStatus('Probe completed, but the models catalog could not be refreshed.', 'stale');

    const results = data.probe && Array.isArray(data.probe.results) ? data.probe.results : null;
    toast(results ? `Probe complete · ${results.length} profile${results.length === 1 ? '' : 's'}` : 'Probe complete');
  } catch (err) {
    const message = (err && err.message) || 'Probe failed';
    toast(message, true);
    setQuotaStatus(`Probe failed: ${message}`, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

async function triggerProfileLogin(profile, btn, statusNode) {
  if (!profile || btn.disabled) return;
  btn.disabled = true;
  if (statusNode) statusNode.textContent = 'Opening login window…';
  try {
    const data = await postJson(`/v1/media/profiles/${encodeURIComponent(profile)}/login`, {
      timeout_seconds: 300
    });
    if (statusNode) statusNode.textContent = data.status || 'awaiting_manual_login';
    toast(`Login window requested for ${profile}`);
  } catch (err) {
    const message = (err && err.message) || 'Login request failed';
    if (statusNode) statusNode.textContent = message;
    toast(message, true);
  } finally {
    setTimeout(() => {
      btn.disabled = false;
    }, 4000);
  }
}

function setActiveView(view, persist) {
  const next = view === 'quota' ? 'quota' : 'console';
  state.view = next;
  els.consoleView.hidden = next !== 'console';
  els.quotaView.hidden = next !== 'quota';
  [els.consoleTab, els.quotaTab].forEach((tab) => {
    const active = tab.dataset.view === next;
    tab.setAttribute('aria-selected', active ? 'true' : 'false');
    tab.tabIndex = active ? 0 : -1;
  });
  if (persist !== false) {
    try {
      sessionStorage.setItem('gb-view', next);
    } catch (err) {
      /* storage unavailable */
    }
  }
  if (next === 'quota') loadMediaQuota();
}

/* ---------------- events ---------------- */

function clearAttachment() {
  state.attachment = null;
  els.fileInput.value = '';
  els.fileChip.hidden = true;
  els.fileChip.textContent = '';
}

els.composer.addEventListener('submit', (event) => {
  event.preventDefault();
  if (state.busy) return;
  const text = els.promptInput.value;
  if (!text.trim() && !state.attachment) return;
  els.promptInput.value = '';
  sendPrompt(text);
});

els.promptInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    els.composer.requestSubmit();
  }
});

els.fileInput.addEventListener('change', async () => {
  const file = els.fileInput.files && els.fileInput.files[0];
  if (!file) return clearAttachment();
  if (file.size > 20 * 1024 * 1024) {
    clearAttachment();
    toast('File is larger than 20 MB', true);
    return;
  }
  try {
    state.attachment = await fileToPayload(file);
    els.fileChip.hidden = false;
    els.fileChip.textContent = `${file.name} · ${(file.size / 1024).toFixed(0)} KB`;
  } catch (err) {
    clearAttachment();
    toast('Could not read that file', true);
  }
});

els.openTabBtn.addEventListener('click', async () => {
  els.openTabBtn.disabled = true;
  try {
    const res = await fetch('/api/open-tab', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: state.platform })
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      toast(data.platform ? `Bringing the ${data.platform} tab forward` : 'Tab requested');
    } else {
      toast(data.message || 'Extension background worker is not connected', true);
    }
  } catch (err) {
    toast('Cannot reach the local server', true);
  } finally {
    setTimeout(() => {
      els.openTabBtn.disabled = !state.extensionBackground;
    }, 2500);
  }
});

els.clearChat.addEventListener('click', () => {
  els.messages.textContent = '';
  const empty = el('div', 'empty');
  empty.id = 'emptyState';
  empty.append(el('p', '', 'Send a prompt to the webchat tab through the bridge.'));
  const hint = el('p', 'hint', 'The extension answers from the ');
  hint.appendChild(el('em', '', state.platform || 'Gemini'));
  hint.appendChild(document.createTextNode(' tab you keep signed in.'));
  empty.appendChild(hint);
  els.messages.appendChild(empty);
  els.emptyState = empty;
});

/* ---------------- view switch ---------------- */

els.consoleTab.addEventListener('click', () => setActiveView('console'));
els.quotaTab.addEventListener('click', () => setActiveView('quota'));
[els.consoleTab, els.quotaTab].forEach((tab) => {
  tab.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    const next = state.view === 'console' ? 'quota' : 'console';
    setActiveView(next);
    (next === 'quota' ? els.quotaTab : els.consoleTab).focus();
  });
});
els.quotaRefreshBtn.addEventListener('click', () => loadMediaQuota());
els.quotaProbeBtn.addEventListener('click', triggerProbe);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.view === 'quota') loadMediaQuota();
});

/* ---------------- install ---------------- */

let deferredInstall = null;

window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  deferredInstall = event;
  els.installBtn.hidden = false;
});

els.installBtn.addEventListener('click', async () => {
  if (!deferredInstall) return;
  deferredInstall.prompt();
  await deferredInstall.userChoice.catch(() => null);
  deferredInstall = null;
  els.installBtn.hidden = true;
});

window.addEventListener('appinstalled', () => {
  els.installBtn.hidden = true;
  toast('Installed — it now opens as its own window');
});

/* ---------------- boot ---------------- */

function startClock() {
  const tick = () => {
    els.clock.textContent = new Date().toLocaleTimeString();
  };
  tick();
  setInterval(tick, 1000);
}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      /* served over plain http on a non-localhost host: no SW, app still works */
    });
  });
}

let savedView = 'console';
try {
  savedView = sessionStorage.getItem('gb-view') || 'console';
} catch (err) {
  savedView = 'console';
}
setActiveView(savedView, false);

renderStatus();
connect();
pollStatus();
startClock();
setInterval(() => pollStatus(), 10000);
setInterval(() => {
  // Refresh "x ago" labels without refetching.
  if (state.activitySeq >= 0) loadActivity();
}, 30000);
setInterval(() => {
  if (state.view === 'quota' && !document.hidden) loadMediaQuota();
}, 30000);
