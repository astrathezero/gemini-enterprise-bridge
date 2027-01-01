/* Gemini Bridge — background service worker (MV3).
 *
 * This is the part that keeps working when no webchat tab is open:
 *   - wakes every minute on chrome.alarms (the service worker itself sleeps in between)
 *   - polls the local cli.js server for bridge state
 *   - paints the toolbar badge: ON / IDLE / OFF
 *   - optionally reopens the webchat tab when it was closed
 *   - clicking the icon opens the installable control panel (PWA)
 */

const DEFAULTS = {
  port: 8765,
  autoReopen: false,
  idleRefreshMinutes: 30,
  autoRefreshOnError: true,
  autoSelectSession: true,
  platform: 'Gemini'
};

const CHECK_ALARM = 'bridge-health';
const CHECK_PERIOD_MINUTES = 1;
const REOPEN_COOLDOWN_MS = 5 * 60 * 1000;
const RECOVER_COOLDOWN_MS = 60 * 1000;
const TAB_HEALTH_KEY = 'tabHealthState';
const AUTH_PERSIST_MS = 45000;
const IDLE_REFRESH_STAGGER_MS = 60000;
const RECOVER_BACKOFF_MAX = 8;

const WEBCHAT_URLS = {
  Gemini: 'https://gemini.google.com/app',
  'Gemini Enterprise': 'https://vertexaisearch.cloud.google/',
  ChatGPT: 'https://chatgpt.com/',
  Claude: 'https://claude.ai/new',
  'AI Pass': 'https://de.aipass.net/chat'
};

const PLATFORM_MATCHES = {
  Gemini: ['https://gemini.google.com/*'],
  'Gemini Enterprise': [
    'https://vertexaisearch.cloud.google/*',
    'https://*.vertexaisearch.cloud.google/*',
    'https://vertexaisearch.cloud.google.com/*'
  ],
  ChatGPT: ['https://chatgpt.com/*', 'https://chat.openai.com/*'],
  Claude: ['https://claude.ai/*'],
  'AI Pass': ['https://de.aipass.net/*']
};

const WEBCHAT_MATCHES = Object.values(PLATFORM_MATCHES).flat();

const ENTERPRISE_HOME_KEY = 'enterpriseHomeUrl';
const ENTERPRISE_LAST_ACCOUNT_KEY = 'enterpriseLastAccount';

function isEnterpriseHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return (
    h === 'vertexaisearch.cloud.google' ||
    h.endsWith('.vertexaisearch.cloud.google') ||
    h === 'vertexaisearch.cloud.google.com' ||
    h.endsWith('.vertexaisearch.cloud.google.com')
  );
}

function isEnterpriseAccountHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return isEnterpriseHost(h) || h === 'auth.cloud.google' || h.endsWith('.auth.cloud.google');
}

/** Normalizes the stored identity of the most recently signed-in Enterprise account. */
function normalizeEnterpriseAccount(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const clean = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');
  const updatedAt = Number(raw.updatedAt);
  const account = {
    label: clean(raw.label),
    name: clean(raw.name),
    email: clean(raw.email),
    id: clean(raw.id),
    updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : Date.now()
  };
  if (!account.label && !account.name && !account.email && !account.id) return null;
  return account;
}

/** Normalizes to <origin>[/u/N][/us|/eu|/global]/home/cid/<cid> (no query, no /r/session/... suffix). */
function enterpriseHomeUrlFrom(rawUrl) {
  try {
    const url = new URL(String(rawUrl || ''));
    if (!isEnterpriseHost(url.hostname)) return null;
    const match = url.pathname.match(/^((?:\/u\/\d+)?(?:\/(?:us|eu|global))?\/home\/cid\/[^/]+)(?:\/|$)/);
    return match ? `${url.origin}${match[1]}` : null;
  } catch {
    return null;
  }
}

async function resolveWebchatUrl(platform) {
  if (platform === 'Gemini Enterprise') {
    const stored = await chrome.storage.local.get({ [ENTERPRISE_HOME_KEY]: null });
    const remembered = enterpriseHomeUrlFrom(stored[ENTERPRISE_HOME_KEY]);
    if (remembered) return remembered;
  }
  return WEBCHAT_URLS[platform] || WEBCHAT_URLS.Gemini;
}

function isAuthRedirectUrl(rawUrl) {
  try {
    const url = new URL(String(rawUrl || ''));
    const host = url.hostname.toLowerCase();
    if (
      host === 'accounts.google.com' ||
      host.endsWith('.accounts.google.com') ||
      host === 'auth.cloud.google' ||
      host.endsWith('.auth.cloud.google') ||
      host === 'login.microsoftonline.com' ||
      host.endsWith('.login.microsoftonline.com') ||
      host === 'auth0.com' ||
      host.endsWith('.auth0.com') ||
      host === 'aipass.go.th' ||
      host.endsWith('.aipass.go.th')
    ) {
      return true;
    }
    const pathname = url.pathname.toLowerCase();
    if (host === 'de.aipass.net' && pathname.includes('/sign-in')) return true;
    return pathname.includes('/signin') || pathname.includes('/login');
  } catch {
    return false;
  }
}

