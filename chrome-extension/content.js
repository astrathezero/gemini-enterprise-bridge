/**
 * Universal Webchat Agent Bridge - Content Script
 * Supports: Gemini (gemini.google.com), Gemini Enterprise (vertexaisearch.cloud.google), ChatGPT (chatgpt.com, chat.openai.com), Claude (claude.ai)
 * Connects to the local CLI orchestrator on ws://localhost (port 8765, or `port` in chrome.storage.local)
 */

(() => {
  let bridgePort = 8765;
  let socket = null;
  // Set by __geminiBridgeCleanup when this instance is replaced: a cleaned-up
  // instance must not reconnect, or two sockets from the same page fight over
  // the tab slot on the server.
  let stopped = false;
  let isGenerating = false;
  let safeModeActive = true;
  const reconnectInterval = 2000;
  let reconnectFailures = 0;
  // 2 s, doubling up to 10 s while cli.js is down; back to 2 s once connected.
  const nextReconnectDelay = () => Math.min(10000, reconnectInterval * 2 ** Math.min(reconnectFailures++, 3));
  let lastReportedModel = '';
  let inFlightPromptId = null;
  let promptSignalActive = false;
  let lastActivityAt = Date.now();
  let lastReportedPageError = null;
  function noteActivity() {
    lastActivityAt = Date.now();
  }

  // Hidden tabs throttle page timers (>= 1 s, intensively ~once a minute), so
  // nothing prompt-critical may rely on this page's own timers alone. The
  // background service worker sends BRIDGE_TICK every 500 ms while a prompt
  // is in flight; waits below race their page timer against those ticks and
  // therefore still end on time in a hidden tab. (A tick only cuts a wait
  // short once its full duration has elapsed by Date.now(), never before.)
  const bridgeTickListeners = new Set();
  function onBridgeTick(listener) {
    bridgeTickListeners.add(listener);
    return () => bridgeTickListeners.delete(listener);
  }
  function notifyBridgeTick() {
    for (const listener of [...bridgeTickListeners]) {
      try {
        listener();
      } catch {}
    }
  }
  function bridgeSleep(ms) {
    if (!(ms > 0)) return Promise.resolve();
    const startedAt = Date.now();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        offBridgeTick();
        clearTimeout(timer);
        resolve();
      };
      const offBridgeTick = onBridgeTick(() => {
        if (Date.now() - startedAt >= ms) finish();
      });
      const timer = setTimeout(finish, ms);
    });
  }
  try {
    if (
      typeof chrome !== 'undefined' &&
      chrome.runtime &&
      chrome.runtime.onMessage &&
      typeof chrome.runtime.onMessage.addListener === 'function'
    ) {
      chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
        if (!message) return false;
        if (message.type === 'BRIDGE_TICK') {
          notifyBridgeTick();
          return false;
        }
        if (message.type === 'BRIDGE_PING') {
          let payload = { ok: true, pong: true };
          try {
            const pageError = checkAndReportPageError();
            let hasInputBox = false;
            try {
              hasInputBox = Boolean(currentAdapter && currentAdapter.findInputBox());
            } catch {}
            payload = {
              ok: true,
              pong: true,
              platform,
              ready: pageError ? false : enterpriseChatReady(),
              hasInputBox,
              busy: isTabBusy(),
              hasUnsentInput: hasUnsentInputText(),
              pageError: pageError || null,
              title: currentPageTitle(),
              url: currentPageUrl(),
              lastActivityAt
            };
          } catch {}
          sendResponse(payload);
          return false;
        }
        return false;
      });
    }
  } catch {}

  // 1. Platform Detection
  function isGeminiEnterpriseHost(host) {
    const h = String(host || '').toLowerCase();
    return (
      h === 'vertexaisearch.cloud.google' ||
      h.endsWith('.vertexaisearch.cloud.google') ||
      h === 'vertexaisearch.cloud.google.com' ||
      h.endsWith('.vertexaisearch.cloud.google.com')
    );
  }

  function isAIPassHost(host) {
    const h = String(host || '').toLowerCase();
    return h === 'de.aipass.net' || h.endsWith('.de.aipass.net') || h === 'aipass.go.th' || h.endsWith('.aipass.go.th');
  }

  function getPlatform() {
    const host = window.location.hostname;
    if (host.includes('gemini.google.com')) return 'Gemini';
    if (isGeminiEnterpriseHost(host)) return 'Gemini Enterprise';
    if (host.includes('chatgpt.com') || host.includes('chat.openai.com')) return 'ChatGPT';
    if (host.includes('claude.ai')) return 'Claude';
    if (host === 'de.aipass.net' || host.endsWith('.de.aipass.net')) return 'AI Pass';
    return 'WebChat';
  }

  const platform = getPlatform();
  const useDeepDom = platform === 'Gemini Enterprise';

  // 1a. Gemini Enterprise main-world answers (enterprise-main.js).
  // The page's own data (ucs-summary.answer) is complete as soon as the
  // answer finishes, while the rendered DOM lags behind in hidden tabs
  // (ucs-text-streamer barely animates there). The main-world script
  // hands over a random per-page channel id on first contact (probe ->
  // ready); requests without it are ignored there, and responses
  // without it are ignored here. When it does not answer at all, every
  // path below falls back to DOM extraction.
  const ENTERPRISE_MAIN_READY_EVENT = 'gemini-bridge:enterprise-main:ready';
  const ENTERPRISE_MAIN_PROBE_EVENT = 'gemini-bridge:enterprise-main:probe';
  const ENTERPRISE_MAIN_REQUEST_EVENT = 'gemini-bridge:enterprise-main:getLatestAnswer';
  const ENTERPRISE_MAIN_RESPONSE_EVENT = 'gemini-bridge:enterprise-main:latestAnswer';
  const ENTERPRISE_MAIN_TIMEOUT_MS = 250;

  let enterpriseMainChannelId = null;
  let enterpriseMainUnavailable = false;
  let enterpriseMainCache = null;
  let enterpriseMainCacheAt = 0;
  let enterpriseMainPending = null;
  let enterpriseMainInFlight = null;
  let enterpriseMainSeq = 0;
  let enterpriseMainListenersRegistered = false;
  const enterpriseMainChannelWaiters = new Set();

  // Sync readers use the cache only while it is fresh (just refreshed
  // by monitorResponse / the baseline fetch). A cache from a finished
  // prompt must not make later sync checks (new-chat detection, submit
  // detection) read a stale previous answer - those fall back to DOM.
  function freshEnterpriseMainCache(maxAgeMs = 2000) {
    if (!enterpriseMainCache) return null;
    return Date.now() - enterpriseMainCacheAt <= maxAgeMs ? enterpriseMainCache : null;
  }

  function dispatchEnterpriseMainEvent(type, detail) {
    try {
      if (!window || typeof window.dispatchEvent !== 'function') return false;
      let event;
      if (typeof CustomEvent === 'function') {
        event = new CustomEvent(type, { detail });
      } else if (typeof Event === 'function') {
        event = new Event(type);
        event.detail = detail;
      } else {
        return false;
      }
      window.dispatchEvent(event);
      return true;
    } catch {
      return false;
    }
  }

  // Gemini Enterprise answer data carries internal [[name:...]] markers
  // (e.g. [[section:...]] headings the page renders as section headers,
  // citations) that must not reach the harness as text. Strip them
  // outside fenced code blocks only: fence contents such as tool_call
  // JSON must stay byte-exact. Marker-only lines are dropped, runs of
  // blank lines outside fences collapse to one blank line, and the
  // result is trimmed.
  function stripEnterpriseInternalMarkers(text) {
    const markerRe = /\[\[[A-Za-z0-9_][A-Za-z0-9_.\-/]*(?::[^\]\n]*?)?\]\]/;
    const markerWithSpacesRe = /[ \t]*\[\[[A-Za-z0-9_][A-Za-z0-9_.\-/]*(?::[^\]\n]*?)?\]\][ \t]*/g;
    const fenceRe = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/;
    let fence = null;
    const out = [];
    let blankRun = 0;
    for (const rawLine of String(text || '').split('\n')) {
      const fenceMatch = rawLine.match(fenceRe);
      if (fence) {
        out.push(rawLine);
        blankRun = 0;
        if (
          fenceMatch &&
          fenceMatch[1].charAt(0) === fence.char &&
          fenceMatch[1].length >= fence.length &&
          fenceMatch[2].trim() === ''
        ) {
          fence = null;
        }
        continue;
      }
      if (fenceMatch) {
        fence = { char: fenceMatch[1].charAt(0), length: fenceMatch[1].length };
        out.push(rawLine);
        blankRun = 0;
        continue;
      }
      const hadMarker = markerRe.test(rawLine);
      const cleaned = rawLine.replace(markerWithSpacesRe, (match, offset, whole) => {
        const before = offset > 0 ? whole.charAt(offset - 1) : '';
        const afterIndex = offset + match.length;
        const after = afterIndex < whole.length ? whole.charAt(afterIndex) : '';
        if (before && !/\s/.test(before) && after && !/\s/.test(after) && /[ \t]/.test(match)) return ' ';
        return '';
      });
      if (!cleaned.trim()) {
        if (hadMarker) continue;
        blankRun++;
        if (blankRun > 1) continue;
        out.push('');
        continue;
      }
      blankRun = 0;
      out.push(cleaned);
    }
    return out.join('\n').trim();
  }

  function normalizeEnterpriseMainAnswer(detail) {
    return {
      found: Boolean(detail.found),
      turnId: detail.turnId === null || detail.turnId === undefined ? null : String(detail.turnId),
      state: typeof detail.state === 'string' ? detail.state : null,
      isPartial: Boolean(detail.isPartial),
      hasError: Boolean(detail.hasError),
      hasAnswerData:
        detail.hasAnswerData === null || detail.hasAnswerData === undefined
          ? Boolean(detail.found && typeof detail.state === 'string')
          : Boolean(detail.hasAnswerData),
      text: stripEnterpriseInternalMarkers(typeof detail.text === 'string' ? detail.text : ''),
      summaryCount:
        typeof detail.summaryCount === 'number' && Number.isFinite(detail.summaryCount) ? detail.summaryCount : null,
      // Identities of ALL summaries, for the pre-send snapshot: an answer
      // whose turnId/requestId or per-element stamp was already present at
      // submit time is the previous reply, never the new one.
      turnIds: Array.isArray(detail.turnIds)
        ? detail.turnIds.filter((v) => typeof v === 'string' && v).map((v) => String(v))
        : [],
      summaryIds: Array.isArray(detail.summaryIds)
        ? detail.summaryIds.filter((v) => typeof v === 'string' && v).map((v) => String(v))
        : [],
      summaryId:
        detail.summaryId === null || detail.summaryId === undefined || detail.summaryId === ''
          ? null
          : String(detail.summaryId),
      // Enterprise policy refusal: reasons such as
      // CUSTOMER_POLICY_VIOLATION, plus the ucs-banned-answer marker.
      answerSkippedReasons: Array.isArray(detail.answerSkippedReasons)
        ? detail.answerSkippedReasons.filter((v) => typeof v === 'string' && v).map((v) => String(v))
        : [],
      banned: Boolean(detail.banned),
      // Enterprise daily quota: the usage-limit card's localized
      // title/body, accepted only as an object with both string fields.
      usageLimit:
        detail.usageLimit &&
        typeof detail.usageLimit === 'object' &&
        typeof detail.usageLimit.title === 'string' &&
        typeof detail.usageLimit.body === 'string'
          ? { title: detail.usageLimit.title, body: detail.usageLimit.body }
          : null
    };
  }

  // Enterprise daily-quota message from the usage-limit card's
  // title/body; a default English message when the card carried no
  // readable text, so the bridge still sees a quota-shaped error.
  function enterpriseUsageLimitMessage(usageLimit) {
    const title = usageLimit && typeof usageLimit.title === 'string' ? usageLimit.title.trim() : '';
    const body = usageLimit && typeof usageLimit.body === 'string' ? usageLimit.body.trim() : '';
    if (title && body) return `${title}: ${body}`;
    if (body) return body;
    if (title) return title;
    return 'Gemini Enterprise daily quota reached: the daily usage limit has been reached.';
  }

  function enterprisePolicyBlockMessage(reasons) {
    const list = Array.isArray(reasons) ? reasons.filter((v) => typeof v === 'string' && v) : [];
    return (
      `Gemini Enterprise blocked the prompt${list.length ? ` (${list.join(', ')})` : ''}: ` +
      "the organization's security policy rejected it, likely because tool output contained credentials or personal data."
    );
  }

  function onEnterpriseMainReady(event) {
    try {
      const detail = event && event.detail ? event.detail : null;
      const channelId = detail && typeof detail.channelId === 'string' ? detail.channelId : '';
      if (!channelId) return;
      enterpriseMainChannelId = channelId;
      enterpriseMainUnavailable = false;
      for (const waiter of [...enterpriseMainChannelWaiters]) {
        try {
          waiter();
        } catch {}
      }
    } catch {}
  }

  function onEnterpriseMainResponse(event) {
    try {
      const detail = event && event.detail ? event.detail : null;
      if (!detail || typeof detail !== 'object') return;
      if (enterpriseMainChannelId && detail.channelId !== enterpriseMainChannelId) return;
      if (!enterpriseMainPending || detail.requestId !== enterpriseMainPending.requestId) return;
      const payload = normalizeEnterpriseMainAnswer(detail);
      const pending = enterpriseMainPending;
      enterpriseMainPending = null;
      enterpriseMainCache = payload;
      enterpriseMainCacheAt = Date.now();
      pending.resolve(payload);
    } catch {}
  }

  function waitForEnterpriseMainChannel(timeoutMs) {
    return new Promise((resolve) => {
      if (enterpriseMainChannelId) {
        resolve(true);
        return;
      }
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        enterpriseMainChannelWaiters.delete(onReady);
        resolve(ok);
      };
      const onReady = () => finish(true);
      enterpriseMainChannelWaiters.add(onReady);
      const dispatched = dispatchEnterpriseMainEvent(ENTERPRISE_MAIN_PROBE_EVENT, { source: 'gemini-bridge-content' });
      if (!dispatched) {
        finish(false);
        return;
      }
      if (done) return;
      bridgeSleep(timeoutMs).then(() => finish(Boolean(enterpriseMainChannelId)));
    });
  }

  function requestEnterpriseMainAnswerOnce(timeoutMs) {
    return new Promise((resolve) => {
      if (!enterpriseMainChannelId) {
        resolve(null);
        return;
      }
      let done = false;
      const finish = (payload) => {
        if (done) return;
        done = true;
        if (enterpriseMainPending && enterpriseMainPending.requestId === requestId) enterpriseMainPending = null;
        resolve(payload);
      };
      const requestId = `req-${Date.now()}-${++enterpriseMainSeq}-${Math.random().toString(36).slice(2, 10)}`;
      enterpriseMainPending = { requestId, resolve: finish };
      const dispatched = dispatchEnterpriseMainEvent(ENTERPRISE_MAIN_REQUEST_EVENT, {
        channelId: enterpriseMainChannelId,
        requestId,
        action: 'getLatestAnswer',
        source: 'gemini-bridge-content'
      });
      if (!dispatched) {
        finish(null);
        return;
      }
      if (done) return;
      bridgeSleep(timeoutMs).then(() => finish(null));
    });
  }

  // One main-world fetch at a time. Resolves the fresh answer payload
  // (found:false included - the script answered, there is just no turn
  // yet), or null when the script does not answer. Null marks the
  // channel unavailable - and clears the cache - until the main-world
  // script announces itself again, so DOM-fallback checks stay fast.
  function requestEnterpriseMainAnswer() {
    if (platform !== 'Gemini Enterprise') return Promise.resolve(null);
    if (enterpriseMainInFlight) return enterpriseMainInFlight;
    if (enterpriseMainUnavailable) return Promise.resolve(null);

    const promise = (async () => {
      if (!enterpriseMainChannelId) {
        const gotChannel = await waitForEnterpriseMainChannel(ENTERPRISE_MAIN_TIMEOUT_MS);
        if (!gotChannel) {
          enterpriseMainUnavailable = true;
          enterpriseMainCache = null;
          return null;
        }
      }
      const payload = await requestEnterpriseMainAnswerOnce(ENTERPRISE_MAIN_TIMEOUT_MS);
      if (!payload) {
        enterpriseMainUnavailable = true;
        enterpriseMainChannelId = null;
        enterpriseMainCache = null;
        return null;
      }
      return payload;
    })();
    enterpriseMainInFlight = promise;
    const clearInFlight = () => {
      if (enterpriseMainInFlight === promise) enterpriseMainInFlight = null;
    };
    promise.then(clearInFlight, clearInFlight);
    return promise;
  }

  function initEnterpriseMainClient() {
    if (platform !== 'Gemini Enterprise' || enterpriseMainListenersRegistered) return;
    try {
      if (!window || typeof window.addEventListener !== 'function') return;
      window.addEventListener(ENTERPRISE_MAIN_READY_EVENT, onEnterpriseMainReady);
      window.addEventListener(ENTERPRISE_MAIN_RESPONSE_EVENT, onEnterpriseMainResponse);
      enterpriseMainListenersRegistered = true;
      // First contact: if enterprise-main.js loaded before us it answers
      // this probe synchronously with its channel id. If it loads after
      // us, its own ready announcement reaches the listeners above (and
      // the first requestEnterpriseMainAnswer() probes again anyway).
      dispatchEnterpriseMainEvent(ENTERPRISE_MAIN_PROBE_EVENT, { source: 'gemini-bridge-content' });
    } catch {}
  }

  function teardownEnterpriseMainClient() {
    try {
      if (enterpriseMainListenersRegistered && window && typeof window.removeEventListener === 'function') {
        window.removeEventListener(ENTERPRISE_MAIN_READY_EVENT, onEnterpriseMainReady);
        window.removeEventListener(ENTERPRISE_MAIN_RESPONSE_EVENT, onEnterpriseMainResponse);
      }
    } catch {}
    enterpriseMainListenersRegistered = false;
    enterpriseMainPending = null;
    enterpriseMainChannelId = null;
    enterpriseMainCache = null;
    enterpriseMainChannelWaiters.clear();
  }

  initEnterpriseMainClient();

  function tabFocused() {
    try {
      if (typeof document.hasFocus === 'function') return document.hasFocus();
      return document.visibilityState === 'visible';
    } catch {
      return false;
    }
  }

  function visibilityFields() {
    let visibilityState = null;
    try {
      visibilityState = document.visibilityState || null;
    } catch {}
    return { visibilityState, focused: tabFocused() };
  }

  function getSearchRoots(root = document) {
    const roots = [];
    const queue = [root];
    while (queue.length > 0) {
      const scope = queue.shift();
      if (!scope || typeof scope.querySelectorAll !== 'function') continue;
      roots.push(scope);
      const walkerRoot = scope === document ? document.documentElement || document : scope;
      if (!walkerRoot || typeof walkerRoot.querySelectorAll !== 'function') continue;
      const elements = walkerRoot.querySelectorAll('*');
      for (let i = 0; i < elements.length; i++) {
        if (elements[i].shadowRoot) {
          queue.push(elements[i].shadowRoot);
        }
      }
    }
    return roots;
  }

  function queryAllDeep(selector, root = document) {
    const results = [];
    const seen = new Set();
    for (const scope of getSearchRoots(root)) {
      try {
        for (const el of scope.querySelectorAll(selector)) {
          if (!seen.has(el)) {
            seen.add(el);
            results.push(el);
          }
        }
      } catch {}
    }
    return results;
  }

  // Gemini Enterprise shows a "prompt too large" error instead of an
  // answer when the conversation exceeds its size limit. The text is a
  // short heading/detail node, never the user's own typed prompt.
  function findPromptTooLargeText() {
    try {
      for (const root of getSearchRoots(document)) {
        if (!root) continue;
        let walker = null;
        try {
          walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        } catch {
          continue;
        }
        if (!walker) continue;
        let node = walker.nextNode();
        while (node) {
          const text = String(node.nodeValue || node.textContent || '').trim();
          if (text && text.length <= 400 && /PROMPT_TOO_LARGE|ขนาดเกินขีดจำกัด/.test(text)) {
            const parent =
              node.parentElement || (node.parentNode && node.parentNode.nodeType === 1 ? node.parentNode : null);
            let skip = false;
            if (parent) {
              try {
                if (isInQuestionBlock(parent)) skip = true;
              } catch {}
              let cur = parent;
              for (let depth = 0; cur && !skip && depth < 20; depth++) {
                const tag = typeof cur.tagName === 'string' ? cur.tagName.toUpperCase() : '';
                if (tag === 'TEXTAREA' || tag === 'INPUT') skip = true;
                else if (cur.isContentEditable === true) skip = true;
                else if (
                  typeof cur.getAttribute === 'function' &&
                  cur.getAttribute('contenteditable') !== null &&
                  cur.getAttribute('contenteditable') !== 'false'
                ) {
                  skip = true;
                }
                cur = deepParent(cur);
              }
            }
            if (!skip) return text;
          }
          node = walker.nextNode();
        }
      }
    } catch {}
    return null;
  }

  function queryDeep(selector, root = document) {
    if (root && typeof root.querySelector === 'function') {
      try {
        const direct = root.querySelector(selector);
        if (direct) return direct;
      } catch {}
    }
    for (const scope of getSearchRoots(root)) {
      if (scope === root) continue;
      try {
        const match = scope.querySelector(selector);
        if (match) return match;
      } catch {}
    }
    return null;
  }

  function domQuery(selector, root = document) {
    return useDeepDom ? queryDeep(selector, root) : root.querySelector(selector);
  }

  function domQueryAll(selector, root = document) {
    return useDeepDom ? queryAllDeep(selector, root) : Array.from(root.querySelectorAll(selector));
  }

  const ACCOUNT_NAME_UI_WORDS = new Set([
    'new chat',
    'settings',
    'search',
    'history',
    'upgrade',
    'help',
    'share',
    'sign in',
    'แชทใหม่',
    'ตั้งค่า',
    'ค้นหา',
    'ประวัติ',
    'อัปเกรด',
    'ช่วยเหลือ',
    'แชร์',
    'เข้าสู่ระบบ'
  ]);

  // The account label is a display name (e.g. "Test User"), never an email.
  function looksLikeAccountName(raw) {
    const text = String(raw || '').replace(/\s+/g, ' ').trim();
    if (text.length < 2 || text.length > 60) return false;
    if (text.includes('@') || /\d/.test(text)) return false;
    if (ACCOUNT_NAME_UI_WORDS.has(text.toLowerCase())) return false;
    // Mostly letters plus spaces: allow spaces and common name punctuation,
    // but every remaining character must be a Unicode letter (Thai included).
    const letters = text.replace(/[\s.'’\-]/g, '');
    return letters.length >= 2 && /^\p{L}+$/u.test(letters);
  }

  function hasAccountMenuContext(el) {
    return Boolean(
      el.closest('button, a, [role="button"]') ||
        el.closest('header, nav, aside, [role="banner"], [role="navigation"], [role="complementary"]')
    );
  }

  // 1b. Session detection: the tab runs inside the real Chrome profile, so it
  // answers with whatever account is signed in there. We only report the
  // signed-in state and a masked account label, never cookies or tokens.
  function getSessionState() {
    try {
      const host = window.location.hostname;

      if (host.includes('gemini.google.com')) {
        // Signed out pages render a ServiceLogin anchor in the header.
        if (document.querySelector('a[href*="accounts.google.com/ServiceLogin"], a[href*="accounts.google.com/signin"]')) {
          return { signedIn: false, account: null };
        }

        // Signed in pages: the account menu link points to SignOutOptions
        // (language-independent href); its aria-label is localized.
        const accountEl = document.querySelector('a[href*="SignOutOptions"]');
        if (accountEl) {
          const raw = accountEl.getAttribute('aria-label') || '';
          return { signedIn: true, account: raw ? maskAccount(raw) : null };
        }

        return { signedIn: null, account: null };
      }

      if (isGeminiEnterpriseHost(host)) {
        if (queryDeep('a[href*="accounts.google.com/ServiceLogin"], a[href*="accounts.google.com/signin"]')) {
          return { signedIn: false, account: null };
        }
        // The nav account label may be a display name, not an email. Read it
        // first: a chat-history/copy button can carry a whole prompt as its
        // aria-label, mentioning "Google Account" without being the account.
        const navAccountEl = queryDeep('.nav-account-name') || document.querySelector('.nav-account-name');
        if (navAccountEl) {
          const raw = (navAccountEl.getAttribute('title') || navAccountEl.innerText || navAccountEl.textContent || '').trim();
          if (raw) return { signedIn: true, account: maskAccount(raw) };
        }
        const accountEl = queryDeep(
          'a[href*="SignOutOptions"], button[aria-label^="Google Account" i], button[aria-label^="บัญชี Google" i]'
        );
        if (accountEl) {
          const raw = accountEl.getAttribute('aria-label') || '';
          // A very long label is a prompt, not an account name.
          if (raw.length > 200) return { signedIn: true, account: null };
          return { signedIn: true, account: raw ? maskAccount(raw) : null };
        }
        if (currentAdapter && currentAdapter.findInputBox()) {
          return { signedIn: true, account: null };
        }
        return { signedIn: null, account: null };
      }

      if (isAIPassHost(host)) {
        // Signed-out AI Pass pages show a login link; signed-in pages carry the
        // account email on the user/profile menu (aria-label or visible text)
        // or somewhere in the header/nav/sidebar.
        if (
          domQuery(
            'a[href*="/login"], a[href*="/signin"], a[href*="accounts.google.com/ServiceLogin"], a[href*="accounts.google.com/signin"], button[aria-label*="sign in" i], button[aria-label*="เข้าสู่ระบบ" i]'
          )
        ) {
          return { signedIn: false, account: null };
        }
        const accountEl = domQuery(
          '[aria-label*="@"], button[aria-label*="account" i], button[aria-label*="profile" i], button[aria-label*="บัญชี" i], button[aria-label*="โปรไฟล์" i], header img[alt*="@"], nav img[alt*="@"]'
        );
        if (accountEl) {
          const raw = `${accountEl.getAttribute('aria-label') || ''} ${accountEl.getAttribute('alt') || ''} ${
            accountEl.innerText || accountEl.textContent || ''
          }`.trim();
          return { signedIn: true, account: raw ? maskAccount(raw) : null };
        }
        for (const scope of ['header', 'nav', 'aside', '[role="banner"]', '[role="navigation"]', '[role="complementary"]']) {
          const el = document.querySelector(scope);
          const text = el && (el.innerText || el.textContent || '');
          const match = text && text.match(/[\w.+-]+@[\w.-]+/);
          if (match) return { signedIn: true, account: maskAccount(match[0]) };
        }
        // The account label can be a display name with no email or aria-label.
        const nameCandidates = domQueryAll(
          'span[class*="truncate"][class*="text-text-primary"], span[class*="truncate"][class*="font-medium"], [class*="truncate"][class*="text-text-primary"]'
        );
        const names = nameCandidates
          .map((el) => ({ el, text: (el.innerText || el.textContent || '').trim() }))
          .filter(({ text }) => looksLikeAccountName(text));
        const preferred = names.find(({ el }) => hasAccountMenuContext(el)) || names[0];
        if (preferred) return { signedIn: true, account: maskAccount(preferred.text) };
        if (currentAdapter && currentAdapter.findInputBox()) {
          return { signedIn: true, account: null };
        }
        return { signedIn: null, account: null };
      }

      if (host.includes('chatgpt.com') || host.includes('chat.openai.com')) {
        const signIn = document.querySelector('a[href*="/auth/login"], button[data-testid="login-button"]');
        const profile = document.querySelector('[data-testid="profile-button"], button[aria-label*="account" i]');
        if (signIn) return { signedIn: false, account: null };
        let account = null;
        if (profile) {
          const raw = `${profile.getAttribute('aria-label') || ''} ${profile.innerText || profile.textContent || ''}`.trim();
          const match = raw.match(/[\w.+-]+@[\w.-]+/);
          if (match) account = maskAccount(match[0]);
        }
        return { signedIn: profile ? true : null, account };
      }

      if (host.includes('claude.ai')) {
        const signIn = document.querySelector('a[href*="/login"], button[data-testid="login-with-google"]');
        const userMenu = document.querySelector('[data-testid="user-menu"], button[aria-label*="settings" i], [data-testid="avatar"]');
        if (signIn) return { signedIn: false, account: null };
        let account = null;
        if (userMenu) {
          const raw = `${userMenu.getAttribute('aria-label') || ''} ${userMenu.innerText || userMenu.textContent || ''}`.trim();
          const match = raw.match(/[\w.+-]+@[\w.-]+/);
          if (match) account = maskAccount(match[0]);
        }
        return { signedIn: userMenu ? true : null, account };
      }
    } catch (err) {
      /* DOM changed: report unknown rather than a wrong state */
    }
    return { signedIn: null, account: null };
  }

  function maskAccount(label) {
    const text = String(label).trim();
    const match = text.match(/[\w.+-]+@[\w.-]+/);
    const email = match ? match[0] : '';
    const at = email.indexOf('@');
    if (at < 1) return text.slice(0, 24).trim();
    const name = email.slice(0, at);
    const domain = email.slice(at + 1);
    return `${name.slice(0, 2)}***@${domain}`;
  }


  // Reply text as markdown with code fences restored (see markdown.js); innerText as a fallback.
  function readReply(el) {
    if (!el) return '';
    const md = globalThis.__geminiBridgeMarkdown;
    if (md && typeof md.domToMarkdown === 'function') {
      try {
        const out = md.domToMarkdown(el);
        if (out) return out;
      } catch (err) {
        console.warn('[Agent Bridge] markdown extraction failed, using innerText', err);
      }
    }
    return (el.innerText || el.textContent || '').trim();
  }

  function isElementDisabled(el) {
    if (!el) return true;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return true;
    const root = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
    const host = root && root.host ? root.host : null;
    if (host && (host.disabled || host.getAttribute('aria-disabled') === 'true')) return true;
    return false;
  }

  function isVisible(el) {
    if (!el) return false;
    if (isElementDisabled(el)) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function firstVisible(selectors, predicate = null) {
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (isVisible(el) && (!predicate || predicate(el))) return el;
      }
    }
    return null;
  }

  function firstVisibleDeep(selectors, root = document, predicate = null) {
    const scopes = getSearchRoots(root);
    for (const sel of selectors) {
      for (const scope of scopes) {
        try {
          for (const el of scope.querySelectorAll(sel)) {
            if (isVisible(el) && (!predicate || predicate(el))) return el;
          }
        } catch {}
      }
    }
    return null;
  }

  function ariaLabelText(el) {
    try {
      return ((el && el.getAttribute && el.getAttribute('aria-label')) || '').trim();
    } catch {
      return '';
    }
  }

  // Enterprise renders the whole submitted prompt as some element's
  // aria-label while submitting. A prompt that mentions "stop", "send" or
  // "new chat" must never be mistaken for that control, so a control label
  // only counts when it is short.
  function hasShortAriaLabel(el, maxLength = 30) {
    return ariaLabelText(el).length <= maxLength;
  }

  const STOP_LABEL_RE = /^(stop|stop generating|stop response|cancel|หยุด)/i;

  function busyError(message) {
    const err = new Error(message);
    err.errorType = 'tab_busy';
    err.code = 'tab_busy';
    return err;
  }

  // The send control turns into Stop while an answer streams. Only a short,
  // stop-like label or a stop class counts, so a plain unlabeled send button
  // is never mistaken for it.
  function looksLikeStopControl(el) {
    if (!el) return false;
    const label = ariaLabelText(el);
    if (label && label.length <= 30 && STOP_LABEL_RE.test(label)) return true;
    const cls = typeof el.className === 'string' ? el.className : '';
    return /(^|[\s_-])stop([\s_-]|$)/i.test(cls);
  }

  // The real stop control says exactly "Stop" (or a short variant). Elements
  // matched by class/icon selectors may carry no aria-label at all; those
  // still count, but a present label must be short and stop-like.
  function isRealStopButton(el) {
    if (!el || !isVisible(el)) return false;
    if (isInQuestionBlock(el)) return false;
    const label = ariaLabelText(el);
    if (!label) return true;
    return label.length <= 30 && STOP_LABEL_RE.test(label);
  }

  function isUsableControlButton(el) {
    return hasShortAriaLabel(el) && !isInQuestionBlock(el);
  }

  // Parent that crosses shadow boundaries (mock and real DOMs differ here:
  // shadow children have parentElement === null, so also look at parentNode / host).
  function deepParent(el) {
    if (!el) return null;
    if (el.parentElement) return el.parentElement;
    const pn = el.parentNode;
    if (pn && pn.nodeType === 1) return pn;
    if (pn && pn.host) return pn.host;
    const rootNode = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
    if (rootNode && rootNode.host) return rootNode.host;
    return null;
  }

  function isInQuestionBlock(el) {
    let cur = el;
    for (let depth = 0; cur && depth < 12; depth++) {
      const cls = typeof cur.className === 'string' ? cur.className : '';
      if ((' ' + cls + ' ').includes(' question-block ')) return true;
      if (cur.classList && typeof cur.classList.contains === 'function' && cur.classList.contains('question-block')) return true;
      cur = deepParent(cur);
    }
    return false;
  }

  // A ucs-response-markdown part only counts as answer text when none of its
  // ancestors (up to the enclosing ucs-summary) is a thinking/activity/
  // suggestions/footer/attachment/question region.
  const ANSWER_EXCLUDED_TAGS = new Set([
    'UCS-ANSWER-FOOTER',
    'UCS-SUMMARY-ATTACHMENTS',
    'UCS-ACTIVITY-TIMELINE',
    'UCS-THINKING',
    'UCS-REASONING',
    'UCS-THOUGHTS',
    'MODEL-THOUGHTS'
  ]);
  const ANSWER_EXCLUDED_CLASSES = ['thinking-group', 'suggestions-wrapper', 'answer-footer', 'summary-attachments', 'question-block'];

  function isExcludedAnswerPart(el, boundary) {
    let cur = el;
    for (let depth = 0; cur && depth < 16; depth++) {
      const tag = cur.tagName ? String(cur.tagName).toUpperCase() : '';
      if (ANSWER_EXCLUDED_TAGS.has(tag)) return true;
      const cls = typeof cur.className === 'string' ? cur.className : '';
      if (ANSWER_EXCLUDED_CLASSES.some((c) => (' ' + cls + ' ').includes(' ' + c + ' '))) return true;
      if (cur === boundary) break;
      cur = deepParent(cur);
    }
    return false;
  }

  function isDescendantOf(el, ancestor) {
    let cur = deepParent(el);
    for (let depth = 0; cur && depth < 16; depth++) {
      if (cur === ancestor) return true;
      cur = deepParent(cur);
    }
    return false;
  }

  // Standalone lines that are chrome around an Enterprise answer, not the
  // answer: per-part "Gemini replied" headers, icon ligature words the
  // innerText fallback leaves behind, and link accessibility labels.
  const ENTERPRISE_ICON_LIGATURE_LINES = new Set([
    'keyboard_arrow_up',
    'keyboard_arrow_down',
    'arrow_circle_down',
    'arrow_circle_up',
    'arrow_upward',
    'arrow_downward',
    'content_copy',
    'copy',
    'thumb_up',
    'thumb_down',
    'open_in_new',
    'more_vert',
    'more_horiz',
    'ios_share',
    'download'
  ]);

  function cleanEnterpriseReplyText(text) {
    return String(text || '')
      .split('\n')
      .filter((line) => {
        const t = line.trim();
        if (!t) return true;
        if (/^\(?opens in a new tab\)?$/i.test(t)) return false;
        if (/^gemini replied[:\s]*$/i.test(t)) return false;
        if (ENTERPRISE_ICON_LIGATURE_LINES.has(t.toLowerCase())) return false;
        return true;
      })
      .join('\n')
      .trim();
  }

  // Enterprise shares the send-button class with the microphone button; never send via the mic.
  function isMicrophoneButton(el) {
    if (!el) return false;
    const cls = typeof el.className === 'string' ? el.className : '';
    if (cls.split(/\s+/).includes('microphone')) return true;
    if (el.classList && typeof el.classList.contains === 'function' && el.classList.contains('microphone')) return true;
    const aria = ((el.getAttribute && el.getAttribute('aria-label')) || '').toLowerCase();
    return aria.includes('microphone');
  }

  function findVisibleButtonByIconText(iconNames, root = document) {
    const names = new Set(iconNames.map((n) => n.toLowerCase()));
    const buttons = queryAllDeep('button, md-icon-button, md-filled-icon-button, md-filled-button, [role="button"]', root);
    for (const btn of buttons) {
      if (!isVisible(btn)) continue;
      const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
      if (aria.includes('feedback') || aria.includes('ความคิดเห็น')) continue;
      const icons = queryAllDeep('md-icon, mat-icon, span.google-symbols, span.material-symbols-outlined, span.material-icons', btn.shadowRoot || btn);
      for (const icon of icons) {
        const iconText = (icon.getAttribute('fonticon') || icon.getAttribute('data-mat-icon-name') || icon.textContent || '').trim().toLowerCase();
        if (names.has(iconText)) return btn;
      }
    }
    return null;
  }

  /* ---------- Gemini Enterprise model selection ----------
   * The Enterprise tab's model menu lives in ucs-model-selector's (open)
   * shadow root as md-menu-item rows; the selected row carries an
   * md-icon.model-selected-icon ("check"). Clicking a row switches the
   * model even while the menu is closed; the trigger button
   * ([aria-label="Choose model"]) opens the menu when a direct click does
   * not take. Matching is loose (see normalizeEnterpriseDesiredVariant):
   * lowercase, "gemini" stripped, digits/dots kept for flash/pro.
   */
  function enterpriseModelTokens(text) {
    const expanded = [];
    for (const rawToken of String(text || '')
      .toLowerCase()
      .replace(/·/g, ' ')
      .replace(/[^a-z0-9.]+/g, ' ')
      .trim()
      .split(/\s+/)) {
      const token = rawToken.replace(/^\.+|\.+$/g, '');
      if (!token || token === 'gemini' || token === 'check') continue;
      // Compact forms: "3.8flash" / "3.1pro" tokenise as version + kind.
      const compact = token.match(/^(\d+\.\d+)(flash|pro)$/);
      if (compact) expanded.push(compact[1], compact[2]);
      else expanded.push(token);
    }
    return expanded;
  }

  function canonicalEnterpriseModelFromTokens(tokens) {
    if (!tokens.length) return '';
    if (tokens[0] === 'auto') return 'auto';
    if (tokens.includes('neon')) return 'neon';
    if (tokens.includes('carbon')) return 'carbon';
    if (tokens.includes('hydrogen')) return 'hydrogen';
    if (tokens.includes('argon')) return 'argon';
    if (tokens.includes('flash')) {
      if (tokens.includes('3.8')) return '3.8-flash';
      if (tokens.includes('3.5')) return '3.5-flash';
      return 'flash';
    }
    if (tokens.includes('pro')) {
      if (tokens.includes('3.1')) return '3.1-pro';
      return 'pro';
    }
    return tokens.join('-');
  }

  // Accepts a variant key ('carbon', '3.8-flash'), a display label
  // ('Gemini 4 Neon'), a full routing id ('gemini-enterprise-carbon',
  // 'vertex-neon'), or a { variant } object. Plain Enterprise ids
  // ('gemini-enterprise', 'vertex') normalise to '' (no change).
  function normalizeEnterpriseDesiredVariant(raw) {
    let value = raw;
    if (value && typeof value === 'object') value = value.variant || value.id || value.label || value.name || value.model || '';
    let t = String(value === null || value === undefined ? '' : value).trim().toLowerCase();
    if (!t) return { canonical: '', requested: '' };
    const requested = t;
    t = t.replace(/·.*$/, '').replace(/_/g, '-').replace(/\s+/g, '-');
    if (['gemini-enterprise', 'enterprise', 'gemini-vertex', 'vertex', 'vertex-ai', 'vertexaisearch'].includes(t)) {
      return { canonical: '', requested };
    }
    t = t.replace(/^(?:gemini-)?(?:enterprise|gemini-vertex|vertex(?:-ai|-aisearch)?|vertexaisearch)-+/, '');
    t = t.replace(/^-+|-+$/g, '');
    if (!t || ['enterprise', 'vertex'].includes(t)) return { canonical: '', requested };
    return { canonical: canonicalEnterpriseModelFromTokens(enterpriseModelTokens(t)), requested };
  }

  function enterpriseModelItemLabel(el) {
    // Light DOM first: on the real page an md-menu-item's label is slotted
    // light-DOM content, while the <li role="menuitem"> in its own shadow
    // root is empty (textContent === '') apart from the <slot> projecting
    // that light DOM. Reading the host's light text gives the real label.
    let raw = el ? el.innerText || el.textContent || '' : '';
    if (!String(raw).trim() && el) {
      // Slotted content assigned to a <slot> in this row's shadow root (or
      // in a shadow <li> inside it) is the label when light text is absent.
      const texts = [];
      try {
        const slots = queryAllDeep('slot', el.shadowRoot || el);
        for (const slot of slots) {
          if (!slot || typeof slot.assignedNodes !== 'function') continue;
          for (const node of slot.assignedNodes({ flatten: true })) {
            if (node.nodeType === 3) texts.push(node.nodeValue || '');
            else texts.push(node.innerText || node.textContent || '');
          }
        }
      } catch {}
      if (texts.join(' ').trim()) raw = texts.join(' ');
    }
    if (!String(raw).trim() && el) {
      // An empty shadow <li> still belongs to its md-menu-item host: read
      // the host's light-DOM label instead of reporting this row empty.
      for (let cur = deepParent(el), depth = 0; cur && depth < 4; depth++, cur = deepParent(cur)) {
        if (String(cur.tagName || '').toUpperCase() === 'MD-MENU-ITEM') {
          raw = cur.innerText || cur.textContent || '';
          break;
        }
      }
    }
    if (!String(raw).trim() && el && el.shadowRoot) {
      // Label rendered inside the row's own shadow root: gather its text.
      const texts = [];
      const collect = (node) => {
        for (const child of node.childNodes || []) {
          if (child.nodeType === 3) texts.push(child.nodeValue || '');
          else {
            collect(child);
            if (child.shadowRoot) collect(child.shadowRoot);
          }
        }
      };
      collect(el.shadowRoot);
      raw = texts.join(' ');
    }
    const lines = String(raw)
      .split('\n')
      .map((line) => {
        let cleaned = line.replace(/\bcheck\b/gi, ' ').replace(/\s+/g, ' ').trim();
        if (/check$/i.test(cleaned) && cleaned.length > 5) cleaned = cleaned.slice(0, -5).trim();
        return cleaned;
      })
      .filter(Boolean);
    const first = lines[0] || '';
    // "Auto We choose the best fit" is one menu row; its name is "Auto".
    if (/^auto\b/i.test(first)) return 'Auto';
    return first;
  }

  function enterpriseItemIsSelected(el) {
    if (!el) return false;
    try {
      if (el.getAttribute && el.getAttribute('aria-selected') === 'true') return true;
    } catch {}
    try {
      // The selected check may sit in the row's light DOM (slotted
      // md-icon, as in its textContent) or in its shadow root; search both.
      // Searching only el.shadowRoot misses a light-DOM check now that
      // md-menu-item rows carry their own (empty-<li>) shadow root.
      const scopes = [el];
      if (el.shadowRoot) scopes.push(el.shadowRoot);
      for (const scope of scopes) {
        if (queryAllDeep('md-icon.model-selected-icon, .model-selected-icon', scope).length > 0) return true;
      }
    } catch {}
    return false;
  }

  function findEnterpriseModelItems() {
    const scopes = [];
    for (const selectorEl of queryAllDeep('ucs-model-selector')) {
      scopes.push(selectorEl.shadowRoot || selectorEl);
    }
    if (!scopes.length) scopes.push(document);
    const candidates = [];
    const seen = new Set();
    const collectFrom = (scope, selector) => {
      const found = [];
      for (const el of queryAllDeep(selector, scope)) {
        if (seen.has(el)) continue;
        seen.add(el);
        found.push(el);
      }
      return found;
    };
    for (const scope of scopes) {
      // Prefer md-menu-item rows: their label is slotted light DOM and
      // clicking the md-menu-item itself switches the model. Each such row
      // also has a shadow <li role="menuitem"> whose textContent is EMPTY
      // (the label arrives via its <slot>), so role candidates must not be
      // collected alongside md-menu-items — keeping the innermost candidate
      // per row would keep that empty <li> and drop every real model.
      // Only fall back to role/option selectors when a scope has no
      // md-menu-item at all.
      const menuItems = collectFrom(scope, 'md-menu-item');
      if (menuItems.length) candidates.push(...menuItems);
      else candidates.push(...collectFrom(scope, '.model-option, [role="menuitem"], [role="option"]'));
    }
    const labels = new Map(candidates.map((el) => [el, enterpriseModelItemLabel(el)]));
    // Label-aware row dedup: drop a wrapper only for a descendant candidate
    // with a non-empty label, and never let an element with an empty label
    // replace its labelled ancestor.
    const rows = candidates.filter((el) => {
      if (candidates.some((other) => other !== el && labels.get(other) && isDescendantOf(other, el))) return false;
      if (!labels.get(el) && candidates.some((other) => other !== el && labels.get(other) && isDescendantOf(el, other))) return false;
      return true;
    });
    const items = [];
    for (const el of rows) {
      const label = labels.get(el);
      if (!label) continue;
      const tokens = enterpriseModelTokens(label);
      items.push({ el, label, tokens, canonical: canonicalEnterpriseModelFromTokens(tokens), selected: enterpriseItemIsSelected(el) });
    }
    return items;
  }

  function matchEnterpriseModelItem(items, canonical) {
    if (!canonical || !items.length) return null;
    const exact = items.find((item) => item.canonical === canonical);
    if (exact) return exact;
    // Loose fallbacks: bare "flash" means the 3.8 item (and a versioned
    // request may land on a bare Flash row); bare "pro" similarly.
    if (canonical === 'flash') {
      return items.find((item) => item.tokens.includes('flash')) || null;
    }
    if (canonical === '3.8-flash') {
      return items.find((item) => item.canonical === 'flash' && item.tokens.includes('flash')) || null;
    }
    if (canonical === 'pro') {
      return items.find((item) => item.tokens.includes('pro')) || null;
    }
    if (canonical === '3.1-pro') {
      return items.find((item) => item.canonical === 'pro' && item.tokens.includes('pro')) || null;
    }
    const wanted = canonical.split('-');
    return items.find((item) => wanted.every((token) => item.tokens.includes(token))) || null;
  }

  function findEnterpriseModelTrigger() {
    const scopes = [];
    for (const selectorEl of queryAllDeep('ucs-model-selector')) {
      scopes.push(selectorEl.shadowRoot || selectorEl);
    }
    scopes.push(document);
    for (const scope of scopes) {
      const found = queryAllDeep('button[aria-label="Choose model"], [aria-label="Choose model"]', scope);
      if (found.length) return found[0];
    }
    return null;
  }

  // 2. Modular Platform DOM Adapters
  const Adapters = {
    Gemini: {
      getModelName() {
        // 1. Direct search for any button or label showing Hydrogen (Low/Medium/High) or Argon in the input container or header
        const allButtonsAndChips = document.querySelectorAll(
          'button, [role="button"], span.model-title, [data-test-id*="model"], .mat-mdc-menu-trigger'
        );
        for (const el of allButtonsAndChips) {
          const text = (el.innerText || el.textContent || el.getAttribute('aria-label') || '').trim();
          if (/hydrogen\s*(low|medium|high)/i.test(text)) {
            const match = text.match(/hydrogen\s*(low|medium|high)/i);
            const level = match[1].charAt(0).toUpperCase() + match[1].slice(1).toLowerCase();
            return `Hydrogen ${level}`;
          }
          if (/hydrogen/i.test(text) && text.length < 35) {
            return text.split('\n')[0].trim() || 'Gemini 4 Hydrogen';
          }
          if (/argon/i.test(text) && text.length < 35) {
            return text.split('\n')[0].trim() || 'Gemini 4 Argon';
          }
        }

        const candidateSelectors = [
          'button[data-test-id="model-selector-button"]',
          'button[data-test-id="bard-mode-menu-button"]',
          'button[aria-label*="Hydrogen" i]',
          'button[aria-label*="Argon" i]',
          'button[aria-label*="model" i]',
          '[data-test-id*="model-selector"]',
          '[data-test-id="selected-model-name"]',
          '.model-pill',
          'button span.model-title',
          'bard-mode-switcher button',
          'model-switcher button',
          'header button[aria-haspopup="menu"]',
          'nav button[aria-haspopup="menu"]',
          '.mat-mdc-menu-trigger'
        ];

        for (const selector of candidateSelectors) {
          const el = document.querySelector(selector);
          if (el) {
            const rawText = (el.innerText || el.textContent || el.getAttribute('aria-label') || '').trim();
            if (/hydrogen|ไฮโดรเจน/i.test(rawText)) {
              return 'Gemini 4 Hydrogen';
            }
            if (/argon|อาร์กอน/i.test(rawText)) {
              return 'Gemini 4 Argon';
            }
            if (rawText) {
              const firstLine = rawText.split('\n')[0].trim();
              const notAModel = /^(switch|select|choose|menu|settings|การตั้งค่า|sign in|get app|images|library|new chat|help|feedback|upgrade|account)/i;
              if (firstLine && !notAModel.test(firstLine)) {
                return firstLine;
              }
            }
          }
        }

        // Header and top-bar inspection for Chrome PWA and standalone windows
        const headerElements = document.querySelectorAll(
          'header, [role="banner"], .top-bar, nav, bard-mode-switcher, bard-mode-menu, [data-test-id="top-bar"]'
        );
        for (const container of headerElements) {
          const text = (container.innerText || container.textContent || '').trim();
          if (/gemini\s*4\s*hydrogen|hydrogen|ไฮโดรเจน/i.test(text)) {
            return 'Gemini 4 Hydrogen';
          }
          if (/gemini\s*4\s*argon|argon|อาร์กอน/i.test(text)) {
            return 'Gemini 4 Argon';
          }
        }

        // Inspection across top-level buttons or chips in header
        const topButtons = document.querySelectorAll('header button, nav button, [role="banner"] button, div[role="button"]');
        for (const btn of topButtons) {
          const label = (btn.getAttribute('aria-label') || btn.innerText || '').trim();
          if (/hydrogen|ไฮโดรเจน/i.test(label)) {
            return 'Gemini 4 Hydrogen';
          }
          if (/argon|อาร์กอน/i.test(label)) {
            return 'Gemini 4 Argon';
          }
        }
        return 'Gemini Web';
      },
      findInputBox() {
        return (
          document.querySelector('rich-textarea div[role="textbox"]') ||
          document.querySelector('div[role="textbox"][contenteditable="true"]') ||
          document.querySelector('.ql-editor[contenteditable="true"]') ||
          document.querySelector('rich-textarea [contenteditable="true"]') ||
          document.querySelector('textarea')
        );
      },
      findSendButton() {
        return (
          document.querySelector('.send-button-container button') ||
          document.querySelector('button.send-button') ||
          document.querySelector('button[data-test-id*="send"]') ||
          document.querySelector('button:has(mat-icon[fonticon="send"])') ||
          document.querySelector('button:has(mat-icon[data-mat-icon-name="send"])') ||
          document.querySelector('button:has(span[data-test-id*="send"])') ||
          document.querySelector('button[aria-label*="Send" i]:not([aria-label*="feedback" i])') ||
          document.querySelector('button[aria-label*="ส่ง" i]:not([aria-label*="ความคิดเห็น" i])') ||
          document.querySelector('div[role="button"][aria-label*="Send" i]:not([aria-label*="feedback" i])') ||
          document.querySelector('div[role="button"][aria-label*="ส่ง" i]:not([aria-label*="ความคิดเห็น" i])')
        );
      },
      findStopButton() {
        return (
          document.querySelector('button[aria-label*="Stop" i]') ||
          document.querySelector('button[aria-label*="หยุด" i]') ||
          document.querySelector('button.stop-button') ||
          document.querySelector('.stop-button-container button') ||
          document.querySelector('button:has(mat-icon[fonticon="stop"])')
        );
      },
      getResponseNodes() {
        const responses = document.querySelectorAll('model-response');
        if (responses.length > 0) return responses;
        return document.querySelectorAll('.model-response-text, message-content, [data-message-id], model-turn');
      },
      getLatestResponseText() {
        const responses = this.getResponseNodes();
        if (responses.length > 0) {
          const last = responses[responses.length - 1];
          // The answer, not the "show thinking" panel that also renders markdown.
          const body =
            last.querySelector('message-content .markdown') ||
            last.querySelector('.markdown:not(model-thoughts .markdown)') ||
            last.querySelector('message-content') ||
            last;
          return readReply(body);
        }
        const markdowns = document.querySelectorAll('.markdown');
        return markdowns.length > 0 ? readReply(markdowns[markdowns.length - 1]) : '';
      },
      getResponseCount() {
        return this.getResponseNodes().length;
      },
      findNewChatButton() {
        return firstVisible([
          'side-nav-action-button[data-test-id="new-chat-button"] button',
          '[data-test-id="new-chat-button"] button',
          'button[data-test-id="new-chat-button"]',
          'a[data-test-id="new-chat-button"]',
          'button[aria-label="New chat"]',
          'a[aria-label="New chat"]',
          'button[aria-label="แชทใหม่"]',
          'a[aria-label="แชทใหม่"]'
        ]);
      },
      newChatUrl() {
        const account = (location.pathname.match(/^\/u\/\d+/) || [''])[0];
        const gem = location.pathname.match(/^(?:\/u\/\d+)?\/gem\/([^/]+)/);
        return `${location.origin}${account}${gem ? `/gem/${gem[1]}` : '/app'}`;
      },
      isConversationPath(path) {
        return /^(?:\/u\/\d+)?\/(?:app|gem\/[^/]+)\/[\w-]+/.test(path);
      }
    },

    'Gemini Enterprise': {
      getModelName() {
        const notAModel = /^(switch|select|choose|menu|settings|การตั้งค่า|sign in|images|library|new chat|help|feedback|upgrade|account|search|apps|tools|แชทใหม่)/i;
        // Authoritative source: the option holding md-icon.model-selected-icon
        // inside ucs-model-selector's shadow root. Scanning all options would
        // misreport an unselected model (e.g. Hydrogen while "Auto" is selected).
        const cleanLabel = (text) => {
          const lines = String(text || '')
            .split('\n')
            .map((l) => l.replace(/\bcheck\b/gi, ' ').replace(/\s+/g, ' ').trim())
            .map((l) => (/check$/i.test(l) && l.length > 5 ? l.slice(0, -5).trim() : l))
            .filter(Boolean);
          return lines[0] || '';
        };
        for (const selectorEl of queryAllDeep('ucs-model-selector')) {
          const scope = selectorEl.shadowRoot || selectorEl;
          const icons = queryAllDeep('md-icon.model-selected-icon', scope);
          if (!icons.length) continue;
          for (const icon of icons) {
            let cur = icon;
            for (let depth = 0; cur && depth < 8; depth++) {
              const label = cleanLabel(cur.innerText || cur.textContent || '');
              if (label && label.length < 48 && !notAModel.test(label)) {
                return /^auto(?:\s|$)/i.test(label) ? 'Gemini Enterprise (Auto)' : label;
              }
              cur = deepParent(cur);
            }
          }
          // A selected marker exists but its label did not parse: do not guess
          // from the other (unselected) options in the list.
          return 'Gemini Enterprise';
        }
        const modelSelectors = [
          '[data-test-id*="model" i]',
          '[data-testid*="model" i]',
          'button[aria-label*="model" i]',
          'button[aria-label*="โมเดล" i]',
          'ucs-model-picker',
          'md-outlined-select[aria-label*="model" i]',
          'md-filled-select[aria-label*="model" i]',
          'select[aria-label*="model" i]',
          '.model-pill',
          'span.model-title'
        ];
        for (const sel of modelSelectors) {
          for (const el of queryAllDeep(sel)) {
            const rawText = (el.innerText || el.textContent || el.getAttribute('aria-label') || '').trim();
            if (!rawText) continue;
            if (/hydrogen\s*(low|medium|high)/i.test(rawText)) {
              const m = rawText.match(/hydrogen\s*(low|medium|high)/i);
              return `Hydrogen ${m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase()}`;
            }
            if (/hydrogen|ไฮโดรเจน/i.test(rawText)) return 'Gemini 4 Hydrogen';
            if (/argon|อาร์กอน/i.test(rawText)) return 'Gemini 4 Argon';
            const firstLine = rawText.split('\n')[0].trim();
            if (firstLine && firstLine.length < 48 && !notAModel.test(firstLine)) {
              return firstLine;
            }
          }
        }
        return 'Gemini Enterprise';
      },
      // Switches the tab to the requested Enterprise model before a prompt
      // is injected. No variant (plain gemini-enterprise) is a no-op; an
      // already-selected variant is a no-op; an unknown variant, a missing
      // selector, or a click that never moves the selected check fails the
      // prompt with the available model names — never a silent send under
      // a different model. Returns { changed, model, label }.
      async selectModel(variant) {
        const desired = normalizeEnterpriseDesiredVariant(variant);
        if (!desired.canonical) {
          return { changed: false, model: this.getModelName(), label: null };
        }
        const requestedDisplay =
          String(
            variant && typeof variant === 'object'
              ? variant.variant || variant.id || variant.label || desired.canonical
              : variant || desired.canonical
          ).trim() || desired.canonical;
        const availableNames = (items) => items.map((item) => item.label).join(', ') || '(none found)';
        let items = findEnterpriseModelItems();
        if (!items.length) {
          throw new Error(
            `Gemini Enterprise model selector not found; cannot select requested model "${requestedDisplay}". Available models: ${availableNames(items)}`
          );
        }
        let target = matchEnterpriseModelItem(items, desired.canonical);
        if (!target) {
          throw new Error(
            `Unknown Gemini Enterprise model "${requestedDisplay}": no matching model in the model selector. Available models: ${availableNames(items)}`
          );
        }
        if (target.selected) {
          return { changed: false, model: this.getModelName(), label: target.label };
        }

        const waitForSelected = async (deadlineMs) => {
          while (Date.now() < deadlineMs) {
            await bridgeSleep(100);
            const freshItems = findEnterpriseModelItems();
            const freshTarget = matchEnterpriseModelItem(freshItems, desired.canonical);
            if (freshTarget && freshTarget.selected) {
              target = freshTarget;
              return true;
            }
            if (target && target.el && enterpriseItemIsSelected(target.el)) return true;
          }
          return false;
        };

        // 1. Direct click: works even while the menu is closed.
        try {
          target.el.click();
        } catch {}
        let selected = await waitForSelected(Date.now() + 600);

        // 2. Open the menu with the trigger, then click the row again and
        // wait up to 3 s for the selected check to land on it.
        if (!selected) {
          const trigger = findEnterpriseModelTrigger();
          if (trigger) {
            try {
              trigger.click();
            } catch {}
            await bridgeSleep(250);
          }
          items = findEnterpriseModelItems();
          target = matchEnterpriseModelItem(items, desired.canonical) || target;
          if (target.selected) {
            selected = true;
          } else {
            try {
              target.el.click();
            } catch {}
            selected = await waitForSelected(Date.now() + 3000);
          }
        }

        if (!selected) {
          const refreshed = findEnterpriseModelItems();
          throw new Error(
            `Could not switch Gemini Enterprise model to "${target.label}" (requested "${requestedDisplay}"): the selected-model check did not move to it within 3s. Available models: ${availableNames(
              refreshed.length ? refreshed : items
            )}`
          );
        }

        const model = this.getModelName();
        lastReportedModel = model;
        sendToServer({
          type: 'STATUS',
          platform,
          model,
          ready: enterpriseChatReady(),
          log: `model: ${model} (requested ${desired.requested || desired.canonical})`
        });
        return { changed: true, model, label: target.label };
      },
      findInputBox() {
        return firstVisibleDeep([
          'rich-textarea div[role="textbox"]',
          'rich-textarea [contenteditable="true"]',
          '.ql-editor[contenteditable="true"]',
          'div.ProseMirror[contenteditable="true"]',
          'div[role="textbox"][contenteditable="true"]',
          'div[contenteditable="true"][aria-label]',
          'textarea[aria-label*="Ask" i]',
          'textarea[aria-label*="Search" i]',
          'textarea[aria-label*="Prompt" i]',
          'textarea[aria-label*="Message" i]',
          'textarea[aria-label*="ถาม" i]',
          'textarea[aria-label*="ค้นหา" i]',
          'textarea[placeholder]',
          'textarea',
          'div[contenteditable="true"]',
          'input[type="search"]',
          'input[type="text"][role="combobox"]',
          'input[type="text"][aria-label*="Ask" i]',
          'input[type="text"][aria-label*="Search" i]'
        ]);
      },
      findSendButton() {
        // The microphone (md-icon-button.send-button.microphone, aria "Use
        // microphone") shares the send-button class; it must never be picked.
        const selectors = [
          '.send-button-container button',
          'button.send-button',
          'button[data-test-id*="send" i]',
          'button[data-testid*="send" i]',
          'button[data-test-id*="submit" i]',
          'button[data-testid*="submit" i]',
          'md-icon-button[aria-label*="Send" i]:not([aria-label*="feedback" i])',
          'md-filled-icon-button[aria-label*="Send" i]:not([aria-label*="feedback" i])',
          'md-icon-button[aria-label*="Submit" i]:not([aria-label*="feedback" i])',
          'md-filled-icon-button[aria-label*="Submit" i]:not([aria-label*="feedback" i])',
          'button:has(mat-icon[fonticon="send"])',
          'button:has(mat-icon[data-mat-icon-name="send"])',
          'button:has(mat-icon[fonticon="arrow_upward"])',
          'button[aria-label*="Send" i]:not([aria-label*="feedback" i])',
          'button[aria-label*="Submit" i]:not([aria-label*="feedback" i])',
          'button[aria-label*="Ask" i]:not([aria-label*="feedback" i])',
          'button[aria-label*="ส่ง" i]:not([aria-label*="ความคิดเห็น" i])',
          'div[role="button"][aria-label*="Send" i]:not([aria-label*="feedback" i])',
          'div[role="button"][aria-label*="ส่ง" i]:not([aria-label*="ความคิดเห็น" i])',
          'button[type="submit"]'
        ];
        const scopes = getSearchRoots(document);
        for (const sel of selectors) {
          for (const scope of scopes) {
            try {
              for (const el of scope.querySelectorAll(sel)) {
                if (isVisible(el) && !isMicrophoneButton(el) && isUsableControlButton(el)) return el;
              }
            } catch {}
          }
        }
        const byIcon = findVisibleButtonByIconText(['send', 'arrow_upward']);
        return byIcon && !isMicrophoneButton(byIcon) && isUsableControlButton(byIcon) ? byIcon : null;
      },
      findStopButton() {
        const bySelector = firstVisibleDeep(
          [
            'button[aria-label*="Stop" i]',
            'button[aria-label*="Cancel" i]',
            'button[aria-label*="หยุด" i]',
            'md-icon-button[aria-label*="Stop" i]',
            'md-filled-icon-button[aria-label*="Stop" i]',
            'button[data-test-id*="stop" i]',
            'button[data-testid*="stop" i]',
            'button.stop-button',
            '.stop-button-container button',
            'button:has(mat-icon[fonticon="stop"])',
            'button:has(mat-icon[fonticon="stop_circle"])',
            'button:has(mat-icon[data-mat-icon-name="stop"])'
          ],
          document,
          (el) => isRealStopButton(el)
        );
        if (bySelector) return bySelector;
        const byIcon = findVisibleButtonByIconText(['stop', 'stop_circle']);
        return byIcon && isRealStopButton(byIcon) ? byIcon : null;
      },
      getResponseNodes() {
        // Real Enterprise shape: one ucs-summary per model turn inside
        // ucs-results > ucs-conversation > div.turn. Question blocks are not answers.
        const summaries = queryAllDeep('ucs-summary').filter((el) => !isInQuestionBlock(el));
        if (summaries.length > 0) return summaries;

        const isUserNode = (el) => {
          const author = (el.getAttribute('data-message-author-role') || el.getAttribute('data-author') || '').toLowerCase();
          return author === 'user' || el.hasAttribute('is-user');
        };
        const isThoughtNode = (el) => {
          let cur = el;
          while (cur) {
            const tag = cur.tagName ? cur.tagName.toLowerCase() : '';
            if (tag === 'model-thoughts' || tag === 'ucs-thinking' || tag === 'ucs-reasoning' || tag === 'ucs-thoughts') return true;
            const cls = typeof cur.className === 'string' ? cur.className : '';
            if (cur.classList && cur.classList.contains('thoughts-container')) return true;
            if ((' ' + cls + ' ').includes(' thoughts-container ') || (' ' + cls + ' ').includes(' thinking-group ')) return true;
            cur = deepParent(cur);
          }
          return false;
        };
        const filterTopLevel = (nodes) => {
          const set = new Set(nodes);
          return nodes.filter((node) => {
            if (isUserNode(node) || isThoughtNode(node) || isInQuestionBlock(node)) return false;
            let cur = deepParent(node);
            while (cur) {
              if (set.has(cur)) return false;
              cur = deepParent(cur);
            }
            return true;
          });
        };

        const primary = filterTopLevel(
          queryAllDeep(
            'model-response, ucs-assistant-message, ucs-model-response, ucs-answer, ucs-generative-answer, ucs-summary, [data-message-author-role="assistant"], [data-message-author-role="model"], [data-test-id*="model-response" i], [data-testid*="model-response" i]'
          )
        );
        if (primary.length > 0) return primary;

        const secondary = filterTopLevel(
          queryAllDeep(
            'ucs-conversation-turn, model-turn, .model-response-text, message-content, [data-test-id*="assistant" i], [data-testid*="assistant" i], .assistant-message'
          )
        );
        if (secondary.length > 0) return secondary;

        return filterTopLevel(queryAllDeep('ucs-markdown, .markdown'));
      },
      // Last main-world answer fetched by refreshMainWorldAnswer(), or
      // null. Sync readers below prefer it when it holds a turn: its
      // text is the page's raw markdown (tool_call fences exact), even
      // while the animated DOM still shows a truncated answer.
      getMainWorldAnswer() {
        return freshEnterpriseMainCache();
      },
      async refreshMainWorldAnswer() {
        return requestEnterpriseMainAnswer();
      },
      // Enterprise policy refusal on the latest summary: main-world
      // skipped reasons / banned flag, and (DOM path too) a
      // ucs-banned-answer element inside the latest summary. The
      // caller gates this on the answer being NEW (pre-send snapshot),
      // so a refusal left over from an earlier turn never aborts a
      // later prompt.
      getBannedAnswer() {
        const main = freshEnterpriseMainCache();
        const reasons =
          main && Array.isArray(main.answerSkippedReasons)
            ? main.answerSkippedReasons.filter((v) => typeof v === 'string' && v)
            : [];
        let banned = Boolean(main && main.banned) || reasons.length > 0;
        let element = null;
        try {
          const responses = this.getResponseNodes();
          const last = responses.length ? responses[responses.length - 1] : null;
          if (last) {
            const scope = last.shadowRoot || last;
            const els = queryAllDeep('ucs-banned-answer', scope).filter((el) => !isInQuestionBlock(el));
            if (els.length) {
              banned = true;
              element = els[0];
            }
          }
        } catch {}
        if (!banned) return null;
        return { banned: true, reasons, element };
      },
      // Enterprise daily quota on the latest summary: the main-world
      // usageLimit payload, and (DOM path too) a ucs-usage-limit-card
      // inside the latest summary, outside any question block. Like
      // getBannedAnswer(), the caller gates this on the answer being
      // NEW, so a card left over from an earlier turn is ignored.
      getUsageLimit() {
        const main = freshEnterpriseMainCache();
        let usageLimit =
          main &&
          main.usageLimit &&
          typeof main.usageLimit === 'object' &&
          typeof main.usageLimit.title === 'string' &&
          typeof main.usageLimit.body === 'string'
            ? { title: main.usageLimit.title, body: main.usageLimit.body }
            : null;
        let element = null;
        try {
          const responses = this.getResponseNodes();
          const last = responses.length ? responses[responses.length - 1] : null;
          if (last) {
            const scope = last.shadowRoot || last;
            const cards = queryAllDeep('ucs-usage-limit-card', scope).filter((el) => !isInQuestionBlock(el));
            if (cards.length) {
              const card = cards[0];
              element = card;
              let title = '';
              let body = '';
              try {
                const root = card.shadowRoot;
                if (root && typeof root.querySelector === 'function') {
                  const titleEl = root.querySelector('.title');
                  const bodyEl = root.querySelector('.body');
                  title = titleEl ? String(titleEl.textContent || '').trim() : '';
                  body = bodyEl ? String(bodyEl.textContent || '').trim() : '';
                }
              } catch {}
              if (!title && !body) {
                try {
                  body = String(card.textContent || '').trim();
                } catch {}
              }
              usageLimit = { title, body };
            }
          }
        } catch {}
        if (!usageLimit) return null;
        return { title: usageLimit.title, body: usageLimit.body, element };
      },
      getLatestResponseText() {
        const main = freshEnterpriseMainCache();
        if (main && main.found && typeof main.text === 'string') return main.text;
        return this.getLatestResponseTextDom();
      },
      getLatestResponseTextDom() {
        const responses = this.getResponseNodes();
        if (responses.length === 0) return '';
        const last = responses[responses.length - 1];
        // Only the answer lives in ucs-response-markdown (fallback streamer,
        // then the rendered document). The same ucs-summary also carries
        // details.thinking-group, ucs-activity-timeline, .suggestions-wrapper,
        // ucs-answer-footer and ucs-summary-attachments, which are not the answer.
        const scope = last.shadowRoot || last;
        // One ucs-summary can hold several answer parts, each with its own
        // "Gemini replied" header and ucs-response-markdown (e.g. a text
        // preamble followed by a tool_call code block). Join them all, in
        // document order, rather than settling on the first part.
        const parts = queryAllDeep('ucs-response-markdown', scope).filter(
          (el) => !isExcludedAnswerPart(el, last)
        );
        const topLevelParts = parts.filter((el) => !parts.some((other) => other !== el && isDescendantOf(el, other)));
        if (topLevelParts.length > 0) {
          return topLevelParts
            .map((part) => cleanEnterpriseReplyText(readReply(part)))
            .filter(Boolean)
            .join('\n\n');
        }
        const body = queryDeep('ucs-text-streamer', scope) || queryDeep('.markdown-document', scope);
        if (!body || isExcludedAnswerPart(body, last) || isInQuestionBlock(body)) return '';
        return cleanEnterpriseReplyText(readReply(body));
      },
      getResponseCount() {
        const main = freshEnterpriseMainCache();
        if (main && main.found && typeof main.summaryCount === 'number') return main.summaryCount;
        return this.getResponseCountDom();
      },
      getResponseCountDom() {
        return this.getResponseNodes().length;
      },
      // With main-world data the answer itself says when it is done:
      // state SUCCEEDED and no longer partial. Error states are
      // terminal too - monitorResponse turns them into an error result
      // instead of a reply. Completion no longer depends on the
      // footer, the streamer animation, or the stop button. The
      // footer/stop-button check below is only the fallback for when
      // the main-world script does not answer.
      isResponseComplete() {
        const main = freshEnterpriseMainCache();
        if (main && main.found && main.hasAnswerData) {
          return main.state === 'SUCCEEDED' && !main.isPartial && !main.hasError;
        }
        return this.isResponseCompleteDom();
      },
      // Enterprise renders ucs-answer-footer (feedback buttons, "Download
      // chat as PDF", "Show diagnostic info") only once the whole answer,
      // all parts included, is finished. No footer + a real stop button
      // means generation is still in flight.
      isResponseCompleteDom() {
        if (this.findStopButton()) return false;
        const responses = this.getResponseNodes();
        if (responses.length === 0) return false;
        const last = responses[responses.length - 1];
        const scope = last.shadowRoot || last;
        return Boolean(queryDeep('ucs-answer-footer', scope));
      },
      findNewChatButton() {
        return firstVisibleDeep(
          [
            'side-nav-action-button[data-test-id="new-chat-button"] button',
            '[data-test-id="new-chat-button"] button',
            'button[data-test-id="new-chat-button"]',
            'button[data-testid="new-chat-button"]',
            'a[data-test-id="new-chat-button"]',
            'a[data-testid="new-chat-button"]',
            'ucs-new-chat-button button',
            'ucs-new-session-button button',
            'button[aria-label*="New chat" i]',
            'a[aria-label*="New chat" i]',
            'button[aria-label*="New conversation" i]',
            'button[aria-label*="New search" i]',
            'button[aria-label*="Start new" i]',
            'md-icon-button[aria-label*="New chat" i]',
            'md-filled-button[aria-label*="New chat" i]',
            'md-outlined-button[aria-label*="New chat" i]',
            'button[aria-label*="แชทใหม่" i]',
            'a[aria-label*="แชทใหม่" i]'
          ],
          document,
          (el) => isUsableControlButton(el)
        );
      },
      newChatUrl() {
        const homeCid = location.pathname.match(/^((?:\/u\/\d+)?(?:\/(?:global|us|eu))?\/home\/cid\/[^/]+)/);
        if (homeCid) return `${location.origin}${homeCid[1]}`;
        const account = (location.pathname.match(/^\/u\/\d+/) || [''])[0];
        return `${location.origin}${account || ''}/`;
      },
      isConversationPath(path) {
        if (/^(?:\/u\/\d+)?(?:\/(?:global|us|eu))?\/home\/cid\/[^/]+\/[^/]+/.test(path)) return true;
        return /^\/(?:c|chat|session|conversation|search)\/[\w-]+/.test(path);
      }
    },

    ChatGPT: {
      getModelName() {
        const modelBtn =
          document.querySelector('button[data-testid="model-switcher-dropdown-button"]') ||
          document.querySelector('button[aria-haspopup="menu"] span') ||
          document.querySelector('div[data-testid="model-switcher"]');
        if (modelBtn) {
          const text = (modelBtn.innerText || modelBtn.textContent || '').trim();
          if (text) return text.split('\n')[0].trim();
        }
        return 'ChatGPT';
      },
      findInputBox() {
        return (
          document.querySelector('#prompt-textarea') ||
          document.querySelector('textarea[data-id="root"]') ||
          document.querySelector('div#prompt-textarea[contenteditable="true"]') ||
          document.querySelector('textarea')
        );
      },
      findSendButton() {
        return (
          document.querySelector('button[data-testid="send-button"]') ||
          document.querySelector('button[data-testid="fruitjuice-send-button"]') ||
          document.querySelector('button[aria-label*="Send prompt"]') ||
          document.querySelector('button[aria-label*="Send"]')
        );
      },
      findStopButton() {
        return (
          document.querySelector('button[data-testid="stop-button"]') ||
          document.querySelector('button[aria-label*="Stop generating"]') ||
          document.querySelector('button[aria-label*="Stop"]')
        );
      },
      getResponseNodes() {
        const assistants = document.querySelectorAll('[data-message-author-role="assistant"]');
        return assistants.length > 0 ? assistants : document.querySelectorAll('.agent-turn');
      },
      getLatestResponseText() {
        const assistants = this.getResponseNodes();
        if (assistants.length > 0) {
          const last = assistants[assistants.length - 1];
          return readReply(last.querySelector('.markdown') || last);
        }
        return '';
      },
      getResponseCount() {
        return this.getResponseNodes().length;
      },
      findNewChatButton() {
        return firstVisible([
          'a[data-testid="create-new-chat-button"]',
          'button[data-testid="create-new-chat-button"]',
          'a[aria-label="New chat"]',
          'button[aria-label="New chat"]'
        ]);
      },
      newChatUrl() {
        return `${location.origin}/`;
      },
      isConversationPath(path) {
        return /\/c\/[\w-]+/.test(path);
      }
    },

    Claude: {
      getModelName() {
        const selector =
          document.querySelector('button[aria-haspopup="menu"] [data-testid*="model"]') ||
          document.querySelector('button[data-testid="model-selector-dropdown"]') ||
          document.querySelector('button[aria-haspopup="menu"]');
        if (selector) {
          const text = (selector.innerText || selector.textContent || '').trim();
          if (text && (text.includes('Claude') || text.includes('Sonnet') || text.includes('Opus') || text.includes('Haiku'))) {
            return text.split('\n')[0].trim();
          }
        }
        return 'Claude 3.7 Sonnet';
      },
      findInputBox() {
        return (
          document.querySelector('div[contenteditable="true"].ProseMirror') ||
          document.querySelector('fieldset div[contenteditable="true"]') ||
          document.querySelector('div[contenteditable="true"]')
        );
      },
      findSendButton() {
        return (
          document.querySelector('button[aria-label*="Send Message"]') ||
          document.querySelector('button[aria-label*="Send"]') ||
          document.querySelector('button[data-testid="send-button"]')
        );
      },
      findStopButton() {
        return (
          document.querySelector('button[aria-label*="Stop responding"]') ||
          document.querySelector('button[aria-label*="Stop Response"]') ||
          document.querySelector('button[aria-label*="Stop"]')
        );
      },
      getResponseNodes() {
        return document.querySelectorAll('.font-claude-message, .font-claude-response, [data-testid="chat-message-assistant"]');
      },
      getLatestResponseText() {
        const messages = this.getResponseNodes();
        if (messages.length > 0) return readReply(messages[messages.length - 1]);
        const prose = document.querySelectorAll('.prose');
        return prose.length > 0 ? readReply(prose[prose.length - 1]) : '';
      },
      getResponseCount() {
        return this.getResponseNodes().length;
      },
      findNewChatButton() {
        return firstVisible(['a[href="/new"]', 'button[aria-label="New chat"]', 'a[aria-label="New chat"]']);
      },
      newChatUrl() {
        return `${location.origin}/new`;
      },
      isConversationPath(path) {
        return /^\/chat\/[\w-]+/.test(path);
      }
    },

    'AI Pass': {
      getModelName() {
        const el = document.querySelector('button[data-testid="model-selector-trigger"]');
        if (el) {
          const text = (el.innerText || el.textContent || '').trim();
          const firstLine = text.split('\n').map((l) => l.trim()).filter(Boolean)[0];
          if (firstLine) return firstLine;
        }
        return 'AI Pass';
      },
      // Switches the tab to the requested AI Pass model before a prompt is
      // injected. No variant (plain aipass-web) is a no-op; an
      // already-selected model is a no-op; a missing selector/modal/card
      // fails the prompt (modal closed with Escape) — never a silent send
      // under a different model.
      async selectModel(desiredRaw) {
        const TITLES = {
          auto: 'Auto',
          'gemini-3.5-flash-lite': 'Gemini 3.5 Flash Lite',
          'gemini-3.8-flash': 'Gemini 3.8 Flash',
          'gemini-4-argon': 'Gemini 4 Argon',
          'deepseek-v4-flash': 'DeepSeek V4 Flash',
          'claude-opus-5.5': 'Claude Opus 5.5',
          'claude-sonnet-5.5': 'Claude Sonnet 5.5',
          'gpt-6-luna': 'GPT-6 Luna',
          'gpt-6.1-sol': 'GPT-6.1 Sol',
          'gpt-6-astra': 'GPT-6 Astra',
          'gpt-5.6-terra': 'GPT-5.6 Terra',
          'glm-5.3': 'GLM 5.3',
          'kimi-k2.7-code': 'Kimi K2.7 Code',
          'qwen-3.8': 'Qwen 3.8',
          'minimax-m2': 'MiniMax M2',
          'grok-4.7': 'Grok 4.7',
          'llama-4-scout': 'Llama 4 Scout',
          'llama-4-maverick': 'Llama 4 Maverick',
          'mistral-large-3': 'Mistral Large 3',
          'mistral-medium-3': 'Mistral Medium 3',
          'open-thai-2.0-legal': 'OpenThai 2.0 Legal',
          'openthai-2.0-legal': 'OpenThai 2.0 Legal',
          'pathumma-thaillm-8b': 'Pathumma ThaiLLM 8B',
          sonar: 'Sonar',
          'sonar-reasoning-pro': 'Sonar Reasoning Pro',
          'sonar-deep-research': 'Sonar Deep Research',
          'o3-deep-research': 'o3 Deep Research'
        };
        let rawValue = desiredRaw;
        if (rawValue && typeof rawValue === 'object') {
          rawValue = rawValue.variant || rawValue.id || rawValue.label || rawValue.name || rawValue.model || '';
        }
        const requestedDisplay = String(rawValue === null || rawValue === undefined ? '' : rawValue).trim();
        if (!requestedDisplay) return { changed: false, model: this.getModelName(), label: null };
        let tokenText = requestedDisplay;
        if (tokenText.includes('·')) tokenText = tokenText.split('·').pop().trim();
        let token = tokenText.toLowerCase().replace(/_/g, '-').replace(/\s+/g, '-');
        if (token === 'aipass' || token === 'ai-pass' || token === 'aipass-web' || token === 'ai-pass-web') {
          return { changed: false, model: this.getModelName(), label: null };
        }
        token = token.replace(/^(?:aipass|ai-pass)-+/, '').replace(/^-+|-+$/g, '');
        if (!token || token === 'web') return { changed: false, model: this.getModelName(), label: null };
        const targetTitle =
          TITLES[token] ||
          token
            .split('-')
            .map((part) => (part ? part.charAt(0).toUpperCase() + part.slice(1) : part))
            .join(' ');
        const normalizeForMatch = (s) =>
          String(s || '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, ' ')
            .trim()
            .replace(/\s+/g, ' ');
        if (normalizeForMatch(this.getModelName()) === normalizeForMatch(targetTitle)) {
          return { changed: false, model: this.getModelName(), label: targetTitle };
        }
        const cardTitle = (card) => {
          const text = (card.innerText || card.textContent || '').trim();
          return text.split('\n').map((l) => l.trim()).filter(Boolean)[0] || '';
        };
        const closeModalWithEscape = (modalEl) => {
          const targets = [document];
          if (modalEl) targets.push(modalEl);
          for (const t of targets) {
            try {
              t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            } catch {
              try {
                t.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true });
              } catch {}
            }
          }
        };
        const trigger = document.querySelector('button[data-testid="model-selector-trigger"]');
        if (!trigger) {
          throw new Error(
            `AI Pass model selector not found; cannot select requested model "${requestedDisplay}". Available models: (none found)`
          );
        }
        try {
          trigger.click();
        } catch {}
        let modal = null;
        for (let waited = 0; waited < 3000 && !modal; waited += 100) {
          modal = document.querySelector('[data-testid="model-selector-modal"]');
          if (!modal) await bridgeSleep(100);
        }
        let cards = [];
        for (let waited = 0; waited < 2000; waited += 100) {
          cards = modal ? Array.from(modal.querySelectorAll('[data-testid="model-card"]')) : [];
          if (!cards.length) cards = Array.from(document.querySelectorAll('[data-testid="model-card"]'));
          if (cards.length || !modal) break;
          await bridgeSleep(100);
        }
        const targetNorm = normalizeForMatch(targetTitle);
        let card = null;
        for (const c of cards) {
          if (normalizeForMatch(cardTitle(c)) === targetNorm) {
            card = c;
            break;
          }
        }
        if (!card) {
          for (const c of cards) {
            const text = c.innerText || c.textContent || '';
            if (normalizeForMatch(text).includes(targetNorm)) {
              card = c;
              break;
            }
          }
        }
        if (!card) {
          closeModalWithEscape(modal);
          const available = cards.map(cardTitle).filter(Boolean).join(', ') || '(none found)';
          throw new Error(
            `Unknown AI Pass model "${requestedDisplay}": no matching model in the model selector. Available models: ${available}`
          );
        }
        let clickTarget = card;
        try {
          for (const btn of card.querySelectorAll('button')) {
            const label = `${ariaLabelText(btn)} ${btn.innerText || btn.textContent || ''}`;
            if (/เลือก|ยืนยัน/.test(label)) {
              clickTarget = btn;
              break;
            }
          }
        } catch {}
        try {
          clickTarget.click();
        } catch {}
        await bridgeSleep(250);
        const model = this.getModelName();
        lastReportedModel = model;
        try {
          sendToServer({
            type: 'STATUS',
            platform,
            model,
            log: `model: ${model} (requested ${requestedDisplay})`
          });
        } catch {}
        return { changed: true, model, label: targetTitle };
      },
      findInputBox() {
        return (
          document.querySelector('textarea[placeholder="ถามได้เลย"]') ||
          document.querySelector('main textarea') ||
          document.querySelector('textarea')
        );
      },
      findSendButton() {
        return document.querySelector('button[data-testid="send-button"]');
      },
      findStopButton() {
        const byTestId = firstVisible(['button[data-testid="stop-button"]']);
        if (byTestId) return byTestId;
        for (const el of document.querySelectorAll('button')) {
          if (!isVisible(el)) continue;
          const label = `${ariaLabelText(el)} ${el.innerText || el.textContent || ''}`;
          if (/stop generating|หยุดสร้าง/i.test(label)) return el;
        }
        return null;
      },
      findAttachmentInput() {
        return document.querySelector('input[data-testid="file-input"]');
      },
      getResponseNodes() {
        return document.querySelectorAll('[data-role="assistant"]');
      },
      getLatestResponseText() {
        const nodes = this.getResponseNodes();
        if (!nodes || nodes.length === 0) return '';
        const last = nodes[nodes.length - 1];
        const text = readReply(last.querySelector('.markdown-content') || last);
        return text.replace(/^เลือกอัตโนมัติ:\s*[^\n]+\n+/, '');
      },
      getResponseCount() {
        return this.getResponseNodes().length;
      },
      findNewChatButton() {
        return firstVisible(['a[href="/chat"]', 'a[href="/chat/"]', 'button[aria-label="New chat"]', 'button[aria-label="แชทใหม่"]']);
      },
      newChatUrl() {
        return `${location.origin}/chat`;
      },
      isConversationPath(path) {
        return /^\/chat\/[\w-]+/.test(path);
      }
    }
  };

  const currentAdapter = Adapters[platform] || Adapters.Gemini;

  // 3. Floating Status Badge
  const badge = document.createElement('div');
  badge.id = 'gemini-agent-bridge-badge';
  badge.style.position = 'fixed';
  badge.style.bottom = '16px';
  badge.style.left = '16px';
  badge.style.zIndex = '999999';
  badge.style.display = 'flex';
  badge.style.alignItems = 'center';
  badge.style.gap = '8px';
  badge.style.padding = '8px 14px';
  badge.style.backgroundColor = '#0f172a';
  badge.style.color = '#f8fafc';
  badge.style.fontFamily = 'system-ui, -apple-system, sans-serif';
  badge.style.fontSize = '12px';
  badge.style.fontWeight = '600';
  badge.style.borderRadius = '9999px';
  badge.style.boxShadow = '0 4px 16px rgba(0, 0, 0, 0.35)';
  badge.style.border = '1px solid rgba(255, 255, 255, 0.15)';
  badge.style.userSelect = 'none';
  badge.style.cursor = 'grab';
  badge.style.transition = 'background-color 0.2s ease-in-out, box-shadow 0.2s ease-in-out';
  badge.title = 'Drag to move';

  const dot = document.createElement('span');
  dot.style.width = '8px';
  dot.style.height = '8px';
  dot.style.borderRadius = '50%';
  dot.style.backgroundColor = '#ef4444';
  dot.style.display = 'inline-block';

  const textLabel = document.createElement('span');
  textLabel.textContent = 'Agent Bridge: Disconnected';

  badge.appendChild(dot);
  badge.appendChild(textLabel);
  document.body.appendChild(badge);

  const BADGE_POS_KEY = 'gemini_agent_bridge_badge_pos';

  function clampBadgePosition(left, top) {
    const maxLeft = Math.max(0, window.innerWidth - badge.offsetWidth);
    const maxTop = Math.max(0, window.innerHeight - badge.offsetHeight);
    return {
      left: Math.min(Math.max(0, left), maxLeft),
      top: Math.min(Math.max(0, top), maxTop)
    };
  }

  function applyBadgePosition(left, top) {
    const clamped = clampBadgePosition(left, top);
    badge.style.left = `${clamped.left}px`;
    badge.style.top = `${clamped.top}px`;
    badge.style.bottom = 'auto';
    badge.style.right = 'auto';
    return clamped;
  }

  try {
    const savedPos = localStorage.getItem(BADGE_POS_KEY);
    if (savedPos) {
      const parsed = JSON.parse(savedPos);
      if (typeof parsed?.left === 'number' && typeof parsed?.top === 'number') {
        applyBadgePosition(parsed.left, parsed.top);
      }
    }
  } catch (e) {
    // Ignore invalid stored position
  }

  let isDragging = false;
  let dragOffsetX = 0;
  let dragOffsetY = 0;

  badge.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const rect = badge.getBoundingClientRect();
    applyBadgePosition(rect.left, rect.top);
    dragOffsetX = e.clientX - rect.left;
    dragOffsetY = e.clientY - rect.top;
    isDragging = true;
    badge.style.cursor = 'grabbing';
    badge.style.transition = 'none';
    e.preventDefault();
  });

  window.addEventListener('pointermove', (e) => {
    if (!isDragging) return;
    applyBadgePosition(e.clientX - dragOffsetX, e.clientY - dragOffsetY);
  });

  function stopDragging() {
    if (!isDragging) return;
    isDragging = false;
    badge.style.cursor = 'grab';
    badge.style.transition = 'background-color 0.2s ease-in-out, box-shadow 0.2s ease-in-out';
    try {
      const rect = badge.getBoundingClientRect();
      localStorage.setItem(BADGE_POS_KEY, JSON.stringify({ left: rect.left, top: rect.top }));
    } catch (e) {
      // Ignore storage errors
    }
  }

  window.addEventListener('pointerup', stopDragging);
  window.addEventListener('pointercancel', stopDragging);
  window.addEventListener('resize', () => {
    if (badge.style.top && badge.style.top !== 'auto') {
      const rect = badge.getBoundingClientRect();
      applyBadgePosition(rect.left, rect.top);
    }
  });

  function currentPageTitle() {
    try {
      return typeof document.title === 'string' ? document.title : document.title ? String(document.title) : '';
    } catch {
      return '';
    }
  }

  function currentPageUrl() {
    try {
      return window.location.href;
    } catch {
      try {
        return location.href;
      } catch {
        return '';
      }
    }
  }

  // Error / sign-in confirmation pages have no chat input: the tab title or
  // page text replaces the chat. The bare-root "404 Nothing here" fixture
  // (title empty, that exact body text) must NOT match, so only an explicit
  // "Error <code>" (or the phrases below) counts — never a bare "404".
  function matchErrorOrConfirmTitle(title) {
    const text = String(title || '');
    if (!text.trim()) return null;
    if (/Sign-in confirmation|Confirm sign-in|ยืนยันการลงชื่อเข้าใช้/i.test(text)) return 'sign_in_confirmation';
    if (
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
    ) {
      return 'http_error';
    }
    return null;
  }

  // Text including open shadow roots, which body.innerText leaves out: the
  // Enterprise permission error can sit inside a shadow root.
  function collectDeepPageText(limit) {
    let out = '';
    const walk = (node) => {
      if (!node || out.length >= limit) return;
      if (node.nodeType === 3) {
        out += String(node.nodeValue || node.textContent || '');
        return;
      }
      if (node.nodeType === 1) {
        const tag = String(node.tagName || '').toUpperCase();
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') return;
      }
      for (const child of node.childNodes || []) {
        walk(child);
        if (out.length >= limit) return;
      }
      if (node.shadowRoot) walk(node.shadowRoot);
    };
    walk(document.body || document.documentElement || document);
    return out.slice(0, limit);
  }

  function detectPageError() {
    try {
      if (!currentAdapter || currentAdapter.findInputBox()) return null;
    } catch {
      return null;
    }
    if (platform === 'Gemini Enterprise') {
      try {
        // The error takes the place of the whole app, so such a page holds
        // little else; a chat that quotes it while it loads holds more.
        const limit = 1500;
        const deepText = collectDeepPageText(limit);
        if (deepText.length < limit && /LookupWidgetConfig|The caller does not have permission/i.test(deepText)) {
          return 'no_access';
        }
      } catch {}
    }
    const title = currentPageTitle();
    const fromTitle = matchErrorOrConfirmTitle(title);
    if (fromTitle) return fromTitle;
    let bodyText = '';
    try {
      const bodyEl = document.body || document.documentElement;
      bodyText = String((bodyEl && (bodyEl.innerText || bodyEl.textContent)) || '').slice(0, 2000);
    } catch {}
    if (bodyText) {
      // Bare-root fixture stays unmatched when the title is empty.
      if (!title && /^\s*404 Nothing here\s*$/i.test(bodyText.slice(0, 2000))) return null;
      return matchErrorOrConfirmTitle(bodyText);
    }
    return null;
  }

  function checkAndReportPageError() {
    let pageError = null;
    try {
      pageError = detectPageError();
    } catch {
      return lastReportedPageError;
    }
    if (pageError) {
      if (pageError !== lastReportedPageError) {
        lastReportedPageError = pageError;
        try {
          sendRuntimeMessage({
            type: 'BRIDGE_PAGE_ERROR',
            platform,
            pageError,
            title: currentPageTitle(),
            url: currentPageUrl()
          }).catch(() => {});
        } catch {}
      }
    } else {
      lastReportedPageError = null;
    }
    return pageError;
  }

  function hasUnsentInputText() {
    try {
      const input = currentAdapter && currentAdapter.findInputBox();
      if (!input) return false;
      const parts = [input.value, input.textContent, input.innerText];
      return parts.some((part) => typeof part === 'string' && part.trim().length > 0);
    } catch {
      return false;
    }
  }

  function isTabBusy() {
    try {
      if (isGenerating || promptSignalActive || inFlightPromptId) return true;
      return Boolean(currentAdapter && typeof currentAdapter.findStopButton === 'function' && currentAdapter.findStopButton());
    } catch {
      return Boolean(isGenerating || promptSignalActive || inFlightPromptId);
    }
  }

  try {
    if (document && typeof document.addEventListener === 'function') {
      for (const type of ['keydown', 'mousedown', 'input', 'paste']) {
        try {
          document.addEventListener(type, noteActivity, { passive: true });
        } catch {
          document.addEventListener(type, noteActivity);
        }
      }
    }
  } catch {}

  // On Gemini Enterprise a page without the chat input (e.g. the Google 404
  // page at the bare root) is not a chat page, however well the socket is doing.
  // Any detected error/confirmation page is likewise never ready.
  function enterpriseChatReady() {
    try {
      if (detectPageError()) return false;
    } catch {}
    if (platform !== 'Gemini Enterprise') return true;
    try {
      return Boolean(currentAdapter.findInputBox());
    } catch {
      return false;
    }
  }

  function setStatus(status) {
    const activeModel = currentAdapter.getModelName();
    const modeLabel = safeModeActive ? 'Safe Mode' : 'Fast Mode';
    if ((status === 'connected' || status === 'ready') && !enterpriseChatReady()) {
      dot.style.backgroundColor = '#f59e0b';
      textLabel.textContent = 'Agent Bridge: Not ready — not a chat page. Open the /home/cid/... URL';
    } else if (status === 'connected' || status === 'ready') {
      dot.style.backgroundColor = '#10b981';
      textLabel.textContent = `Agent Bridge: Ready [${platform}: ${activeModel} | ${modeLabel}]`;
    } else if (status === 'busy') {
      dot.style.backgroundColor = '#f59e0b';
      textLabel.textContent = `Agent Bridge: Busy [${platform}: ${activeModel} | ${modeLabel}]`;
    } else {
      dot.style.backgroundColor = '#ef4444';
      textLabel.textContent = 'Agent Bridge: Disconnected';
    }
  }

  // 4. Human-like Simulated Pointer Events
  function simulateHumanClick(element) {
    if (!element) return false;

    const rect = element.getBoundingClientRect();
    const offsetX = rect.width * (0.35 + Math.random() * 0.3);
    const offsetY = rect.height * (0.35 + Math.random() * 0.3);
    const clientX = Math.round(rect.left + offsetX);
    const clientY = Math.round(rect.top + offsetY);
    const screenX = Math.round(window.screenX + clientX);
    const screenY = Math.round(window.screenY + clientY);

    const baseEventInit = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      detail: 1,
      clientX,
      clientY,
      screenX,
      screenY,
      button: 0
    };

    const downInit = {
      ...baseEventInit,
      buttons: 1
    };

    const upInit = {
      ...baseEventInit,
      buttons: 0
    };

    const pointerDownInit = {
      ...downInit,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
      width: 1,
      height: 1,
      pressure: 0.5
    };

    const pointerUpInit = {
      ...upInit,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
      width: 1,
      height: 1,
      pressure: 0
    };

    if (typeof PointerEvent === 'function') {
      element.dispatchEvent(new PointerEvent('pointerdown', pointerDownInit));
    }
    element.dispatchEvent(new MouseEvent('mousedown', downInit));

    if (typeof PointerEvent === 'function') {
      element.dispatchEvent(new PointerEvent('pointerup', pointerUpInit));
    }
    element.dispatchEvent(new MouseEvent('mouseup', upInit));
    element.dispatchEvent(new MouseEvent('click', upInit));

    return true;
  }

  // 5. Universal Binary & Media File Attachment Engine
  function parseIncomingFile(item, index) {
    let name = `upload_${Date.now()}_${index}`;
    let type = 'application/octet-stream';
    let base64 = '';

    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed.startsWith('data:')) {
        const match = trimmed.match(/^data:([^;]+);base64,(.*)$/s);
        if (match) {
          type = match[1];
          base64 = match[2];
        } else {
          const comma = trimmed.indexOf(',');
          if (comma !== -1) {
            const m = trimmed.slice(0, comma).match(/:(.*?);/);
            if (m) type = m[1];
            base64 = trimmed.slice(comma + 1);
          }
        }
      } else {
        base64 = trimmed;
      }
    } else if (item && typeof item === 'object') {
      name = item.name || item.filename || name;
      type = item.type || item.mime || item.mimeType || type;
      base64 = item.data || item.base64 || item.content || '';
      if (typeof base64 === 'string' && base64.startsWith('data:')) {
        const m = base64.match(/^data:([^;]+);base64,(.*)$/s);
        if (m) {
          if (!item.type && !item.mime) type = m[1];
          base64 = m[2];
        }
      }
    }

    if (!base64 || typeof base64 !== 'string') return null;

    if (!name.includes('.')) {
      const extMap = {
        'image/jpeg': 'jpg',
        'image/png': 'png',
        'image/webp': 'webp',
        'image/gif': 'gif',
        'image/svg+xml': 'svg',
        'application/pdf': 'pdf',
        'text/plain': 'txt',
        'text/markdown': 'md',
        'text/csv': 'csv',
        'application/json': 'json',
        'application/zip': 'zip',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
        'audio/mpeg': 'mp3',
        'audio/wav': 'wav',
        'video/mp4': 'mp4'
      };
      const ext = extMap[type] || 'bin';
      name = `${name}.${ext}`;
    }

    try {
      const cleanBase64 = base64.replace(/[\r\n\s]/g, '');
      const binaryStr = atob(cleanBase64);
      const len = binaryStr.length;
      const u8arr = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        u8arr[i] = binaryStr.charCodeAt(i);
      }
      return new File([u8arr], name, { type, lastModified: Date.now() });
    } catch (e) {
      console.error('[Agent Bridge] Failed to decode base64 file:', e);
      return null;
    }
  }

  function countAttachmentsInDOM() {
    const selectors = [
      'uploader-file-preview',
      'gem-attachment',
      'gem-media-attachment',
      '.attachment-preview-wrapper',
      '.file-preview-chip',
      'bard-attachment-card',
      '[data-test-id*="attachment"]',
      '[data-testid*="attachment"]',
      '.attachment-card',
      '.file-preview',
      '[data-test-id*="file"]',
      'ucs-attachment',
      'ucs-file-preview',
      'mat-chip',
      'md-input-chip',
      'button[aria-label*="Remove" i]',
      'button[aria-label*="ลบ" i]',
      'img[src*="blob:"]'
    ];
    const scope =
      domQuery('input-container') ||
      domQuery('.input-area-container') ||
      domQuery('ucs-search-bar') ||
      domQuery('ucs-chat-input') ||
      domQuery('form') ||
      document;
    const scopeRoot = scope.shadowRoot || scope;
    const found = new Set();
    for (const sel of selectors) {
      for (const el of domQueryAll(sel, scopeRoot)) found.add(el);
    }
    return found.size;
  }

  function hasAttachmentInDOM() {
    return countAttachmentsInDOM() > 0;
  }

  function isUploadInProgress() {
    const scope =
      domQuery('input-container') ||
      domQuery('.input-area-container') ||
      domQuery('ucs-search-bar') ||
      domQuery('ucs-chat-input') ||
      domQuery('main') ||
      document;
    const scopeRoot = scope.shadowRoot || scope;
    const selectors = [
      '.gem-attachment-loading-container',
      '.gem-attachment-content.loading',
      'uploader-file-preview mat-progress-bar',
      'uploader-file-preview [role="progressbar"]',
      '.attachment-preview-wrapper mat-progress-bar',
      '.attachment-preview-wrapper [role="progressbar"]',
      '.upload-progress',
      '[data-testid*="uploading"]',
      'md-linear-progress',
      'md-circular-progress'
    ];
    return selectors.some((sel) => Boolean(domQuery(sel, scopeRoot)));
  }

  function findAttachButton() {
    const selectors = [
      'button:has(mat-icon[fonticon="plus"])',
      'button:has(mat-icon[data-mat-icon-name="plus"])',
      'gem-icon-button.gem-menu-button button',
      'gem-icon-button.menu-button button',
      'button[aria-label*="เครื่องมือ" i]',
      'button[aria-label*="Upload" i]',
      'button[aria-label*="tools" i]',
      'button[aria-label*="Attach" i]',
      'button[aria-label*="Add" i]',
      'button[aria-label*="แนบ" i]',
      'button[aria-label*="อัปโหลด" i]',
      'button[aria-label*="เพิ่ม" i]',
      'button[data-testid*="attach"]',
      'button[data-test-id*="uploader"]',
      'md-icon-button[aria-label*="Attach" i]',
      'md-icon-button[aria-label*="Upload" i]',
      'md-icon-button[aria-label*="Add" i]',
      'button:has(mat-icon[fonticon="add"])',
      'button:has(mat-icon[fonticon="attach_file"])',
      'button:has(mat-icon[fonticon="upload"])',
      'button.file-uploader',
      'bard-file-uploader button'
    ];
    for (const sel of selectors) {
      const el = domQuery(sel);
      if (el) return el;
    }
    return useDeepDom ? findVisibleButtonByIconText(['attach_file', 'add', 'plus', 'upload', 'upload_file']) : null;
  }

  function pickBestFileInput(fileInputs, file) {
    if (!fileInputs || fileInputs.length === 0) return null;
    const isMedia = file.type.startsWith('image/') || file.type.startsWith('video/') || file.type.startsWith('audio/');
    const ext = '.' + file.name.split('.').pop().toLowerCase();

    if (isMedia) {
      const mediaInput = fileInputs.find((i) => i.accept && (i.accept.includes('image') || i.accept.includes('video') || i.accept.includes('audio')));
      if (mediaInput) return mediaInput;
    } else {
      const extInput = fileInputs.find((i) => i.accept && i.accept.toLowerCase().includes(ext));
      if (extInput) return extInput;

      const docInput = fileInputs.find(
        (i) => i.accept && !i.accept.startsWith('image/') && (i.accept.includes('.pdf') || i.accept.includes('.txt') || i.accept.includes('*/*') || i.accept.includes('.doc') || i.accept.includes('.zip'))
      );
      if (docInput) return docInput;
    }

    const genericInput = fileInputs.find((i) => !i.accept || i.accept === '*' || i.accept === '*/*');
    if (genericInput) return genericInput;

    return fileInputs[0];
  }

  function dispatchFileInput(inputElement, file) {
    const dt = new DataTransfer();
    dt.items.add(file);

    if (inputElement._valueTracker) {
      try {
        inputElement._valueTracker.setValue('');
      } catch {}
    }

    const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'files');
    if (desc && desc.set) {
      try {
        desc.set.call(inputElement, dt.files);
      } catch {}
    }
    try {
      inputElement.files = dt.files;
    } catch {}

    inputElement.dispatchEvent(new Event('input', { bubbles: true, cancelable: true, composed: true }));
    inputElement.dispatchEvent(new Event('change', { bubbles: true, cancelable: true, composed: true }));
  }

  function dispatchDragAndDrop(file, countBefore = 0) {
    const targets = [
      currentAdapter.findInputBox(),
      domQuery('rich-textarea'),
      domQuery('ucs-search-bar'),
      domQuery('ucs-chat-input'),
      domQuery('bard-file-drop-target'),
      domQuery('#prompt-textarea'),
      domQuery('div[contenteditable="true"].ProseMirror'),
      domQuery('form'),
      domQuery('main'),
      document.body
    ].filter(Boolean);

    const dt = new DataTransfer();
    dt.items.add(file);

    for (const target of targets) {
      try {
        target.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, composed: true, dataTransfer: dt }));
        target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, composed: true, dataTransfer: dt }));
        target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, composed: true, dataTransfer: dt }));
        if (countAttachmentsInDOM() > countBefore) break;
      } catch {}
    }
  }

  function dispatchClipboardPaste(file) {
    const input = currentAdapter.findInputBox();
    if (!input) return;
    try {
      input.focus();
      const dt = new DataTransfer();
      dt.items.add(file);
      const pasteEvent = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        composed: true,
        clipboardData: dt
      });
      input.dispatchEvent(pasteEvent);
    } catch {}
  }

  async function closeUploadMenuIfOpen() {
    const menu = domQuery('.mat-mdc-menu-panel, [role="menu"], .cdk-overlay-pane, md-menu[open]');
    if (menu) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, composed: true }));
      const backdrop = domQuery('.cdk-overlay-backdrop');
      if (backdrop) {
        try { backdrop.click(); } catch {}
      }
      await bridgeSleep(200);
    }
  }

  // A file has this long to show up on the page, and this long to upload.
  const ATTACH_SHOWN_MS = 25000;
  const ATTACH_UPLOAD_MS = 120000;

  /** Attaches every file, or throws: an answer about a file the webchat never got is worse than an error. */
  async function attachFiles(filesList) {
    const logStatus = (log) => {
      if (socket && socket.readyState === 1) socket.send(JSON.stringify({ type: 'STATUS', log, ...visibilityFields() }));
    };

    for (let i = 0; i < filesList.length; i++) {
      const file = parseIncomingFile(filesList[i], i + 1);
      if (!file) throw new Error(`Attachment ${i + 1} has no readable content.`);
      const countBefore = countAttachmentsInDOM();
      logStatus(`Attaching file ${i + 1}/${filesList.length}: ${file.name} (${file.type}, ${file.size} bytes)...`);

      // Method 1: Find or open native File Input
      const preferredFileInput =
        typeof currentAdapter.findAttachmentInput === 'function' ? currentAdapter.findAttachmentInput() : null;
      let fileInputs = preferredFileInput ? [preferredFileInput] : domQueryAll('input[type="file"]');

      if (fileInputs.length === 0) {
        const menuOpen = domQuery('.mat-mdc-menu-panel, [role="menu"], md-menu[open]');
        if (!menuOpen) {
          const attachBtn = findAttachButton();
          if (attachBtn) {
            attachBtn.click();
            await bridgeSleep(500);
            fileInputs = domQueryAll('input[type="file"]');
          }
        } else {
          fileInputs = domQueryAll('input[type="file"]');
        }
      }

      const targetInput = fileInputs.length > 0 ? pickBestFileInput(fileInputs, file) : null;
      if (targetInput) dispatchFileInput(targetInput, file);

      // Close menu if opened so input and buttons remain accessible
      await closeUploadMenuIfOpen();

      // Verification pause
      await bridgeSleep(800);

      // Method 2: Drag & drop fallback if not visible in DOM
      if (countAttachmentsInDOM() <= countBefore) {
        dispatchDragAndDrop(file, countBefore);
        await bridgeSleep(600);
      }

      // Method 3: Clipboard paste fallback for images
      if (countAttachmentsInDOM() <= countBefore && file.type.startsWith('image/')) {
        dispatchClipboardPaste(file);
        await bridgeSleep(600);
      }

      // Method 4: Wait for upload progress to settle
      const uploadStart = Date.now();
      for (;;) {
        const shown = countAttachmentsInDOM() > countBefore;
        if (shown && !isUploadInProgress()) break;
        if (Date.now() - uploadStart > (shown ? ATTACH_UPLOAD_MS : ATTACH_SHOWN_MS)) {
          const what = shown ? 'is still uploading' : 'does not show up on the page';
          logStatus(`Failed to attach ${file.name}: it ${what}`);
          throw new Error(`Could not attach ${file.name} to ${platform}: it ${what}.`);
        }
        await bridgeSleep(300);
      }
      await bridgeSleep(500);
      logStatus(`File ready: ${file.name} (${file.type}, ${file.size} bytes)`);
    }

    // Safety settle delay for input box
    await bridgeSleep(800);
  }

  const FAST_INJECT_LINES = 40;
  const FAST_INJECT_CHARS = 4000;

  function countLines(text) {
    let n = 1;
    for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) n++;
    return n;
  }

  /** Replaces the editor content with one <p> per line and puts the caret at the end. */
  function fillParagraphs(input, text) {
    const frag = document.createDocumentFragment();
    for (const line of text.split('\n')) {
      const p = document.createElement('p');
      if (line) p.textContent = line;
      else p.appendChild(document.createElement('br'));
      frag.appendChild(p);
    }
    input.replaceChildren(frag);
    try {
      const range = document.createRange();
      range.selectNodeContents(input);
      range.collapse(false);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    } catch {}
  }

  function injectPrompt(text) {
    const input = currentAdapter.findInputBox();
    if (!input) {
      console.error(`[Agent Bridge] Input element not found on ${platform}`);
      return false;
    }

    input.focus();
    input.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    input.dispatchEvent(new FocusEvent('focus', { bubbles: true }));

    const tagName = input.tagName.toLowerCase();
    if (tagName === 'textarea' || tagName === 'input') {
      const proto = tagName === 'input' ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && desc.set) {
        try {
          desc.set.call(input, text);
        } catch {
          input.value = text;
        }
      } else {
        input.value = text;
      }
      input.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data: text, bubbles: true, cancelable: true, composed: true }));
      input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      return true;
    }

    // Long prompts (agent harnesses send whole tool catalogues) are built in one
    // DOM update. execCommand('insertText') slows down roughly quadratically with
    // the line count and blocks the page while it runs: 2,000 lines took ~13 s in
    // a bare contenteditable, and far longer in the webchat editors.
    const lineCount = countLines(text);
    if (lineCount > FAST_INJECT_LINES || text.length > FAST_INJECT_CHARS) {
      const t0 = Date.now();
      fillParagraphs(input, text);
      input.dispatchEvent(new InputEvent('input', { inputType: 'insertFromPaste', bubbles: true, composed: true }));
      input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      sendToServer({
        type: 'STATUS',
        log: `injectPrompt: ${text.length} chars / ${lineCount} lines as paragraphs in ${Date.now() - t0}ms`
      });
      return true;
    }

    // Rich contenteditable / ProseMirror elements (Gemini / Claude / ChatGPT)
    let p = input.querySelector('p');
    if (!p) {
      p = document.createElement('p');
      input.appendChild(p);
    }
    p.textContent = text;

    // Trigger Angular / Quill input listeners
    input.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data: text, bubbles: true, cancelable: true, composed: true }));
    input.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: text, bubbles: true, composed: true }));
    input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));

    try {
      const range = document.createRange();
      range.selectNodeContents(p);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('insertText', false, text);
    } catch {}

    input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    return true;
  }

  function sendRuntimeMessage(payload) {
    return new Promise((resolve) => {
      try {
        if (!chrome || !chrome.runtime || !chrome.runtime.sendMessage) {
          resolve({ ok: false, error: 'runtime unavailable' });
          return;
        }
        chrome.runtime.sendMessage(payload, (res) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
          } else {
            resolve(res || { ok: false, error: 'empty response' });
          }
        });
      } catch (err) {
        resolve({ ok: false, error: String(err && err.message ? err.message : err) });
      }
    });
  }

  // Tell the background worker a prompt is in flight so it relays BRIDGE_TICK
  // messages (not throttled) to this possibly-hidden tab until we finish.
  function signalPromptStart(id) {
    promptSignalActive = true;
    inFlightPromptId = id || null;
    sendRuntimeMessage({ type: 'BRIDGE_PROMPT_START', id: inFlightPromptId }).catch(() => {});
    // Tells the bridge this socket owns the prompt (also after a
    // navigation resumed it on a fresh page).
    if (inFlightPromptId) sendToServer({ type: 'STATUS', activePromptId: inFlightPromptId });
  }

  function signalPromptFinish() {
    if (!promptSignalActive) return;
    promptSignalActive = false;
    const id = inFlightPromptId;
    inFlightPromptId = null;
    sendRuntimeMessage({ type: 'BRIDGE_PROMPT_FINISH', id }).catch(() => {});
  }

  function collectDiagnostics() {
    const input = currentAdapter.findInputBox();
    const sendBtn = currentAdapter.findSendButton();
    const stopBtn = currentAdapter.findStopButton();
    const allSendMatches = domQueryAll(
      '.send-button-container button, button.send-button, button[data-test-id*="send"], button[data-testid*="send"], md-icon-button[aria-label*="Send" i], md-filled-icon-button[aria-label*="Send" i], button:has(mat-icon[fonticon="send"]), button:has(mat-icon[data-mat-icon-name="send"]), button[aria-label*="Send" i], button[aria-label*="Submit" i], button[aria-label*="ส่ง" i]'
    ).map((b) => {
      const r = b.getBoundingClientRect();
      const cx = Math.round(r.left + r.width / 2);
      const cy = Math.round(r.top + r.height / 2);
      const rootNode = typeof b.getRootNode === 'function' ? b.getRootNode() : document;
      const topEl =
        r.width > 0 && r.height > 0 && typeof rootNode.elementFromPoint === 'function'
          ? rootNode.elementFromPoint(cx, cy)
          : r.width > 0 && r.height > 0
            ? document.elementFromPoint(cx, cy)
            : null;
      return {
        tag: b.tagName,
        ariaLabel: b.getAttribute('aria-label'),
        disabled: b.disabled,
        ariaDisabled: b.getAttribute('aria-disabled'),
        type: b.type,
        hasForm: !!b.form,
        rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
        elementAtCenter: topEl ? `${topEl.tagName}.${String(topEl.className || '').slice(0, 60)}` : null,
        centerInsideBtn: topEl ? b.contains(topEl) : false,
        outerHTML: b.outerHTML.slice(0, 350)
      };
    });
    const fileInputs = domQueryAll('input[type="file"]').map((i) => ({
      accept: i.accept,
      multiple: i.multiple,
      id: i.id,
      className: i.className
    }));
    const attachBtn = findAttachButton();
    const overlays = domQueryAll('.cdk-overlay-pane, .cdk-overlay-backdrop, [role="menu"], .mat-mdc-menu-panel, md-menu[open]').map((o) => ({
      tag: o.tagName,
      className: o.className,
      visible: o.offsetParent !== null
    }));
    return {
      platform,
      url: location.href,
      visibilityState: document.visibilityState,
      hasFocus: document.hasFocus(),
      input: input
        ? {
            tag: input.tagName,
            className: input.className,
            contentEditable: input.isContentEditable,
            html: input.innerHTML.slice(0, 200)
          }
        : null,
      selectedSendBtn: sendBtn
        ? {
            ariaLabel: sendBtn.getAttribute('aria-label'),
            disabled: sendBtn.disabled,
            ariaDisabled: sendBtn.getAttribute('aria-disabled'),
            outerHTML: sendBtn.outerHTML.slice(0, 350)
          }
        : null,
      allSendMatches,
      stopBtn: stopBtn ? stopBtn.outerHTML.slice(0, 200) : null,
      attachBtn: attachBtn ? { ariaLabel: attachBtn.getAttribute('aria-label'), outerHTML: attachBtn.outerHTML.slice(0, 250) } : null,
      fileInputs,
      overlays,
      hasAttachmentInDOM: hasAttachmentInDOM(),
      isUploadInProgress: isUploadInProgress()
    };
  }

  // Snapshot of every answer that exists right now, taken immediately
  // before send is clicked. monitorResponse only accepts a reply whose
  // identity (Enterprise turnId/requestId or per-element stamp, or - on
  // the DOM path - the response element itself) is absent from this
  // snapshot, so an answer already on the page at submit time (the
  // previous turn, or a lingering summary from the previous chat during
  // an SPA new-chat switch) can never be returned as the new reply.
  // The pre-inject baseline in handlePrompt is NOT enough for this: it is
  // taken seconds earlier, and a thread=new switch may still be replacing
  // the old DOM around it (blank at baseline, old summary back by the
  // time the monitor runs).
  async function captureAnswerSnapshot() {
    let main = null;
    if (typeof currentAdapter.refreshMainWorldAnswer === 'function') {
      try {
        main = await currentAdapter.refreshMainWorldAnswer();
      } catch {
        main = null;
      }
    }
    let elements = [];
    try {
      elements = Array.from(currentAdapter.getResponseNodes() || []);
    } catch {
      elements = [];
    }
    const turnIds = new Set();
    const summaryIds = new Set();
    if (main) {
      for (const id of main.turnIds || []) if (id) turnIds.add(String(id));
      for (const id of main.summaryIds || []) if (id) summaryIds.add(String(id));
      if (main.turnId) turnIds.add(String(main.turnId));
      if (main.summaryId) summaryIds.add(String(main.summaryId));
    }
    return { main, turnIds, summaryIds, elements: new Set(elements) };
  }

  async function submitPrompt(baselineText) {
    const logStatus = (msg) => {
      if (socket && socket.readyState === 1) {
        socket.send(JSON.stringify({ type: 'STATUS', log: msg, ...visibilityFields() }));
      }
    };

    // Identity snapshot of every answer on the page, captured right
    // before the first send attempt (and returned to the caller for
    // monitorResponse). Capturing here - after the new chat is ready,
    // the prompt injected and the send button enabled - is what makes
    // it authoritative: anything present at this moment is a previous
    // reply, however the pre-inject baseline may have raced the SPA.
    let submitSnapshot = null;
    const takeSnapshot = async () => {
      if (submitSnapshot) return submitSnapshot;
      try {
        submitSnapshot = await captureAnswerSnapshot();
      } catch {
        submitSnapshot = { main: null, turnIds: new Set(), summaryIds: new Set(), elements: new Set() };
      }
      logStatus(
        `submitPrompt: answer snapshot turnIds=${submitSnapshot.turnIds.size} summaryIds=${submitSnapshot.summaryIds.size} elements=${submitSnapshot.elements.size}`
      );
      return submitSnapshot;
    };

    const didSubmissionStart = () => {
      if (currentAdapter.findStopButton()) return true;
      const curInput = currentAdapter.findInputBox();
      const curTag = curInput ? curInput.tagName.toLowerCase() : '';
      const curText = curInput
        ? (curTag === 'textarea' || curTag === 'input' ? curInput.value : curInput.innerText || curInput.textContent || '').trim()
        : '';
      if (curText === '') return true;
      if (typeof baselineText === 'string') {
        const latest = currentAdapter.getLatestResponseText();
        if (latest !== baselineText && latest.length > 0) return true;
      }
      return false;
    };

    // Poll instead of sleeping the full window: return as soon as the page
    // shows the turn started, keep the same upper bound before the next
    // fallback so a slow page is never sent the prompt twice.
    const waitSubmissionStarted = async (maxWaitMs, pollMs = 50) => {
      const deadline = Date.now() + maxWaitMs;
      while (Date.now() < deadline) {
        if (didSubmissionStart()) return true;
        await bridgeSleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
      }
      return didSubmissionStart();
    };

    logStatus('submitPrompt: waiting for send button...');
    const waitForSendButton = async (timeoutMs) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const btn = currentAdapter.findSendButton();
        if (btn) {
          logStatus(`submitPrompt: sendBtn found (${btn.getAttribute('aria-label') || btn.className}), disabled=${btn.disabled}, aria-disabled=${btn.getAttribute('aria-disabled')}`);
          if (!isElementDisabled(btn)) {
            return btn;
          }
        }
        await bridgeSleep(300);
      }
      const btn = currentAdapter.findSendButton();
      logStatus(`submitPrompt: timeout. sendBtn=${!!btn}, disabled=${btn && btn.disabled}, aria=${btn && btn.getAttribute('aria-disabled')}`);
      return btn;
    };

    const sendBtn = await waitForSendButton(12000);
    if (sendBtn && looksLikeStopControl(sendBtn)) {
      throw busyError(`${platform} is still answering another turn; not clicking its Stop button.`);
    }
    if (sendBtn) {
      await takeSnapshot();
      if (sendBtn.getAttribute('aria-disabled') === 'true') {
        sendBtn.setAttribute('aria-disabled', 'false');
      }
      sendBtn.disabled = false;
      const rootNode = typeof sendBtn.getRootNode === 'function' ? sendBtn.getRootNode() : null;
      const hostBtn = rootNode && rootNode.host ? rootNode.host : null;
      if (hostBtn) {
        if (hostBtn.getAttribute('aria-disabled') === 'true') hostBtn.setAttribute('aria-disabled', 'false');
        hostBtn.disabled = false;
      }
      logStatus(`submitPrompt: sendBtn type=${sendBtn.type} form=${!!sendBtn.form} tag=${sendBtn.tagName}`);
      const input = currentAdapter.findInputBox();
      if (input) input.focus();

      // 1. Simulated human pointer click
      logStatus('submitPrompt: clicking send button');
      simulateHumanClick(sendBtn);
      if (await waitSubmissionStarted(1200)) {
        logStatus('submitPrompt: started after simulateHumanClick');
        return submitSnapshot;
      }

      // 2. Native .click() / form.requestSubmit
      try {
        sendBtn.click();
      } catch (e) {
        logStatus('submitPrompt: click threw ' + (e && e.message));
      }
      if (await waitSubmissionStarted(1000)) {
        logStatus('submitPrompt: started after sendBtn.click()');
        return submitSnapshot;
      }

      if (sendBtn.form && typeof sendBtn.form.requestSubmit === 'function') {
        try {
          sendBtn.form.requestSubmit(sendBtn);
          if (await waitSubmissionStarted(1000)) {
            logStatus('submitPrompt: started after form.requestSubmit');
            return submitSnapshot;
          }
        } catch {}
      }

      // 3. Trusted debugger click (real Blink Input.dispatchMouseEvent)
      try {
        sendBtn.scrollIntoView({ block: 'center', inline: 'center' });
        await bridgeSleep(80);
        const rect = sendBtn.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          const x = Math.round(rect.left + rect.width / 2);
          const y = Math.round(rect.top + rect.height / 2);
          logStatus(`submitPrompt: trying trusted click at (${x}, ${y})`);
          const clickRes = await sendRuntimeMessage({ type: 'TRUSTED_CLICK', x, y });
          logStatus(`submitPrompt: trusted click result=${JSON.stringify(clickRes)}`);
          if (await waitSubmissionStarted(1200)) {
            logStatus('submitPrompt: started after trusted click');
            return submitSnapshot;
          }
        }
      } catch (e) {
        logStatus('submitPrompt: trusted click error ' + (e && e.message));
      }
    }

    // 4. Trusted Enter key via debugger, then synthetic Enter fallback
    await takeSnapshot();
    const input = currentAdapter.findInputBox();
    if (input) {
      input.focus();
      logStatus('submitPrompt: trying trusted Enter key');
      const keyRes = await sendRuntimeMessage({ type: 'TRUSTED_KEY' });
      logStatus(`submitPrompt: trusted Enter result=${JSON.stringify(keyRes)}`);
      if (await waitSubmissionStarted(1200)) {
        logStatus('submitPrompt: started after trusted Enter');
        return submitSnapshot;
      }

      logStatus('submitPrompt: trying synthetic Enter');
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true })
      );
      input.dispatchEvent(
        new KeyboardEvent('keypress', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true })
      );
      input.dispatchEvent(
        new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true })
      );
      return submitSnapshot;
    }

    logStatus('submitPrompt: no input found, giving up');
    return false;
  }

  // Gemini Enterprise follow-up chips after an answer: real DOM inside the
  // latest ucs-summary shadow root. The chip text is the button's own text
  // nodes; element children such as md-icon ("prompt_suggestion") are skipped.
  function latestSuggestionsWrapper() {
    try {
      const summaries = queryAllDeep('ucs-summary').filter((el) => !isInQuestionBlock(el));
      if (!summaries.length) return null;
      const el = summaries[summaries.length - 1];
      const root = el.shadowRoot || el;
      if (!root || typeof root.querySelector !== 'function') return null;
      return root.querySelector('.suggestions-wrapper');
    } catch {
      return null;
    }
  }

  function directTextOf(el) {
    let text = '';
    try {
      const nodes = el && el.childNodes ? Array.from(el.childNodes) : [];
      for (const node of nodes) {
        if (node && node.nodeType === 3) text += node.nodeValue || node.textContent || '';
      }
    } catch {}
    return text.replace(/\s+/g, ' ').trim();
  }

  function extractSuggestions() {
    try {
      const summaries = queryAllDeep('ucs-summary').filter((el) => !isInQuestionBlock(el));
      if (!summaries.length) return [];
      const el = summaries[summaries.length - 1];
      const root = el.shadowRoot || el;
      if (!root || typeof root.querySelectorAll !== 'function') return [];
      let buttons = Array.from(root.querySelectorAll('.suggestions-wrapper .suggestion-button'));
      const fromItems = !buttons.length;
      if (fromItems) buttons = Array.from(root.querySelectorAll('.suggestion-item'));
      const out = [];
      const seen = new Set();
      for (const btn of buttons) {
        if (!btn) continue;
        let text = directTextOf(btn);
        if (!text && fromItems && typeof btn.querySelector === 'function') {
          try {
            const nested = btn.querySelector('.suggestion-button');
            if (nested) text = directTextOf(nested);
          } catch {}
        }
        text = text.slice(0, 300).trim();
        if (!text || seen.has(text)) continue;
        seen.add(text);
        out.push(text);
        if (out.length >= 6) break;
      }
      return out;
    } catch {
      return [];
    }
  }

  // 6. Response Monitor
  // Resolves { ok: true, text } once a new reply has stopped changing, or
  // { ok: false, error } — never the previous reply, never a half-written one.
  // On Gemini Enterprise the check first refreshes the main-world answer
  // (async, one in flight at a time): a new turnId / SUCCEEDED state in
  // the page's own data finishes the reply without waiting for the
  // streamer animation, the footer or the stop button. Only when the
  // main-world script does not answer does the DOM/footer/stability
  // path below run.
  function monitorResponse(initialText, initialCount, opts = {}) {
    const startTimeoutMs = opts.startTimeoutMs || 60000;
    const maxWaitMs = opts.maxWaitMs || 600000;
    const initialTurnId =
      opts.initialTurnId === null || opts.initialTurnId === undefined ? null : String(opts.initialTurnId);
    // Pre-send identity snapshot (see captureAnswerSnapshot): every
    // answer present when send was clicked. When present this is
    // authoritative for "is this reply new?" - the pre-inject baseline
    // above is only a fallback for callers without a snapshot.
    const snapTurnIds = opts.initialTurnIds instanceof Set ? opts.initialTurnIds : null;
    const snapSummaryIds = opts.initialSummaryIds instanceof Set ? opts.initialSummaryIds : null;
    const snapElements = opts.initialElements instanceof Set ? opts.initialElements : null;
    const hasAnswerSnapshot = Boolean(snapTurnIds || snapSummaryIds || snapElements);
    const settleMs = 2000;
    // Adapters with an explicit completion signal (Enterprise renders the
    // answer footer only when every part is done) finish as soon as that
    // signal is present and the text has been stable briefly. A reply can
    // look stable between parts, so text-settling alone would truncate it.
    // If the signal never appears, fall back to a longer settle so a missing
    // footer cannot hang the request.
    const hasCompletionHook = typeof currentAdapter.isResponseComplete === 'function';
    const hasMainWorldRefresh = typeof currentAdapter.refreshMainWorldAnswer === 'function';
    const completeSettleMs = 1000;
    const noSignalSettleMs = 8000;

    return new Promise((resolve) => {
      const t0 = Date.now();
      let started = false;
      let lastText = null;
      let lastChange = Date.now();
      // Longest text seen so far for the NEW answer. Enterprise replaces a
      // reply its policy rejects with a banned card, so this is the only
      // record of what the model had written before the block (sent back
      // with the content_policy error for local diagnosis).
      let partialReply = '';
      const PARTIAL_REPLY_CAP = 50000;

      let finished = false;
      let timer = null;
      let offBridgeTick = () => {};
      let mutationObserver = null;
      const observedRoots = new Set();
      let mutationScheduled = false;
      let lastRootScanAt = 0;

      const finish = (result) => {
        if (finished) return;
        finished = true;
        if (timer) clearInterval(timer);
        try {
          offBridgeTick();
        } catch {}
        if (mutationObserver) {
          try {
            mutationObserver.disconnect();
          } catch {}
        }
        if (platform === 'Gemini Enterprise' && result && result.ok === false && !result.errorType) {
          try {
            const hit = findPromptTooLargeText();
            if (hit) {
              result = {
                ...result,
                ok: false,
                error: 'Gemini Enterprise rejected the prompt as too large (PROMPT_TOO_LARGE): ' + hit,
                errorType: 'prompt_too_large',
                code: 'prompt_too_large'
              };
            }
          } catch {}
        }
        resolve(result);
      };

      // One check, driven by BRIDGE_TICK messages, DOM mutations and (as a
      // fallback) this page's own interval. All timing is Date.now()-based,
      // so throttled ticks can delay a check but never finish it early.
      // The Enterprise main-world refresh makes the check async; ticks,
      // mutations and the interval may fire while one is in flight, in
      // which case they are dropped and the next trigger retries.
      let checkInFlight = false;
      const checkOnce = async () => {
        let mainFresh = null;
        if (hasMainWorldRefresh) {
          try {
            mainFresh = await currentAdapter.refreshMainWorldAnswer();
          } catch {
            mainFresh = null;
          }
        }

        const now = Date.now();
        const stopBtn = currentAdapter.findStopButton();
        const text = currentAdapter.getLatestResponseText();
        const count = currentAdapter.getResponseCount();

        const mainAuthoritative = Boolean(mainFresh && mainFresh.found && mainFresh.hasAnswerData);
        const mainState = mainAuthoritative && typeof mainFresh.state === 'string' ? mainFresh.state : null;
        const mainTurnId =
          mainAuthoritative && mainFresh.turnId !== null && mainFresh.turnId !== undefined ? String(mainFresh.turnId) : null;
        const mainFailed = mainAuthoritative && (Boolean(mainFresh.hasError) || mainState === 'FAILED' || mainState === 'CANCELLED');
        const mainComplete = mainAuthoritative && mainState === 'SUCCEEDED' && !mainFresh.isPartial && !mainFresh.hasError;
        const source = mainAuthoritative ? 'answer-data' : 'dom';

        // Is the answer now on the page provably the reply to the prompt
        // just submitted? With the pre-send snapshot: only when its
        // identity (Enterprise turnId/requestId, per-element stamp, or
        // the response element itself on the DOM path) was NOT present
        // at submit time. An identity that existed before submit is
        // never new, whatever count/text say - counts can go down when a
        // new chat clears the old turn and back up when it lingers or
        // reappears, and the snapshot is taken after that switch.
        let responseNodes = [];
        try {
          responseNodes = Array.from(currentAdapter.getResponseNodes() || []);
        } catch {
          responseNodes = [];
        }
        const lastElement = responseNodes.length ? responseNodes[responseNodes.length - 1] : null;
        const mainSummaryId =
          mainAuthoritative && mainFresh.summaryId !== null && mainFresh.summaryId !== undefined && mainFresh.summaryId !== ''
            ? String(mainFresh.summaryId)
            : null;

        let isNew;
        if (mainAuthoritative && hasAnswerSnapshot) {
          const turnSeen = mainTurnId !== null && snapTurnIds !== null && snapTurnIds.has(mainTurnId);
          const stampSeen = mainSummaryId !== null && snapSummaryIds !== null && snapSummaryIds.has(mainSummaryId);
          const elemSeen = Boolean(lastElement && snapElements !== null && snapElements.has(lastElement));
          // A turnId absent from a non-empty snapshot is semantic proof
          // of a new turn (even if the page reused the summary element).
          const turnProvablyFresh = mainTurnId !== null && snapTurnIds !== null && snapTurnIds.size > 0 && !turnSeen;
          if (turnProvablyFresh) {
            isNew = true;
          } else if (turnSeen || stampSeen || elemSeen) {
            isNew = false;
          } else if (mainTurnId !== null || mainSummaryId !== null || lastElement) {
            // Fresh identity against an empty (blank-chat) snapshot, or a
            // fresh stamp/element: not present at submit time.
            isNew = true;
          } else {
            isNew = count > initialCount;
          }
        } else if (!mainAuthoritative && hasAnswerSnapshot && snapElements !== null) {
          // DOM path: the response element itself is the identity. A
          // node that already existed at submit time never counts, even
          // if its text differs from a baseline taken before the SPA
          // finished swapping chats.
          isNew = lastElement ? !snapElements.has(lastElement) : false;
        } else if (mainTurnId !== null && initialTurnId !== null) {
          isNew = mainTurnId !== initialTurnId || count > initialCount;
        } else if (mainAuthoritative) {
          // No baseline turnId (blank chat, or the main-world script only
          // answered after the baseline was taken): count is the reliable
          // signal. Comparing main-world raw text against a DOM-extracted
          // baseline could mistake the previous answer for a new one.
          isNew = count > initialCount;
        } else {
          isNew = count > initialCount || (text.length > 0 && text !== initialText);
        }

        if (isNew) {
          const seen = mainAuthoritative && typeof mainFresh.text === 'string' && mainFresh.text ? mainFresh.text : text;
          if (typeof seen === 'string' && seen.length > partialReply.length) partialReply = seen.slice(0, PARTIAL_REPLY_CAP);
        }

        // Enterprise policy refusal: a NEW answer whose page data lists
        // skipped reasons (CUSTOMER_POLICY_VIOLATION) or whose summary
        // carries a ucs-banned-answer never gains a state/segments, so
        // waiting would stall the request (and the queue behind it) for
        // the full generation timeout. Finish at once as a
        // content_policy error instead. Gated on isNew above: a refusal
        // left on the page from an earlier turn is not this reply.
        if (isNew && platform === 'Gemini Enterprise') {
          const policyReasons = [];
          const addReason = (v) => {
            if (typeof v === 'string' && v && !policyReasons.includes(v)) policyReasons.push(v);
          };
          let policyBanned = false;
          if (mainFresh && typeof mainFresh === 'object') {
            if (mainFresh.banned) policyBanned = true;
            if (Array.isArray(mainFresh.answerSkippedReasons)) mainFresh.answerSkippedReasons.forEach(addReason);
          }
          try {
            const info =
              typeof currentAdapter.getBannedAnswer === 'function' ? currentAdapter.getBannedAnswer() : null;
            if (info) {
              policyBanned = true;
              if (Array.isArray(info.reasons)) info.reasons.forEach(addReason);
            }
          } catch {}
          if (policyBanned || policyReasons.length > 0) {
            finish({
              ok: false,
              error: enterprisePolicyBlockMessage(policyReasons),
              errorType: 'content_policy',
              code: 'content_policy',
              reasons: policyReasons,
              answerSkippedReasons: policyReasons,
              partialReply,
              elapsedMs: now - t0,
              source
            });
            return;
          }
        }

        // Enterprise daily quota: a NEW summary carrying a
        // ucs-usage-limit-card fails with state=FAILED, so this must
        // finish before the generic mainFailed branch below turns it
        // into a plain "reported an error" failure the harness then
        // retries. Gated on isNew like the policy branch above: a card
        // left on the page from an earlier turn is not this reply.
        if (isNew && platform === 'Gemini Enterprise') {
          let usageLimit = null;
          if (
            mainFresh &&
            typeof mainFresh === 'object' &&
            mainFresh.usageLimit &&
            typeof mainFresh.usageLimit === 'object' &&
            typeof mainFresh.usageLimit.title === 'string' &&
            typeof mainFresh.usageLimit.body === 'string'
          ) {
            usageLimit = { title: mainFresh.usageLimit.title, body: mainFresh.usageLimit.body };
          }
          if (!usageLimit) {
            try {
              const info =
                typeof currentAdapter.getUsageLimit === 'function' ? currentAdapter.getUsageLimit() : null;
              if (
                info &&
                typeof info === 'object' &&
                typeof info.title === 'string' &&
                typeof info.body === 'string'
              ) {
                usageLimit = { title: info.title, body: info.body };
              }
            } catch {}
          }
          if (usageLimit) {
            finish({
              ok: false,
              error: enterpriseUsageLimitMessage(usageLimit),
              errorType: 'quota_exceeded',
              code: 'quota_exceeded',
              source
            });
            return;
          }
        }

        if (now - t0 > maxWaitMs) {
          finish({
            ok: false,
            error: started
              ? `${platform} was still answering after ${Math.round(maxWaitMs / 1000)}s; the partial reply was not used.`
              : `${platform} did not answer within ${Math.round(maxWaitMs / 1000)}s.`,
            source
          });
          return;
        }

        if (mainAuthoritative) {
          if (isNew && mainFailed) {
            finish({
              ok: false,
              error: `${platform} reported an error for this reply (state=${mainState || 'FAILED'}${mainFresh.hasError ? ', hasError' : ''}); the partial reply was not used.`,
              source
            });
            return;
          }
          if (!started) {
            if (stopBtn || isNew) {
              started = true;
              lastText = text;
              lastChange = now;
              setStatus('busy');
            } else if (now - t0 > startTimeoutMs) {
              finish({
                ok: false,
                error: `${platform} did not start answering within ${Math.round(startTimeoutMs / 1000)}s (the prompt may not have been sent).`,
                source
              });
              return;
            } else {
              return;
            }
          }
          if (isNew && mainComplete) {
            finish({ ok: true, text: typeof mainFresh.text === 'string' ? mainFresh.text : text, source });
            return;
          }
          if (stopBtn || text !== lastText) {
            lastText = text;
            lastChange = now;
            return;
          }
          if (!isNew && now - lastChange >= settleMs * 5) {
            finish({
              ok: false,
              error: `${platform} stopped without a new reply (the page may be showing an error).`,
              source
            });
          }
          return;
        }

        if (!started) {
          if (stopBtn || isNew) {
            started = true;
            lastText = text;
            lastChange = now;
            setStatus('busy');
          } else if (now - t0 > startTimeoutMs) {
            finish({
              ok: false,
              error: `${platform} did not start answering within ${Math.round(startTimeoutMs / 1000)}s (the prompt may not have been sent).`,
              source
            });
          }
          return;
        }

        if (stopBtn || text !== lastText) {
          lastText = text;
          lastChange = now;
          return;
        }

        const stableForMs = now - lastChange;
        if (hasCompletionHook) {
          if (isNew && stableForMs >= completeSettleMs) {
            let complete = false;
            try {
              complete = currentAdapter.isResponseComplete();
            } catch {}
            if (complete) {
              finish({ ok: true, text, source });
              return;
            }
          }
          if (isNew && stableForMs >= noSignalSettleMs) {
            finish({ ok: true, text, source });
            return;
          }
          if (!isNew && stableForMs >= settleMs * 5) {
            finish({ ok: false, error: `${platform} stopped without a new reply (the page may be showing an error).`, source });
          }
          return;
        }

        if (stableForMs < settleMs) return;
        if (isNew) {
          finish({ ok: true, text, source });
        } else if (stableForMs >= settleMs * 5) {
          finish({ ok: false, error: `${platform} stopped without a new reply (the page may be showing an error).`, source });
        }
      };

      const check = () => {
        if (finished || checkInFlight) return Promise.resolve();
        checkInFlight = true;
        return checkOnce()
          .catch(() => {
            // A transient adapter failure must not kill monitoring; the
            // next tick, mutation or interval pass retries the check.
          })
          .finally(() => {
            checkInFlight = false;
          });
      };

      const observeRoots = () => {
        if (!mutationObserver) return;
        let roots = [];
        try {
          roots = getSearchRoots(document);
        } catch {
          return;
        }
        for (const root of roots) {
          if (!root || observedRoots.has(root)) continue;
          try {
            mutationObserver.observe(root, { childList: true, characterData: true, subtree: true });
            observedRoots.add(root);
          } catch {}
        }
        lastRootScanAt = Date.now();
      };

      offBridgeTick = onBridgeTick(check);
      timer = setInterval(check, 400);

      if (typeof MutationObserver === 'function') {
        try {
          mutationObserver = new MutationObserver(() => {
            // Pick up shadow roots created since the last scan (at most once
            // a second), then run one debounced check in a microtask: no
            // page timer is involved, so hidden tabs still react to DOM
            // changes as they stream in.
            if (Date.now() - lastRootScanAt >= 1000) observeRoots();
            if (mutationScheduled || finished) return;
            mutationScheduled = true;
            const run = () => {
              mutationScheduled = false;
              check();
            };
            if (typeof queueMicrotask === 'function') queueMicrotask(run);
            else Promise.resolve().then(run);
          });
          observeRoots();
        } catch {
          mutationObserver = null;
        }
      }
    });
  }

  // bridgeSleep (not a bare page timer): ticks end the wait on time in
  // hidden tabs, while Date.now() keeps durations honest in visible ones.
  const sleep = (ms) => bridgeSleep(ms);

  async function waitFor(check, timeoutMs, intervalMs = 250) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      try {
        const value = check();
        if (value) return value;
      } catch {}
      await sleep(intervalMs);
    }
    return null;
  }

  /** Waits until value() stops changing for quietMs (lazy-loaded chat history). */
  async function waitStable(value, quietMs, timeoutMs) {
    const t0 = Date.now();
    let last = value();
    let since = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      await sleep(100);
      const v = value();
      if (v !== last) {
        last = v;
        since = Date.now();
      } else if (Date.now() - since >= quietMs) {
        return true;
      }
    }
    return false;
  }

  // 6b. Conversation selection: the bridge maps each harness conversation to
  // one webchat conversation and tells us to open a new one or go back to it.
  const PENDING_KEY = 'geminiBridge.pendingPrompt';
  const NAVIGATING = 'navigating';

  // The bare Enterprise root 404s when signed in; only /home/cid/<cid> pages
  // are real entry points. Report the current one (no query string) to the
  // background worker so it can reopen a working URL later.
  let lastReportedEnterpriseHomeUrl = '';
  function enterpriseHomeUrl() {
    if (platform !== 'Gemini Enterprise') return null;
    const match = location.pathname.match(/^((?:\/u\/\d+)?(?:\/(?:us|eu|global))?\/home\/cid\/[^/]+)/);
    return match ? `${location.origin}${match[1]}` : null;
  }

  function reportEnterpriseHomeUrl() {
    // Only a page this account can open (chat ready) is its home. Do not mark
    // it reported yet, so the periodic call reports it once the chat appears.
    if (!enterpriseChatReady()) return;
    const url = enterpriseHomeUrl();
    if (!url || url === lastReportedEnterpriseHomeUrl) return;
    lastReportedEnterpriseHomeUrl = url;
    sendRuntimeMessage({ type: 'ENTERPRISE_HOME_URL', platform, url }).catch(() => {});
  }

  // Unlike getSessionState() (which masks the account for HELLO/STATUS), this
  // reads the full signed-in identity so the auth.cloud.google/select-session
  // page can remember which account to pick after an overnight token refresh.
  function extractEnterpriseAccountIdentity() {
    if (platform !== 'Gemini Enterprise') return null;
    const elements = [];
    const push = (el) => {
      if (el && elements.indexOf(el) === -1) elements.push(el);
    };
    push(queryDeep('a[href*="SignOutOptions"]'));
    push(queryDeep('button[aria-label^="Google Account" i]'));
    push(queryDeep('button[aria-label^="บัญชี Google" i]'));
    push(queryDeep('.nav-account-name'));
    if (!elements.length) return null;

    const attrNames = ['data-identifier', 'data-email', 'data-account-id', 'data-authuser', 'data-session-index'];
    const firstEmail = (value) => {
      const match = String(value || '').match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
      return match ? match[0] : '';
    };

    let label = '';
    let name = '';
    let email = '';
    let id = '';
    for (const el of elements) {
      const attrs = {};
      for (const attr of attrNames) {
        const value = el.getAttribute ? el.getAttribute(attr) : null;
        if (value) attrs[attr] = String(value).trim();
      }
      const aria = (el.getAttribute && el.getAttribute('aria-label')) || '';
      const title = (el.getAttribute && el.getAttribute('title')) || '';
      const text = el.innerText || el.textContent || '';
      const sources = [aria, title, text].map((value) => String(value).replace(/\s+/g, ' ').trim()).filter(Boolean);
      const raw = sources.reduce((best, next) => (next.length > best.length ? next : best), '');
      if (!label && raw) label = raw;
      if (!email) email = firstEmail(attrs['data-email']) || firstEmail(attrs['data-identifier']) || firstEmail(raw);
      if (!id) {
        id =
          attrs['data-account-id'] ||
          attrs['data-authuser'] ||
          (attrs['data-identifier'] && !firstEmail(attrs['data-identifier']) ? attrs['data-identifier'] : '') ||
          ((raw.match(/\((\d{6,})\)/) || [])[1] || '');
      }
      if (!name) {
        const cleaned = raw
          .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, ' ')
          .replace(/\(\s*\d{6,}\s*\)/g, ' ')
          .replace(/\(\s*\)/g, ' ')
          .replace(/^(?:google account|บัญชี google)\s*:?\s*/i, '')
          .replace(/^[-–—:,\s]+|[-–—:,\s]+$/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        if (cleaned && cleaned.toLowerCase() !== email.toLowerCase()) name = cleaned;
      }
    }
    if (!label && !name && !email && !id) return null;
    return { label: label || name || email || id, name, email, id };
  }

  let lastReportedEnterpriseAccount = '';
  function reportEnterpriseLastAccount() {
    if (platform !== 'Gemini Enterprise') return;
    const account = extractEnterpriseAccountIdentity();
    if (!account) return;
    const signature = [account.id, account.email, account.name, account.label].join('|');
    if (signature === lastReportedEnterpriseAccount) return;
    lastReportedEnterpriseAccount = signature;
    sendRuntimeMessage({ type: 'ENTERPRISE_LAST_ACCOUNT', platform, account }).catch(() => {});
  }

  function samePath(a, b) {
    try {
      const ua = new URL(a, location.origin);
      const ub = new URL(b, location.origin);
      if (ua.origin !== ub.origin || ua.pathname.replace(/\/+$/, '') !== ub.pathname.replace(/\/+$/, '')) {
        return false;
      }
      if (useDeepDom && ua.search !== ub.search) {
        const keys = ['session', 'conversation', 'thread', 'q', 'r'];
        const hasConvoParam = (u) => keys.some((k) => u.searchParams.has(k));
        if (hasConvoParam(ua) || hasConvoParam(ub)) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  function isBlankChat() {
    return currentAdapter.getResponseCount() === 0 && !currentAdapter.isConversationPath(location.pathname);
  }

  function findConversationLink(url) {
    let target;
    try {
      target = new URL(url, location.origin);
    } catch {
      return null;
    }
    const path = target.pathname.replace(/\/+$/, '');
    for (const a of domQueryAll('a[href]')) {
      try {
        const candidate = new URL(a.getAttribute('href'), location.origin);
        if (candidate.pathname.replace(/\/+$/, '') === path && (!useDeepDom || samePath(candidate.href, target.href))) {
          return a;
        }
      } catch {}
    }
    return null;
  }

  // Full page loads end this script, so the prompt rides along in sessionStorage
  // (same tab, same origin) and resumes when the new page connects.
  function navigateFor(msg, url) {
    const hops = (msg.__hops || 0) + 1;
    if (hops > 2) throw new Error(`Gave up after navigating twice to ${url}`);
    const target = msg.thread && msg.thread.mode === 'resume' ? msg.thread.target : msg.thread;
    try {
      sessionStorage.setItem(PENDING_KEY, JSON.stringify({ at: Date.now(), msg: { ...msg, thread: { mode: 'resume', target }, __hops: hops } }));
    } catch (err) {
      throw new Error(`Could not keep the prompt across page navigation: ${err.message}`);
    }
    sendToServer({
      type: 'STATUS',
      log: `navigating to ${url} for prompt ${msg.id || ''}`,
      ...(msg.id ? { navigatingPromptId: msg.id } : {})
    });
    location.href = url;
    return NAVIGATING;
  }

  async function ensureConversation(msg) {
    const thread = msg.thread || { mode: 'current' };

    if (thread.mode === 'resume') {
      const target = thread.target || {};
      await waitFor(() => currentAdapter.findInputBox(), 20000);
      if (target.mode === 'new') {
        await sleep(250);
        // Let the freshly loaded page finish swapping chats before the
        // blank check: a lingering summary from the previous chat must
        // not be mistaken for (or hidden behind) the blank state.
        await waitStable(() => currentAdapter.getResponseCount(), 500, 6000);
        if (!isBlankChat()) throw new Error(`Could not open a new ${platform} chat.`);
      } else if (target.mode === 'continue' && target.url) {
        if (!samePath(location.href, target.url)) throw new Error(`Could not reopen the ${platform} conversation ${target.url}`);
        await waitFor(() => currentAdapter.getResponseCount() > 0, 15000);
        await waitStable(() => currentAdapter.getResponseCount(), 1200, 8000);
      }
      return 'ok';
    }

    if (thread.mode === 'new') {
      if (isBlankChat()) return 'ok';
      const btn = currentAdapter.findNewChatButton();
      if (btn) {
        btn.click();
        if (await waitFor(() => isBlankChat() && currentAdapter.findInputBox(), 6000)) {
          await sleep(150);
          // The SPA may only momentarily look blank while it swaps the
          // old conversation out. Wait for the response count to settle
          // and re-check blank before trusting it; the pre-send identity
          // snapshot in submitPrompt is the final guard either way.
          await waitStable(() => currentAdapter.getResponseCount(), 400, 6000);
          if (isBlankChat()) return 'ok';
        }
      }
      return navigateFor(msg, currentAdapter.newChatUrl());
    }

    if (thread.mode === 'continue' && thread.url) {
      if (samePath(location.href, thread.url)) return 'ok';
      const link = findConversationLink(thread.url);
      if (link) {
        link.click();
        if (await waitFor(() => samePath(location.href, thread.url) && currentAdapter.getResponseCount() > 0, 8000)) {
          await waitStable(() => currentAdapter.getResponseCount(), 1200, 8000);
          return 'ok';
        }
      }
      return navigateFor(msg, thread.url);
    }

    return 'ok';
  }

  async function handlePrompt(msg) {
    const id = msg.id || null;
    if (msg.safeMode !== undefined) safeModeActive = Boolean(msg.safeMode);

    if (isGenerating) {
      sendToServer({
        type: 'ERROR',
        id,
        message: `${platform} is currently busy processing another turn.`,
        errorType: 'tab_busy',
        code: 'tab_busy'
      });
      return;
    }

    // Claim the tab before the first await: a second prompt arriving while
    // this one waits for the page must be refused, never typed in too.
    isGenerating = true;
    noteActivity();
    setStatus('busy');
    signalPromptStart(id);

    // Enterprise page without a chat input (e.g. the 404 at the bare root):
    // reject promptly instead of hanging on navigation/input waits. A
    // chat-shaped /home/cid/... URL may just still be mounting its editor,
    // so it gets the full input wait; the bare-root 404 shape fails fast.
    if (platform === 'Gemini Enterprise' && !enterpriseChatReady()) {
      await waitFor(
        () => currentAdapter.findInputBox() || detectPageError() === 'no_access',
        enterpriseHomeUrl() ? 20000 : 3000
      );
      if (!enterpriseChatReady()) {
        const noAccess = detectPageError() === 'no_access';
        sendToServer(
          noAccess
            ? {
                type: 'ERROR',
                id,
                message:
                  'Gemini Enterprise: the account of this tab has no permission to open this page; it belongs to another account.',
                errorType: 'no_access',
                code: 'no_access',
                url: location.href
              }
            : {
                type: 'ERROR',
                id,
                message:
                  'Gemini Enterprise is not ready: this page has no chat input (not a chat page). Open the Gemini Enterprise /home/cid/... URL and try again.',
                url: location.href
              }
        );
        signalPromptFinish();
        noteActivity();
        isGenerating = false;
        setStatus('ready');
        return;
      }
    }

    try {
      if ((await ensureConversation(msg)) === NAVIGATING) return;
      if (!(await waitFor(() => currentAdapter.findInputBox(), 20000))) {
        throw new Error(`The ${platform} input box did not appear.`);
      }
      // The page is still answering something (a turn typed by hand, or one
      // the bridge gave up on): typing now would land on its Stop button.
      if (currentAdapter.findStopButton && currentAdapter.findStopButton()) {
        throw busyError(`${platform} is still answering another turn in this tab.`);
      }

      // Select the requested Enterprise/AI Pass model before injecting
      // anything. Runs after conversation selection (which may navigate —
      // the resumed prompt re-enters here on the new page, desiredModel
      // included) and on existing conversations alike. A failure here
      // throws into the ERROR path below: the prompt is never sent under a
      // different model. Plain gemini-enterprise/aipass-web carries no
      // desiredModel and changes nothing.
      if (
        (platform === 'Gemini Enterprise' || platform === 'AI Pass') &&
        typeof currentAdapter.selectModel === 'function'
      ) {
        const desiredRaw =
          msg.desiredModel !== undefined && msg.desiredModel !== null && msg.desiredModel !== ''
            ? msg.desiredModel
            : msg.desired_model || msg.modelId || msg.model || null;
        if (desiredRaw) await currentAdapter.selectModel(desiredRaw);
      }

      // 1. Attach any binary files, documents, or media first
      const filesToAttach = msg.files || msg.images;
      const hasFiles = Array.isArray(filesToAttach) && filesToAttach.length > 0;
      if (hasFiles) await attachFiles(filesToAttach);

      // Baseline before injecting: on Enterprise, refresh the main-world
      // answer first so its turnId is the reliable "previous reply"
      // marker. This is only the fallback now - the authoritative
      // identity snapshot is captured in submitPrompt right before send
      // is clicked, after any new-chat switch has settled. The baseline
      // alone raced that switch: blank/count-0 at baseline, previous
      // chat's SUCCEEDED answer back on the page by monitor time, and
      // count/text then labelled the old answer "new".
      let baselineMain = null;
      if (typeof currentAdapter.refreshMainWorldAnswer === 'function') {
        try {
          baselineMain = await currentAdapter.refreshMainWorldAnswer();
        } catch {
          baselineMain = null;
        }
      }
      const baselineText = currentAdapter.getLatestResponseText();
      const baselineCount = currentAdapter.getResponseCount();
      const baselineTurnId = baselineMain && baselineMain.found ? baselineMain.turnId : null;
      const promptText = msg.text && msg.text.trim() ? msg.text : hasFiles ? 'Please inspect and analyze the attached file.' : '';
      if (!injectPrompt(promptText)) throw new Error(`Failed to inject prompt into ${platform} input element.`);

      // Humanized jitter delay: longer when an attachment is still settling
      const delayMs = safeModeActive
        ? Math.floor((hasFiles ? 2500 : 1200) + Math.random() * 1200)
        : hasFiles
        ? 1200
        : 100; // submitPrompt still waits for an enabled send button
      await sleep(delayMs);

      const submitSnapshot = await submitPrompt(baselineText);
      if (!submitSnapshot) {
        throw new Error(`Could not submit the prompt on ${platform}.`);
      }
      const result = await monitorResponse(baselineText, baselineCount, {
        startTimeoutMs: msg.startTimeoutMs,
        maxWaitMs: msg.maxWaitMs,
        initialTurnId: baselineTurnId,
        initialTurnIds: submitSnapshot.turnIds,
        initialSummaryIds: submitSnapshot.summaryIds,
        initialElements: submitSnapshot.elements
      });
      if (platform === 'Gemini Enterprise' && result && result.source) {
        sendToServer({
          type: 'STATUS',
          log: `monitorResponse: reply source=${result.source} (${result.source === 'answer-data' ? 'page answer data' : 'DOM extraction'})`
        });
      }
      if (!result.ok) {
        const monitorError = new Error(result.error);
        if (result.errorType) monitorError.errorType = String(result.errorType);
        if (result.code) monitorError.code = String(result.code);
        const errReasons = [];
        for (const list of [result.answerSkippedReasons, result.reasons]) {
          if (Array.isArray(list)) {
            for (const reason of list) {
              if (typeof reason === 'string' && reason && !errReasons.includes(reason)) errReasons.push(reason);
            }
          }
        }
        if (errReasons.length) {
          monitorError.answerSkippedReasons = errReasons;
          monitorError.reasons = errReasons;
        }
        if (typeof result.partialReply === 'string') monitorError.partialReply = result.partialReply;
        if (Number.isFinite(result.elapsedMs)) monitorError.elapsedMs = result.elapsedMs;
        throw monitorError;
      }
      let suggestions = [];
      // The bridge drops the chips of a reply that holds a command, so do not wait for them.
      if (platform === 'Gemini Enterprise' && msg.wantSuggestions === true && !/tool_call/.test(result.text)) {
        try {
          const requestedWait = Number(msg.suggestionsWaitMs);
          const waitMs = Number.isFinite(requestedWait) ? Math.min(10000, Math.max(0, requestedWait)) : 2500;
          const deadline = Date.now() + waitMs;
          let lastKey = null;
          for (;;) {
            suggestions = extractSuggestions();
            let loaded = false;
            try {
              const wrapper = latestSuggestionsWrapper();
              if (wrapper) {
                const cls = typeof wrapper.className === 'string' ? wrapper.className : '';
                loaded =
                  (wrapper.classList && typeof wrapper.classList.contains === 'function' && wrapper.classList.contains('suggestions-loaded')) ||
                  (' ' + cls + ' ').includes(' suggestions-loaded ');
              }
            } catch {}
            if (loaded && suggestions.length) break;
            const key = JSON.stringify(suggestions);
            if (suggestions.length && key === lastKey) break;
            lastKey = key;
            if (Date.now() >= deadline) break;
            await sleep(Math.min(200, Math.max(0, deadline - Date.now())));
          }
        } catch {
          suggestions = [];
        }
      }
      sendToServer({
        type: 'RESPONSE',
        id,
        text: result.text,
        url: location.href,
        model: currentAdapter.getModelName(),
        ...(Array.isArray(suggestions) && suggestions.length ? { suggestions } : {})
      });
    } catch (err) {
      const errReasons =
        err && Array.isArray(err.answerSkippedReasons)
          ? err.answerSkippedReasons.filter((v) => typeof v === 'string' && v)
          : [];
      sendToServer({
        type: 'ERROR',
        id,
        message: String(err && err.message ? err.message : err),
        url: location.href,
        ...(err && err.errorType ? { errorType: String(err.errorType), code: String(err.code || err.errorType) } : {}),
        ...(errReasons.length ? { answerSkippedReasons: errReasons, reasons: errReasons } : {}),
        ...(err && typeof err.partialReply === 'string' ? { partialReply: err.partialReply } : {}),
        ...(err && Number.isFinite(err.elapsedMs) ? { elapsedMs: err.elapsedMs } : {})
      });
    } finally {
      signalPromptFinish();
      noteActivity();
      isGenerating = false;
      setStatus('ready');
    }
  }

  let resumeChecked = false;
  function resumePendingPrompt() {
    if (resumeChecked) return;
    resumeChecked = true;
    let raw = null;
    try {
      raw = sessionStorage.getItem(PENDING_KEY);
      sessionStorage.removeItem(PENDING_KEY);
    } catch {}
    if (!raw) return;
    try {
      const { at, msg } = JSON.parse(raw);
      if (msg && Date.now() - at < 3 * 60 * 1000) handlePrompt(msg);
    } catch {}
  }

  // 7. WebSocket Lifecycle
  // Replies wait here if the socket drops mid-answer and go out on reconnect.
  const outbox = [];
  function sendToServer(payload) {
    const enriched =
      payload && payload.type === 'STATUS' && !('visibilityState' in payload) ? { ...payload, ...visibilityFields() } : payload;
    const data = JSON.stringify(enriched);
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(data);
      return;
    }
    if (payload.type === 'RESPONSE' || payload.type === 'ERROR') {
      outbox.push(data);
      if (outbox.length > 10) outbox.shift();
    }
  }

  function flushOutbox() {
    while (outbox.length && socket && socket.readyState === WebSocket.OPEN) socket.send(outbox.shift());
  }

  // This page's Chrome tab id, from the background worker. The bridge uses
  // it to recognise the same tab after a page load (thread switch).
  let bridgeTabId = null;
  let bridgeTabIdPromise = null;
  function fetchBridgeTabId() {
    if (bridgeTabId !== null) return Promise.resolve(bridgeTabId);
    if (!bridgeTabIdPromise) {
      bridgeTabIdPromise = sendRuntimeMessage({ type: 'BRIDGE_WHOAMI' }).then((res) => {
        if (res && Number.isInteger(res.tabId)) bridgeTabId = res.tabId;
        else bridgeTabIdPromise = null;
        return bridgeTabId;
      });
    }
    return Promise.race([bridgeTabIdPromise, new Promise((r) => setTimeout(() => r(bridgeTabId), 1500))]);
  }

  function isExtensionAlive() {
    try {
      return !!(typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  }

  function connect() {
    if (stopped) return;
    if (!isExtensionAlive()) {
      setStatus('disconnected');
      return;
    }
    try {
      socket = new WebSocket(`ws://localhost:${bridgePort}`);
    } catch {
      setStatus('disconnected');
      setTimeout(connect, nextReconnectDelay());
      return;
    }

    socket.onopen = async () => {
      reconnectFailures = 0;
      const openedSocket = socket;
      const tabId = await fetchBridgeTabId();
      if (socket !== openedSocket || socket.readyState !== WebSocket.OPEN) return;
      const activeModel = currentAdapter.getModelName();
      lastReportedModel = activeModel;
      console.log(`[Agent Bridge] Connected to CLI orchestrator on ${platform} (${activeModel}) [Safe Mode: ${safeModeActive}]`);
      setStatus(isGenerating ? 'busy' : 'ready');
      const helloPageError = checkAndReportPageError();

      socket.send(
        JSON.stringify({
          type: 'HELLO',
          version: '2.2.3-accounts',
          capabilities: ['threads', 'prompt-ids', 'tab-id'],
          ...(Number.isInteger(tabId) ? { tabId } : {}),
          ...(inFlightPromptId ? { activePromptId: inFlightPromptId } : {}),
          platform,
          model: activeModel,
          ready: helloPageError ? false : enterpriseChatReady(),
          title: currentPageTitle(),
          pageError: helloPageError || null,
          safeMode: safeModeActive,
          ...visibilityFields(),
          url: window.location.href,
          ...getSessionState()
        })
      );
      reportEnterpriseHomeUrl();
      reportEnterpriseLastAccount();
      flushOutbox();
      resumePendingPrompt();
    };

    socket.onclose = () => {
      if (stopped) return;
      console.log('[Agent Bridge] Disconnected from CLI orchestrator, retrying...');
      setStatus('disconnected');
      socket = null;
      setTimeout(connect, nextReconnectDelay());
    };

    socket.onerror = () => {
      setStatus('disconnected');
    };

    socket.onmessage = async (event) => {
      try {
        const msg = JSON.parse(event.data);

        if (msg.type === 'DIAG') {
          socket.send(JSON.stringify({ type: 'DIAG_RESULT', id: msg.id || null, data: collectDiagnostics() }));
          return;
        }

        if (msg.type === 'CONFIG') {
          if (msg.safeMode !== undefined) {
            safeModeActive = Boolean(msg.safeMode);
          }
          setStatus(isGenerating ? 'busy' : 'ready');
          return;
        }

        if (msg.type === 'PROMPT') {
          await handlePrompt(msg);
        }
      } catch (err) {
        console.error('[Agent Bridge] Message processing error:', err);
      }
    };
  }

  // Periodic model check to notify CLI if model changes dynamically
  let lastSessionSignature = '';
  const statusTimer = setInterval(() => {
    if (!isExtensionAlive()) {
      clearInterval(statusTimer);
      try { if (socket) socket.close(); } catch {}
      setStatus('disconnected');
      return;
    }
    reportEnterpriseHomeUrl();
    reportEnterpriseLastAccount();
    const periodicPageError = checkAndReportPageError();
    if (socket && socket.readyState === WebSocket.OPEN) {
      const currentModel = currentAdapter.getModelName();
      const session = getSessionState();
      const ready = periodicPageError ? false : enterpriseChatReady();
      const pageTitle = currentPageTitle();
      const sessionSignature = `${session.signedIn}|${session.account || ''}|${ready}|${document.visibilityState}|${tabFocused()}|${periodicPageError || ''}|${pageTitle}`;
      if (currentModel !== lastReportedModel || sessionSignature !== lastSessionSignature) {
        lastReportedModel = currentModel;
        lastSessionSignature = sessionSignature;
        setStatus('ready');
        socket.send(
          JSON.stringify({
            type: 'STATUS',
            platform,
            model: currentModel,
            ready,
            title: pageTitle,
            pageError: periodicPageError || null,
            safeMode: safeModeActive,
            ...visibilityFields(),
            url: window.location.href,
            ...session
          })
        );
      }
    }
  }, 3000);

  // Tell the bridge whenever this tab's visibility/focus changes, so routing
  // can prefer the tab the user is actually looking at (and warn before
  // sending a prompt to a hidden one). Sent as STATUS on focus, blur and
  // visibilitychange in both directions — also when becoming hidden, which
  // is the case routing most needs to know about. The server only records
  // the timestamps (no connect/update log spam for these frames).
  function reportVisibility() {
    if (stopped || !socket || socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(
        JSON.stringify({
          type: 'STATUS',
          platform,
          model: currentAdapter.getModelName(),
          ready: enterpriseChatReady(),
          title: currentPageTitle(),
          pageError: checkAndReportPageError() || null,
          safeMode: safeModeActive,
          ...visibilityFields(),
          url: window.location.href
        })
      );
    } catch {}
  }
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('focus', reportVisibility);
    window.addEventListener('blur', reportVisibility);
  }
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', reportVisibility);
  }

  // Also avoid double-injecting if reloaded cleanly
  if (window.__geminiBridgeCleanup) {
    try { window.__geminiBridgeCleanup(); } catch {}
  }
  window.__geminiBridgeCleanup = () => {
    signalPromptFinish();
    try {
      if (document && typeof document.removeEventListener === 'function') {
        for (const type of ['keydown', 'mousedown', 'input', 'paste']) document.removeEventListener(type, noteActivity);
      }
    } catch {}
    teardownEnterpriseMainClient();
    stopped = true;
    clearInterval(statusTimer);
    try { if (socket) socket.close(); } catch {}
    socket = null;
    try { badge.remove(); } catch {}
  };

  // The setting the background worker uses too.
  async function loadBridgePort() {
    try {
      const { port } = await chrome.storage.local.get({ port: bridgePort });
      bridgePort = port;
    } catch {}
  }

  reportEnterpriseHomeUrl();
  loadBridgePort().then(connect);
})();