function hostnameOf(rawUrl) {
  try {
    return new URL(String(rawUrl || '')).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function platformForWebchatUrl(rawUrl) {
  const host = hostnameOf(rawUrl);
  if (!host) return null;
  if (isEnterpriseHost(host)) return 'Gemini Enterprise';
  if (host.includes('gemini.google.com')) return 'Gemini';
  if (host.includes('chatgpt.com') || host.includes('chat.openai.com')) return 'ChatGPT';
  if (host.includes('claude.ai')) return 'Claude';
  if (host === 'de.aipass.net' || host.endsWith('.de.aipass.net')) return 'AI Pass';
  return null;
}

function cleanWebchatUrl(platform, rawUrl) {
  if (!rawUrl) return null;
  const host = hostnameOf(rawUrl);
  if (platform === 'Gemini Enterprise' || isEnterpriseHost(host)) {
    const home = enterpriseHomeUrlFrom(rawUrl);
    if (home) return home;
    try {
      const url = new URL(String(rawUrl));
      const match = url.pathname.match(/^(.+?\/home\/cid\/[^/]+)(?:\/|$)/);
      if (match) return `${url.origin}${match[1]}`;
    } catch {}
    return null;
  }
  try {
    const url = new URL(String(rawUrl));
    return `${url.origin}${url.pathname}`;
  } catch {
    return String(rawUrl).split(/[?#]/)[0] || null;
  }
}

function isErrorOrConfirmTitle(title) {
  const text = String(title || '');
  if (!text.trim()) return false;
  return Boolean(
    /Sign-in confirmation|Confirm sign-in|ยืนยันการลงชื่อเข้าใช้/i.test(text) ||
      /\bError\s+(?:400|401|403|404|405|408|5\d\d)\b/i.test(text) ||
      /405\s*Method Not Allowed/i.test(text) ||
      /That(?:['’]s| is) an error/i.test(text) ||
      /502\s+Bad Gateway/i.test(text) ||
      /503\s+Service Unavailable/i.test(text) ||
      /504\s+Gateway Time-?out/i.test(text) ||
      /Aw,?\s+Snap/i.test(text) ||
      /This site can(?:['’]t|not) be reached/i.test(text) ||
      /This page isn(?:['’]t| not) working/i.test(text) ||
      /หน้าเว็บนี้ไม่ทำงาน/.test(text) ||
      /ไม่สามารถเข้าถึงเว็บไซต์นี้/.test(text)
  );
}

async function getTabHealthState() {
  try {
    const stored = await chrome.storage.local.get({ [TAB_HEALTH_KEY]: {} });
    const state = stored && stored[TAB_HEALTH_KEY];
    return state && typeof state === 'object' && !Array.isArray(state) ? { ...state } : {};
  } catch {
    return {};
  }
}

async function setTabHealthState(state) {
  try {
    await chrome.storage.local.set({ [TAB_HEALTH_KEY]: state });
  } catch {}
}

function healthEntryFor(state, tabId) {
  const key = String(tabId);
  if (!state[key] || typeof state[key] !== 'object' || Array.isArray(state[key])) state[key] = {};
  return state[key];
}

function recordHealthyTabHealth(state, tabId, { platform, url, ping, now } = {}) {
  const at = Number.isFinite(now) ? now : Date.now();
  const entry = healthEntryFor(state, tabId);
  const clean = cleanWebchatUrl(platform, url);
  if (!entry.firstSeenAt) entry.firstSeenAt = at;
  entry.lastSeenAt = at;
  if (platform) entry.platform = platform;
  if (clean) entry.lastGoodUrl = clean;
  if (ping && Number.isFinite(Number(ping.lastActivityAt)) && Number(ping.lastActivityAt) > 0) {
    entry.lastActivityAt = Number(ping.lastActivityAt);
  }
  return entry;
}

function tabLooksHealthy(tab, ping) {
  if (!tab || tab.status === 'loading') return false;
  if (isAuthRedirectUrl(tab.url)) return false;
  if (isErrorOrConfirmTitle(tab.title || (ping && ping.title))) return false;
  if (ping) {
    if (ping.pageError || ping.ready === false || ping.busy || ping.hasInputBox === false) return false;
  }
  return true;
}

function tabIsBusyForRecovery(tabId, serverTab, ping) {
  try {
    if (typeof bridgeTickTimers !== 'undefined' && bridgeTickTimers && bridgeTickTimers.has(tabId)) return true;
  } catch {}
  return Boolean((serverTab && (serverTab.inFlight || serverTab.busy)) || (ping && ping.busy));
}

function serverTabsById(status) {
  const map = new Map();
  if (status && Array.isArray(status.tabs)) {
    for (const entry of status.tabs) {
      if (!entry) continue;
      const rawId = entry.tabId !== undefined && entry.tabId !== null ? entry.tabId : entry.id;
      if (rawId === undefined || rawId === null) continue;
      map.set(rawId, entry);
      const numeric = Number(rawId);
      if (Number.isFinite(numeric)) map.set(numeric, entry);
      map.set(String(rawId), entry);
    }
  }
  return map;
}

function lookupServerTab(serverById, tabId) {
  if (!serverById) return null;
  return serverById.get(tabId) || serverById.get(Number(tabId)) || serverById.get(String(tabId)) || null;
}

function platformForReference(rawUrl) {
  let text = String(rawUrl || '');
  try {
    text = decodeURIComponent(text);
  } catch {}
  if (/vertexaisearch\.cloud\.google/.test(text)) return 'Gemini Enterprise';
  if (/gemini\.google\.com/.test(text)) return 'Gemini';
  if (/chatgpt\.com|chat\.openai\.com/.test(text)) return 'ChatGPT';
  if (/claude\.ai/.test(text)) return 'Claude';
  if (/de\.aipass\.net/.test(text)) return 'AI Pass';
  return null;
}

function tabReferencesWebchat(rawUrl) {
  let text = String(rawUrl || '');
  try {
    text = decodeURIComponent(text);
  } catch {}
  return /vertexaisearch\.cloud\.google|gemini\.google\.com|chatgpt\.com|chat\.openai\.com|claude\.ai|de\.aipass\.net/.test(text);
}

function isTrackedWebchatTab(tabId, health) {
  const entry = health && health[String(tabId)];
  return Boolean(entry && typeof entry === 'object' && (entry.platform || entry.lastGoodUrl || entry.firstSeenAt));
}

function isAuthTabCandidate(tab, health, enterpriseHome) {
  if (!tab || !tab.id) return false;
  if (isTrackedWebchatTab(tab.id, health)) return true;
  if (tabReferencesWebchat(tab.url)) return true;
  const host = hostnameOf(tab.url);
  if ((host === 'auth.cloud.google' || host.endsWith('.auth.cloud.google')) && enterpriseHome) return true;
  return false;
}

async function safeQueryTabs(patterns) {
  try {
    const tabs = await chrome.tabs.query({ url: patterns });
    return Array.isArray(tabs) ? tabs : [];
  } catch {
    return [];
  }
}

const AUTH_QUERY_PATTERNS = [
  'https://accounts.google.com/*',
  'https://auth.cloud.google/*',
  'https://*.auth.cloud.google/*',
  'https://aipass.go.th/*',
  'https://*.aipass.go.th/*',
  'https://login.microsoftonline.com/*',
  'https://*.login.microsoftonline.com/*',
  'https://auth0.com/*',
  'https://*.auth0.com/*'
];

async function queryAuthTabs() {
  try {
    const tabs = await chrome.tabs.query({ url: AUTH_QUERY_PATTERNS });
    return Array.isArray(tabs) ? tabs : [];
  } catch {
    const collected = [];
    const seen = new Set();
    for (const pattern of AUTH_QUERY_PATTERNS) {
      try {
        const tabs = await chrome.tabs.query({ url: [pattern] });
        for (const tab of Array.isArray(tabs) ? tabs : []) {
          const key = tab && tab.id !== undefined && tab.id !== null ? String(tab.id) : '';
          if (key && seen.has(key)) continue;
          if (key) seen.add(key);
          collected.push(tab);
        }
      } catch {}
    }
    return collected;
  }
}

async function pingTabState(tabId) {
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: 'BRIDGE_PING' });
    if (res && typeof res === 'object') return res;
    return res ? { ok: true } : null;
  } catch {
    return null;
  }
}

async function protectTab(tab) {
  if (!tab || !tab.id || tab.autoDiscardable === false) return false;
  try {
    await chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => {});
  } catch {}
  return true;
}

async function protectWebchatTabs() {
  const tabs = await chrome.tabs.query({ url: WEBCHAT_MATCHES });
  let protectedCount = 0;
  for (const tab of tabs || []) {
    if (await protectTab(tab)) protectedCount++;
  }
  return protectedCount;
}

async function pingTab(tabId) {
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: 'BRIDGE_PING' });
    return !!(res && res.ok);
  } catch {
    return false;
  }
}

async function recoverStaleWebchatTabs(status) {
  if (!status) return 0;
  const statusTabIds = new Set();
  let multiTabMode = false;
  if (Array.isArray(status.tabs)) {
    for (const entry of status.tabs) {
      if (!entry) continue;
      const rawId = entry.tabId !== undefined && entry.tabId !== null ? entry.tabId : entry.id;
      if (rawId === undefined || rawId === null) continue;
      multiTabMode = true;
      statusTabIds.add(rawId);
      const numeric = Number(rawId);
      if (Number.isFinite(numeric)) statusTabIds.add(numeric);
      statusTabIds.add(String(rawId));
    }
  }
  // Backward compatible: a connected status with no tab-id list means the
  // single-tab bridge already considers its tab live.
  if (status.connected && !multiTabMode) return 0;
  const tabs = await chrome.tabs.query({ url: WEBCHAT_MATCHES });
  if (!tabs || tabs.length === 0) return 0;
  const { lastRecoverAt = 0 } = await chrome.storage.local.get({ lastRecoverAt: 0 });
  if (Date.now() - lastRecoverAt < RECOVER_COOLDOWN_MS) return 0;
  const health = await getTabHealthState();
  let healthChanged = false;

  let recovered = 0;
  for (const tab of tabs) {
    if (!tab || !tab.id) continue;
    if (tab.status === 'loading') continue;
    if (isAuthRedirectUrl(tab.url)) continue;
    const entry = health[String(tab.id)];
    if (entry && entry.lastRecoverAt && Date.now() - entry.lastRecoverAt < RECOVER_COOLDOWN_MS) continue;
    const missingFromStatus =
      multiTabMode && !statusTabIds.has(tab.id) && !statusTabIds.has(Number(tab.id)) && !statusTabIds.has(String(tab.id));
    const needsRecovery = missingFromStatus || tab.discarded === true || !(await pingTab(tab.id));
    if (!needsRecovery) continue;

    await chrome.storage.local.set({ lastRecoverAt: Date.now() });
    const healthEntry = healthEntryFor(health, tab.id);
    healthEntry.lastRecoverAt = Date.now();
    healthEntry.consecutiveRecovers = (Number(healthEntry.consecutiveRecovers) || 0) + 1;
    if (!healthEntry.firstSeenAt) healthEntry.firstSeenAt = Date.now();
    healthEntry.lastSeenAt = Date.now();
    healthChanged = true;
    await setTabHealthState(health);

    let isEnterpriseBareRoot = false;
    try {
      const parsed = new URL(String(tab.url || ''));
      isEnterpriseBareRoot = isEnterpriseHost(parsed.hostname) && !enterpriseHomeUrlFrom(tab.url);
    } catch {
      isEnterpriseBareRoot = false;
    }

    let navigatedToHome = false;
    if (isEnterpriseBareRoot) {
      const homeUrl = await resolveWebchatUrl('Gemini Enterprise');
      if (homeUrl && homeUrl !== WEBCHAT_URLS['Gemini Enterprise'] && !enterpriseHomeUrlFrom(tab.url)) {
        try {
          await chrome.tabs.update(tab.id, { url: homeUrl, autoDiscardable: false }).catch(() => {});
        } catch {}
        navigatedToHome = true;
      }
    }

    if (!navigatedToHome) {
      try {
        await chrome.tabs.reload(tab.id).catch(() => {});
      } catch {}
      await protectTab(tab);
    }
    recovered++;
  }
  return recovered;
}

async function getSettings() {
  const stored = await chrome.storage.local.get(DEFAULTS);
  return { ...DEFAULTS, ...stored };
}

function setBadge(text, color) {
  chrome.action.setBadgeText({ text }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color }).catch(() => {});
}

async function checkHealth() {
  const { port } = await getSettings();

  try {
    const res = await fetch(`http://localhost:${port}/api/status`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const status = await res.json();

    await chrome.storage.local.set({
      lastStatus: status,
      lastCheckAt: Date.now(),
      lastCheckOk: true
    });

    if (status.connected) {
      setBadge('ON', '#10b981');
    } else {
      setBadge('IDLE', '#f59e0b');
    }

    return status;
  } catch (err) {
    await chrome.storage.local.set({
      lastStatus: null,
      lastCheckAt: Date.now(),
      lastCheckOk: false,
      lastError: String(err && err.message ? err.message : err)
    });
    setBadge('OFF', '#ef4444');
    return null;
  }
}

async function hasWebchatTab() {
  const tabs = await chrome.tabs.query({ url: WEBCHAT_MATCHES });
  return tabs.length > 0;
}

async function maybeReopenWebchat(status) {
  const settings = await getSettings();
  if (!settings.autoReopen) return;

  if (await hasWebchatTab()) return;

  const { lastReopenAt = 0 } = await chrome.storage.local.get({ lastReopenAt: 0 });
  if (Date.now() - lastReopenAt < REOPEN_COOLDOWN_MS) return;

  const platform = (status && status.platform) || settings.platform || 'Gemini';
  const url = await resolveWebchatUrl(platform);

  await chrome.storage.local.set({ lastReopenAt: Date.now() });
  const created = await chrome.tabs.create({ url, active: false });
  await protectTab(created);
}

async function ensureAlarm() {
  const existing = await chrome.alarms.get(CHECK_ALARM);
  if (!existing) {
    chrome.alarms.create(CHECK_ALARM, { periodInMinutes: CHECK_PERIOD_MINUTES });
  }
}

/* ---------- control channel ----------
 * Keeps a WebSocket to cli.js open so the control panel can ask for a tab
 * immediately instead of waiting for the next alarm tick.
 */

let controlSocket = null;
let controlRetryTimer = null;
let controlHeartbeatTimer = null;
// Chrome logs every refused WebSocket as an extension error and that cannot be
// silenced, so while cli.js is down retry less and less often (5 s up to 60 s).
let controlFailures = 0;

function stopControlHeartbeat() {
  if (controlHeartbeatTimer) {
    clearInterval(controlHeartbeatTimer);
    controlHeartbeatTimer = null;
  }
}

function startControlHeartbeat() {
  stopControlHeartbeat();
  controlHeartbeatTimer = setInterval(() => {
    if (controlSocket && controlSocket.readyState === 1) {
      try {
        controlSocket.send(JSON.stringify({ type: 'BG_PING' }));
      } catch {}
    }
  }, 20000);
}

function scheduleControlReconnect() {
  if (controlRetryTimer) return;
  const delay = Math.min(60000, 5000 * 2 ** Math.min(controlFailures, 4));
  controlFailures++;
  controlRetryTimer = setTimeout(() => {
    controlRetryTimer = null;
    ensureControlSocket();
  }, delay);
}

/* ---------- prompt tick relay ----------
 * While a prompt is in flight in a tab, wake its content script every
 * 500 ms with a BRIDGE_TICK message. Service-worker timers are not throttled
 * like hidden pages (whose setInterval can be squeezed to ~once a minute),
 * and the repeated chrome.* calls keep this worker alive while a prompt is
 * in flight. The content script starts/stops the relay on prompt
 * start/finish; closing the tab stops it too.
 */

const bridgeTickTimers = new Map(); // tabId -> interval id

function sendBridgeTick(tabId) {
  try {
    if (!chrome.tabs || typeof chrome.tabs.sendMessage !== 'function') return;
    const sent = chrome.tabs.sendMessage(tabId, { type: 'BRIDGE_TICK' });
    if (sent && typeof sent.catch === 'function') sent.catch(() => {});
  } catch {}
}

function startBridgeTicks(tabId) {
  if (!tabId || bridgeTickTimers.has(tabId)) return;
  bridgeTickTimers.set(tabId, setInterval(() => sendBridgeTick(tabId), 500));
}

function stopBridgeTicks(tabId) {
  if (!bridgeTickTimers.has(tabId)) return;
  clearInterval(bridgeTickTimers.get(tabId));
  bridgeTickTimers.delete(tabId);
}

async function recoverErrorAndConfirmTabs(status) {
  let settings = { ...DEFAULTS };
  try {
    settings = await getSettings();
  } catch {}
  if (settings.autoRefreshOnError === false) return 0;

  const now = Date.now();
  const health = await getTabHealthState();
  let healthChanged = false;
  let enterpriseHome = null;
  try {
    const stored = await chrome.storage.local.get({ [ENTERPRISE_HOME_KEY]: null });
    enterpriseHome = enterpriseHomeUrlFrom(stored[ENTERPRISE_HOME_KEY]);
  } catch {}
  const serverById = serverTabsById(status);
  const webchatTabs = await safeQueryTabs(WEBCHAT_MATCHES);
  const authTabs = await queryAuthTabs();

  const candidates = new Map();
  for (const tab of webchatTabs || []) {
    if (tab && tab.id) candidates.set(tab.id, { tab, authCandidate: false });
  }
  for (const tab of authTabs || []) {
    if (!tab || !tab.id || candidates.has(tab.id)) continue;
    if (!isAuthTabCandidate(tab, health, enterpriseHome)) continue;
    candidates.set(tab.id, { tab, authCandidate: true });
  }

  let recovered = 0;
  for (const { tab, authCandidate } of candidates.values()) {
    if (!tab || !tab.id) continue;
    if (tab.status === 'loading') continue;
    const pingRaw = await pingTabState(tab.id);
    const ping = pingRaw && typeof pingRaw === 'object' ? pingRaw : {};
    const serverTab = lookupServerTab(serverById, tab.id);
    if (tabIsBusyForRecovery(tab.id, serverTab, ping)) continue;
    if (ping.hasInputBox === true || (ping.hasInputBox === undefined && serverTab && serverTab.hasInputBox === true)) {
      const existingEntry = health[String(tab.id)];
      const authForInputBoxTab =
        authCandidate || (isAuthRedirectUrl(tab.url) && isAuthTabCandidate(tab, health, enterpriseHome));
      if (
        existingEntry &&
        existingEntry.consecutiveRecovers &&
        !authForInputBoxTab &&
        pingRaw &&
        ping.ok !== false &&
        tabLooksHealthy(tab, ping)
      ) {
        existingEntry.consecutiveRecovers = 0;
        recordHealthyTabHealth(health, tab.id, {
          platform: ping.platform || platformForWebchatUrl(tab.url) || existingEntry.platform,
          url: ping.url || tab.url,
          ping,
          now
        });
        healthChanged = true;
      }
      continue;
    }
    const effectiveAuthCandidate =
      authCandidate || (isAuthRedirectUrl(tab.url) && isAuthTabCandidate(tab, health, enterpriseHome));

    const entry = healthEntryFor(health, tab.id);
    if (!entry.firstSeenAt) {
      entry.firstSeenAt = now;
      healthChanged = true;
    }
    entry.lastSeenAt = now;
    healthChanged = true;

    const platform =
      ping.platform ||
      (serverTab && serverTab.platform) ||
      platformForWebchatUrl(tab.url) ||
      entry.platform ||
      platformForReference(tab.url) ||
      platformForWebchatUrl(ping.url) ||
      (effectiveAuthCandidate && (hostnameOf(tab.url) === 'auth.cloud.google' || hostnameOf(tab.url).endsWith('.auth.cloud.google'))
        ? 'Gemini Enterprise'
        : null);

    let authPersisted = false;
    if (effectiveAuthCandidate) {
      if (!entry.authSince) {
        entry.authSince = now;
        healthChanged = true;
      } else if (now - entry.authSince >= AUTH_PERSIST_MS) {
        authPersisted = true;
      }
    } else if (entry.authSince) {
      entry.authSince = null;
      healthChanged = true;
    }

    const errorTitle =
      isErrorOrConfirmTitle(tab.title || ping.title) ||
      (!tab.title && !ping.title && serverTab && isErrorOrConfirmTitle(serverTab.title));
    const needsRecovery = Boolean(
      errorTitle ||
        ping.pageError ||
        (serverTab && serverTab.pageError) ||
        ping.ready === false ||
        (ping.ready === undefined && !effectiveAuthCandidate && serverTab && serverTab.ready === false) ||
        authPersisted
    );

    if (!needsRecovery) {
      if (!effectiveAuthCandidate && pingRaw && ping.ok !== false && tabLooksHealthy(tab, ping)) {
        if (entry.consecutiveRecovers) {
          entry.consecutiveRecovers = 0;
          healthChanged = true;
        }
        recordHealthyTabHealth(health, tab.id, {
          platform: platform || platformForWebchatUrl(ping.url || tab.url),
          url: ping.url || tab.url,
          ping,
          now
        });
      }
      continue;
    }

    const consecutive = Number(entry.consecutiveRecovers) || 0;
    const cooldown = RECOVER_COOLDOWN_MS * Math.min(RECOVER_BACKOFF_MAX, 2 ** Math.min(consecutive, 3));
    if (entry.lastRecoverAt && now - entry.lastRecoverAt < cooldown) continue;

    const cleanCurrent = cleanWebchatUrl(platform, ping.url || tab.url);
    const isBareEnterpriseRoot = Boolean(
      platform === 'Gemini Enterprise' &&
        isEnterpriseHost(hostnameOf(tab.url)) &&
        !enterpriseHomeUrlFrom(tab.url) &&
        !cleanCurrent
    );
    let targetUrl = null;
    const isNoAccess = ping.pageError === 'no_access' || (serverTab && serverTab.pageError === 'no_access');
    if (isNoAccess) {
      // This account cannot open the current page, so reloading/navigating to
      // the same /cid/<id> would only fail again. Go to a remembered home of
      // a different app id, or leave the tab alone without counting it.
      const cidOf = (u) => (String(u || '').match(/\/cid\/([^/?#]+)/) || [])[1] || null;
      const currentCid = cidOf(tab.url) || cidOf(ping.url);
      targetUrl =
        [enterpriseHome, entry.lastGoodUrl].find((u) => u && cidOf(u) && cidOf(u) !== currentCid) || null;
      if (!targetUrl) continue;
    } else if (effectiveAuthCandidate || isAuthRedirectUrl(tab.url) || isBareEnterpriseRoot) {
      if (platform) targetUrl = await resolveWebchatUrl(platform);
      else targetUrl = entry.lastGoodUrl || null;
    } else if (consecutive > 0) {
      if (platform) targetUrl = await resolveWebchatUrl(platform);
      else targetUrl = entry.lastGoodUrl || cleanCurrent || null;
    } else {
      targetUrl = entry.lastGoodUrl || cleanCurrent || null;
      if (!targetUrl && platform) targetUrl = await resolveWebchatUrl(platform);
    }

    entry.consecutiveRecovers = consecutive + 1;
    entry.lastRecoverAt = now;
    if (platform) entry.platform = platform;
    if (targetUrl) entry.lastGoodUrl = cleanWebchatUrl(platform, targetUrl) || targetUrl;
    healthChanged = true;
    await setTabHealthState(health);

    try {
      if (targetUrl) {
        await chrome.tabs.update(tab.id, { url: targetUrl, autoDiscardable: false });
      } else {
        await chrome.tabs.reload(tab.id);
      }
    } catch {
      try {
        await chrome.tabs.reload(tab.id);
      } catch {}
    }
    recovered++;
  }
  if (healthChanged) await setTabHealthState(health);
  return recovered;
}

async function refreshIdleWebchatTabs(status) {
  if (!status || !status.connected) return 0;
  let settings = { ...DEFAULTS };
  try {
    settings = await getSettings();
  } catch {}
  const idleRefreshMs = Number.isFinite(Number(settings.idleRefreshMs)) && settings.idleRefreshMs !== undefined && settings.idleRefreshMs !== null
    ? Number(settings.idleRefreshMs)
    : Number.isFinite(Number(settings.idleRefreshMinutes))
      ? Number(settings.idleRefreshMinutes) * 60000
      : DEFAULTS.idleRefreshMinutes * 60000;
  if (!(idleRefreshMs > 0)) return 0;

  const now = Date.now();
  let lastIdleRefreshAt = 0;
  try {
    const stored = await chrome.storage.local.get({ lastIdleRefreshAt: 0 });
    lastIdleRefreshAt = Number(stored.lastIdleRefreshAt) || 0;
  } catch {}
  if (now - lastIdleRefreshAt < IDLE_REFRESH_STAGGER_MS) return 0;

  const health = await getTabHealthState();
  let healthChanged = false;
  const serverById = serverTabsById(status);
  const hasTabIdEntries =
    Array.isArray(status.tabs) && status.tabs.some((entry) => entry && entry.tabId !== undefined && entry.tabId !== null);
  const tabs = await safeQueryTabs(WEBCHAT_MATCHES);

  for (const tab of tabs || []) {
    if (!tab || !tab.id) continue;
    if (tab.status === 'loading') continue;
    if (isAuthRedirectUrl(tab.url)) continue;
    if (bridgeTickTimers.has(tab.id)) continue;
    const serverTab = lookupServerTab(serverById, tab.id);
    if (hasTabIdEntries && !serverTab) continue;
    if (serverTab && (serverTab.inFlight || serverTab.busy || serverTab.pageError || serverTab.hasUnsentInput === true)) continue;

    const pingRaw = await pingTabState(tab.id);
    if (!pingRaw || typeof pingRaw !== 'object' || pingRaw.ok === false) continue;
    const ping = pingRaw;
    if (ping.busy || ping.hasUnsentInput === true || ping.pageError || ping.ready === false || ping.hasInputBox === false) continue;
    if (isErrorOrConfirmTitle(tab.title || ping.title)) continue;

    const entry = healthEntryFor(health, tab.id);
    if (entry.lastRecoverAt && now - entry.lastRecoverAt < RECOVER_COOLDOWN_MS) continue;
    const platform =
      ping.platform || (serverTab && serverTab.platform) || platformForWebchatUrl(tab.url) || entry.platform || null;
    if (!entry.firstSeenAt) {
      entry.firstSeenAt = now;
      healthChanged = true;
    }
    recordHealthyTabHealth(health, tab.id, { platform, url: ping.url || tab.url, ping, now });
    healthChanged = true;

    let lastActive = null;
    for (const candidate of [ping.lastActivityAt, serverTab && serverTab.lastActivityAt, entry.lastActivityAt]) {
      const value = Number(candidate);
      if (Number.isFinite(value) && value > 0) {
        lastActive = value;
        break;
      }
    }
    if (lastActive === null) {
      if (!entry.firstSeenAt) {
        entry.firstSeenAt = now;
        healthChanged = true;
      }
      // No activity timestamp yet: age is measured from first sight, and a
      // tab first seen just now is never idle yet.
      lastActive = Number(entry.firstSeenAt) || now;
    }
    entry.lastActivityAt = lastActive;
    if (now - lastActive < idleRefreshMs) continue;

    await chrome.storage.local.set({ lastIdleRefreshAt: now });
    entry.lastIdleRefreshAt = now;
    await setTabHealthState(health);
    healthChanged = false;
    try {
      await chrome.tabs.reload(tab.id);
    } catch {}
    return 1;
  }
  if (healthChanged) await setTabHealthState(health);
  return 0;
}

let recoveryDebounceTimer = null;
function scheduleRecoveryCheck() {
  try {
    if (recoveryDebounceTimer) clearTimeout(recoveryDebounceTimer);
  } catch {}
  recoveryDebounceTimer = setTimeout(async () => {
    recoveryDebounceTimer = null;
    try {
      let status = null;
      try {
        const stored = await chrome.storage.local.get({ lastStatus: null });
        status = stored && stored.lastStatus ? stored.lastStatus : null;
      } catch {}
      try {
        const fresh = await checkHealth();
        if (fresh) status = fresh;
      } catch {}
      await recoverErrorAndConfirmTabs(status);
    } catch {}
  }, 250);
}

async function openOrFocusWebchat(platform) {
  const url = await resolveWebchatUrl(platform);
  const queryUrls = (platform && PLATFORM_MATCHES[platform]) || WEBCHAT_MATCHES;
  const tabs = await chrome.tabs.query({ url: queryUrls });

  if (tabs.length > 0) {
    const tab = tabs[0];
    // An existing tab sitting on the bare Enterprise root (a 404 when signed
    // in) should be moved to the remembered /home/cid/... URL, if we have one.
    if (
      platform === 'Gemini Enterprise' &&
      url !== WEBCHAT_URLS['Gemini Enterprise'] &&
      typeof tab.url === 'string' &&
      tab.url &&
      !enterpriseHomeUrlFrom(tab.url)
    ) {
      await chrome.tabs.update(tab.id, { url, active: true, autoDiscardable: false });
      if (tab.windowId) await chrome.windows.update(tab.windowId, { focused: true });
      return { opened: false, tabId: tab.id, url };
    }
    await chrome.tabs.update(tab.id, { active: true, autoDiscardable: false });
    if (tab.windowId) await chrome.windows.update(tab.windowId, { focused: true });
    return { opened: false, tabId: tab.id };
  }

  const created = await chrome.tabs.create({ url, active: true });
  return { opened: true, tabId: created.id, url };
}

// Reloading every webchat tab drops and reopens every bridge socket, so it
// must never happen twice in quick succession: an extension reload can reach
// this both via onInstalled and via the pendingTabReload flag, and back-to-back
// reloads look like the bridge flapping between tabs.
const TAB_RELOAD_COOLDOWN_MS = 30000;

async function reloadWebchatTabs() {
  const { lastTabReloadAt = 0 } = await chrome.storage.local.get({ lastTabReloadAt: 0 });
  const now = Date.now();
  if (now - lastTabReloadAt < TAB_RELOAD_COOLDOWN_MS) return 0;
  await chrome.storage.local.set({ lastTabReloadAt: now });
  const tabs = await chrome.tabs.query({ url: WEBCHAT_MATCHES });
  for (const tab of tabs) {
    if (tab.id) {
      await chrome.tabs.reload(tab.id).catch(() => {});
    }
  }
  return tabs.length;
}

/** A webchat tab that is answering, or holds text the user has not sent yet. */
async function webchatInUse() {
  if (bridgeTickTimers.size) return true;
  const tabs = await safeQueryTabs(WEBCHAT_MATCHES);
  const states = await Promise.all((tabs || []).map((tab) => pingTabState(tab.id)));
  return states.some((state) => Boolean(state && (state.busy || state.hasUnsentInput)));
}

async function handleCommand(message) {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'OPEN_TAB') {
    try {
      await openOrFocusWebchat(message.platform);
    } catch (err) {
      await chrome.storage.local.set({ lastError: String(err && err.message ? err.message : err) });
    }
  } else if (message.type === 'RELOAD_TABS') {
    try {
      await reloadWebchatTabs();
    } catch {}
  } else if (message.type === 'RELOAD_EXTENSION') {
    if (message.whenIdle && (await webchatInUse())) return; // the bridge asks again
    // Without the stored build the bridge would ask for the next reload right away.
    await chrome.storage.local.set({ pendingTabReload: true, lastTabReloadAt: 0, build: message.build || '' });
    chrome.runtime.reload();
  }
}

async function ensureControlSocket() {
  const { port } = await getSettings();
  const url = `ws://localhost:${port}`;
  const { build, reloadWorks } = await chrome.storage.local.get({ build: '', reloadWorks: false });

  if (controlSocket && (controlSocket.readyState === 0 || controlSocket.readyState === 1)) return;

  try {
    controlSocket = new WebSocket(url);
  } catch (err) {
    controlSocket = null;
    scheduleControlReconnect();
    return;
  }

  controlSocket.onopen = () => {
    controlFailures = 0;
    controlSocket.send(JSON.stringify({ type: 'EXTENSION_BG', version: chrome.runtime.getManifest().version, build, reloadWorks }));
    startControlHeartbeat();
  };

  controlSocket.onmessage = (event) => {
    try {
      handleCommand(JSON.parse(event.data));
    } catch (err) {
      /* ignore malformed frames */
    }
  };

  controlSocket.onclose = () => {
    stopControlHeartbeat();
    controlSocket = null;
    scheduleControlReconnect();
  };

  controlSocket.onerror = () => {
    /* onclose follows */
  };
}


async function tick() {
  const status = await checkHealth();
  await ensureControlSocket();
  await protectWebchatTabs().catch(() => {});
  let recovered = 0;
  try {
    recovered += await recoverErrorAndConfirmTabs(status);
  } catch {}
  try {
    recovered += await recoverStaleWebchatTabs(status);
  } catch {}
  try {
    await refreshIdleWebchatTabs(status);
  } catch {}
  if (status && !status.connected) {
    if (!recovered) {
      await maybeReopenWebchat(status);
    }
  } else if (!status) {
    await maybeReopenWebchat(status);
  }
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get(DEFAULTS).then((stored) => {
    // Persist defaults once so the popup-less settings are discoverable.
    chrome.storage.local.set({ ...DEFAULTS, ...stored });
  });
  ensureAlarm();
  tick();
  reloadWebchatTabs();
});

chrome.storage.local.get({ pendingTabReload: false }).then(async ({ pendingTabReload }) => {
  if (pendingTabReload) {
    // Chrome switches the extension off when it reloads itself without Developer mode. It came back, so that is on.
    await chrome.storage.local.set({ pendingTabReload: false, reloadWorks: true });
    await reloadWebchatTabs();
  }
}).catch(() => {});

chrome.runtime.onStartup.addListener(() => {
  ensureAlarm();
  tick();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === CHECK_ALARM) tick();
});

chrome.action.onClicked.addListener(async () => {
  const { port } = await getSettings();
  await chrome.tabs.create({ url: `http://localhost:${port}/` });
});

async function withDebugger(tabId, fn) {
  const target = { tabId };
  await chrome.debugger.attach(target, '1.3');
  try {
    return await fn(target);
  } finally {
    await chrome.debugger.detach(target).catch(() => {});
  }
}

async function trustedClickAt(tabId, x, y) {
  return withDebugger(tabId, async (target) => {
    await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y
    });
    await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      clickCount: 1
    });
    await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      clickCount: 1
    });
    return { ok: true };
  });
}

async function trustedPressEnter(tabId) {
  return withDebugger(tabId, async (target) => {
    await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13
    });
    await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', {
      type: 'char',
      text: '\r',
      unmodifiedText: '\r',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13
    });
    await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13
    });
    return { ok: true };
  });
}

// Content script may ask for the last known state or trusted debugger input.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;

  // A content script asks for its own Chrome tab id (sent in HELLO so the
  // bridge can tell tabs apart across page loads).
  if (message.type === 'BRIDGE_WHOAMI') {
    sendResponse({ ok: true, tabId: sender && sender.tab ? sender.tab.id : null, windowId: sender && sender.tab ? sender.tab.windowId : null });
    return false;
  }

  if (message.type === 'BRIDGE_PAGE_ERROR') {
    scheduleRecoveryCheck();
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'ENTERPRISE_HOME_URL') {
    const normalized = [message.url, sender && sender.tab && sender.tab.url]
      .map((candidate) => enterpriseHomeUrlFrom(candidate))
      .find(Boolean);
    if (!normalized) {
      sendResponse({ ok: false, error: 'Not a Gemini Enterprise home URL' });
      return false;
    }
    Promise.resolve(chrome.storage.local.set({ [ENTERPRISE_HOME_KEY]: normalized }))
      .then(() => sendResponse({ ok: true, url: normalized }))
      .catch((err) => sendResponse({ ok: false, error: String(err && err.message ? err.message : err) }));
    return true;
  }

  if (message.type === 'ENTERPRISE_LAST_ACCOUNT') {
    const senderUrl = sender && sender.tab && sender.tab.url;
    if (senderUrl && !isEnterpriseAccountHost(hostnameOf(senderUrl))) {
      sendResponse({ ok: false, error: 'Untrusted sender host' });
      return false;
    }
    const account = normalizeEnterpriseAccount(message.account);
    if (!account) {
      sendResponse({ ok: false, error: 'Invalid Enterprise account' });
      return false;
    }
    Promise.resolve(chrome.storage.local.set({ [ENTERPRISE_LAST_ACCOUNT_KEY]: account }))
      .then(() => sendResponse({ ok: true, account }))
      .catch((err) => sendResponse({ ok: false, error: String(err && err.message ? err.message : err) }));
    return true;
  }

  if (
    message.type === 'BRIDGE_PROMPT_START' ||
    message.type === 'PROMPT_START' ||
    message.type === 'BRIDGE_IN_FLIGHT_START'
  ) {
    const tabId = (sender && sender.tab && sender.tab.id) || message.tabId;
    if (!tabId) {
      sendResponse({ ok: false, error: 'Missing tabId' });
      return false;
    }
    startBridgeTicks(tabId);
    sendResponse({ ok: true });
    return false;
  }

  if (
    message.type === 'BRIDGE_PROMPT_FINISH' ||
    message.type === 'PROMPT_FINISH' ||
    message.type === 'BRIDGE_PROMPT_END' ||
    message.type === 'BRIDGE_IN_FLIGHT_FINISH'
  ) {
    const tabId = (sender && sender.tab && sender.tab.id) || message.tabId;
    if (tabId) stopBridgeTicks(tabId);
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'BRIDGE_STATE') {
    chrome.storage.local
      .get({ lastStatus: null, lastCheckAt: 0, lastCheckOk: false })
      .then((state) => sendResponse(state))
      .catch(() => sendResponse({ lastStatus: null, lastCheckAt: 0, lastCheckOk: false }));
    return true;
  }

  if (message.type === 'TRUSTED_CLICK') {
    const tabId = sender && sender.tab && sender.tab.id;
    if (!tabId || typeof message.x !== 'number' || typeof message.y !== 'number') {
      sendResponse({ ok: false, error: 'Missing tabId or coordinates' });
      return false;
    }
    trustedClickAt(tabId, message.x, message.y)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: String(err && err.message ? err.message : err) }));
    return true;
  }

  if (message.type === 'TRUSTED_KEY') {
    const tabId = sender && sender.tab && sender.tab.id;
    if (!tabId) {
      sendResponse({ ok: false, error: 'Missing tabId' });
      return false;
    }
    trustedPressEnter(tabId)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: String(err && err.message ? err.message : err) }));
    return true;
  }

  return false;
});

// A closed tab can no longer receive ticks; stop its relay right away.
if (chrome.tabs && chrome.tabs.onRemoved && typeof chrome.tabs.onRemoved.addListener === 'function') {
  chrome.tabs.onRemoved.addListener(async (tabId) => {
    stopBridgeTicks(tabId);
    try {
      const health = await getTabHealthState();
      if (Object.prototype.hasOwnProperty.call(health, String(tabId))) {
        delete health[String(tabId)];
        await setTabHealthState(health);
      }
    } catch {}
  });
}

// Do not remember the Enterprise home URL from the address alone: it does
// not show this account may open it. Only the content script reports a home
// page it could actually open (chat input present).
if (chrome.tabs && chrome.tabs.onUpdated && typeof chrome.tabs.onUpdated.addListener === 'function') {
  chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
    const rawUrl = (changeInfo && changeInfo.url) || (tab && tab.url);
    if (tab && tab.id && tab.autoDiscardable !== false && rawUrl) {
      let hostname = '';
      try {
        hostname = new URL(String(rawUrl)).hostname.toLowerCase();
      } catch {
        hostname = String(rawUrl).toLowerCase();
      }
      const isWebchatHost =
        hostname.includes('gemini.google.com') ||
        hostname.includes('vertexaisearch') ||
        hostname.includes('chatgpt.com') ||
        hostname.includes('chat.openai.com') ||
        hostname.includes('claude.ai') ||
        hostname === 'de.aipass.net' ||
        hostname.endsWith('.de.aipass.net') ||
        hostname.includes('de.aipass.net');
      if (isWebchatHost) {
        protectTab(tab);
      }
    }
    const updatedTitle = (changeInfo && changeInfo.title) || (tab && tab.title) || '';
    if (isErrorOrConfirmTitle(updatedTitle)) {
      scheduleRecoveryCheck();
    }
    const healthTabId = (tab && tab.id) || _tabId;
    const healthUrl = rawUrl || (tab && tab.url);
    const healthPlatform = platformForWebchatUrl(healthUrl);
    if (healthTabId && healthPlatform && healthUrl && !isAuthRedirectUrl(healthUrl) && !isErrorOrConfirmTitle(updatedTitle)) {
      Promise.resolve()
        .then(async () => {
          const health = await getTabHealthState();
          recordHealthyTabHealth(health, healthTabId, { platform: healthPlatform, url: healthUrl, now: Date.now() });
          await setTabHealthState(health);
        })
        .catch(() => {});
    }
  });
}

ensureAlarm();
ensureControlSocket();
