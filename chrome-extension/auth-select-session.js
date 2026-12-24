/**
 * Gemini Bridge - auth.cloud.google/select-session account auto-selector.
 *
 * Gemini Enterprise refreshes its token overnight and lands on Google's
 * "choose an account" page. This isolated-world content script remembers the
 * most recently used Enterprise account (chrome.storage.local key
 * enterpriseLastAccount) and clicks it again, falling back to the very first
 * account option. It never picks "Add another account"/person_add rows.
 *
 * Helpers are exposed on globalThis.__geminiBridgeSelectSession for tests.
 */

(() => {
  'use strict';

  const ATTEMPT_KEY = 'geminiBridge.selectSessionAttempt';
  const ATTEMPT_WINDOW_MS = 2 * 60 * 1000;
  const MAX_ATTEMPTS = 3;
  const DEFAULT_TIMEOUT_MS = 15000;
  const DEFAULT_POLL_MS = 250;

  const ACCOUNT_SIGNAL_ATTRS = ['data-identifier', 'data-email', 'data-account-id', 'data-session-index', 'data-authuser'];
  const CLICKABLE_ROLES = new Set(['listitem', 'option', 'button', 'link', 'menuitem', 'radio']);
  const CONTAINER_TAGS = new Set(['main', 'form', 'ul', 'ol', 'menu']);
  const CONTAINER_ROLES = new Set(['main', 'list', 'listbox', 'menu', 'navigation']);
  const GENERIC_ACTION_TEXTS = new Set([
    'continue',
    'next',
    'back',
    'cancel',
    'close',
    'confirm',
    'allow',
    'deny',
    'submit',
    'ok',
    'done',
    'skip',
    'choose an account',
    'select an account',
    'sign in',
    'sign out',
    'manage accounts',
    'add account',
    'remove account',
    'use another account',
    'add another account',
    'switch account',
    'ดำเนินการต่อ',
    'ถัดไป',
    'ย้อนกลับ',
    'ยกเลิก',
    'ปิด',
    'ยืนยัน',
    'อนุญาต',
    'ปฏิเสธ',
    'ตกลง',
    'เข้าสู่ระบบ',
    'ออกจากระบบ',
    'จัดการบัญชี',
    'เพิ่มบัญชี',
    'สลับบัญชี'
  ]);

  // At most one automatic click per page load; reloads are additionally
  // capped through sessionStorage (max 3 attempts within 2 minutes).
  let clickedThisPage = false;

  function normalizeText(value) {
    const text = value == null ? '' : String(value);
    return text.replace(/\s+/g, ' ').trim();
  }

  function normalizedKey(value) {
    const text = normalizeText(value).toLowerCase();
    return typeof text.normalize === 'function' ? text.normalize('NFKC') : text;
  }

  function firstEmail(value) {
    const match = normalizeText(value).match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
    return match ? match[0] : '';
  }

  const NON_ACCOUNT_PATTERNS = [
    /add another account/i,
    /use another account/i,
    /remove an account/i,
    /\bsign out\b/i,
    /person_add/i,
    /เพิ่มบัญชีอื่น/,
    /ใช้บัญชีอื่น/,
    /ลบบัญชี/,
    /ออกจากระบบ/
  ];

  function isNonAccountText(text) {
    const value = normalizeText(text);
    if (!value) return true;
    return NON_ACCOUNT_PATTERNS.some((pattern) => pattern.test(value));
  }

  function attrsOf(el) {
    const out = {};
    if (!el || typeof el.getAttribute !== 'function') return out;
    let names = [];
    if (typeof el.getAttributeNames === 'function') {
      try {
        names = el.getAttributeNames() || [];
      } catch {
        names = [];
      }
    }
    if (!names.length && el.attrs && typeof el.attrs === 'object') names = Object.keys(el.attrs);
    for (const name of names) {
      try {
        const value = el.getAttribute(name);
        if (value != null) out[String(name).toLowerCase()] = String(value);
      } catch {}
    }
    return out;
  }

  function mergedAttrs(el) {
    const chain = ancestorsOf(el).slice(0, 4).reverse();
    const out = {};
    for (const ancestor of chain) Object.assign(out, attrsOf(ancestor));
    return Object.assign(out, attrsOf(el));
  }

  function textOf(el) {
    if (!el) return '';
    return normalizeText(el.innerText || el.textContent || '');
  }

  /** Extracts { label, name, email, id } from an account row's text/attributes. */
  function parseAccountIdentity(text, attrs) {
    const source = attrs && typeof attrs === 'object' ? attrs : {};
    const get = (name) => normalizeText(source[name] != null ? source[name] : source[String(name).toLowerCase()]);
    const rawSource = text == null ? '' : String(text);
    const hasNewlines = /\r?\n/.test(rawSource);
    const rawText = normalizeText(rawSource);
    const identifier = get('data-identifier');
    const email = firstEmail(get('data-email')) || firstEmail(identifier) || firstEmail(rawText);
    const explicitId =
      get('data-account-id') || get('data-authuser') || (identifier && !firstEmail(identifier) ? identifier : '');
    const parenthesizedId = (rawText.match(/\((\d{6,})\)/) || [])[1] || '';
    const id = explicitId || parenthesizedId;

    let name = get('data-name');
    if (!name) {
      // Multi-line cards append pool/provider paths and sign-in status after
      // the display name: keep the first non-empty line before collapsing.
      let nameSource =
        rawSource
          .split(/\r?\n/)
          .map((line) => normalizeText(line))
          .find(Boolean) || '';
      if (!hasNewlines) {
        // Space-joined single-line cards carry the same trailing details.
        nameSource = nameSource
          .replace(/\b(?:signed out|signed in)\b/gi, ' ')
          .replace(/ลงชื่อออกแล้ว|ลงชื่อเข้าใช้แล้ว/g, ' ')
          .replace(/[a-z0-9._-]+\/[a-z0-9._-]+/gi, ' ');
      }
      name = nameSource
        .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, ' ')
        .replace(/\(\s*\d{6,}\s*\)/g, ' ')
        .replace(/^(?:google account|บัญชี google)\s*:?\s*/i, '')
        .replace(/^[-–—:,\s]+|[-–—:,\s]+$/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    }
    if (name && email && normalizedKey(name) === normalizedKey(email)) name = '';

    const label = rawText || [name, email].filter(Boolean).join(' ');
    if (!label && !name && !email && !id) return null;
    return { label, name, email, id };
  }

  function looksLikeAccountEntry(text, identity) {
    if (!text || isNonAccountText(text)) return false;
    if (identity && (identity.email || identity.id)) return true;
    if (GENERIC_ACTION_TEXTS.has(normalizedKey(text))) return false;
    if (!/\p{L}/u.test(text)) return false;
    const words = normalizedKey(text).split(' ').filter(Boolean);
    return words.length >= 2 || normalizedKey(text).length >= 4;
  }

  function tagOf(el) {
    return String((el && el.tagName) || '').toLowerCase();
  }

  function roleOf(el) {
    return String((el && el.getAttribute && el.getAttribute('role')) || '').toLowerCase();
  }

  function parentElementOf(node) {
    if (!node) return null;
    if (node.nodeType === 1) return node;
    if (node.host) return node.host;
    return null;
  }

  function ancestorsOf(el) {
    const out = [];
    const seen = new Set();
    let parent = parentElementOf(el && el.parentNode);
    while (parent && !seen.has(parent)) {
      seen.add(parent);
      out.push(parent);
      parent = parentElementOf(parent.parentNode);
    }
    return out;
  }

  function isInAccountContainer(el) {
    for (const ancestor of ancestorsOf(el)) {
      if (CONTAINER_TAGS.has(tagOf(ancestor)) || CONTAINER_ROLES.has(roleOf(ancestor))) return true;
    }
    return false;
  }

  function hasAccountSignal(el) {
    const attrs = attrsOf(el);
    return ACCOUNT_SIGNAL_ATTRS.some((name) => normalizeText(attrs[name]));
  }

  function isClickable(el) {
    const tag = tagOf(el);
    if (tag === 'button' || tag === 'a' || tag === 'li') return true;
    if (CLICKABLE_ROLES.has(roleOf(el))) return true;
    return Boolean(el && el.getAttribute && el.getAttribute('tabindex') === '0');
  }

  function isVisible(el) {
    if (!el) return false;
    try {
      if (el.hidden) return false;
      if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') return false;
      if (el.getAttribute && typeof el.hasAttribute === 'function' && el.hasAttribute('hidden')) return false;
      const style = el.style || {};
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      if (el.disabled || (el.getAttribute && el.getAttribute('aria-disabled') === 'true')) return false;
      if (typeof el.getBoundingClientRect === 'function') {
        const rect = el.getBoundingClientRect() || {};
        if (Number(rect.width) <= 0 || Number(rect.height) <= 0) return false;
      }
    } catch {
      return false;
    }
    return true;
  }

  function collectElements(root) {
    const out = [];
    const start = root && root.nodeType === 9 ? root.body || root.documentElement : root;
    const queue = start ? [start] : [];
    const seen = new Set();
    while (queue.length) {
      const node = queue.shift();
      if (!node || seen.has(node)) continue;
      seen.add(node);
      if (node.nodeType === 1) out.push(node);
      if (node.shadowRoot) queue.push(node.shadowRoot);
      for (const child of node.childNodes || []) queue.push(child);
    }
    return out;
  }

  /** Visible, enabled, clickable account rows (light DOM and open shadow roots). */
  function findAccountCandidates(root) {
    const scope = root || (typeof document !== 'undefined' ? document : null);
    if (!scope) return [];
    const matches = [];
    for (const el of collectElements(scope)) {
      if (!isVisible(el)) continue;
      const text = textOf(el);
      if (!text || isNonAccountText(text)) continue;
      const identity = parseAccountIdentity(text, mergedAttrs(el));
      if (!identity || !looksLikeAccountEntry(text, identity)) continue;
      if (!hasAccountSignal(el) && !(isClickable(el) && isInAccountContainer(el))) continue;
      matches.push({ element: el, identity, text });
    }
    // Deduplicate nested matches: a container wrapping other candidates is
    // ignored, keeping only the tightest clickable target for each account.
    const kept = [];
    for (const candidate of matches) {
      const wrapsAnother = matches.some(
        (other) => other !== candidate && ancestorsOf(other.element).indexOf(candidate.element) !== -1
      );
      if (!wrapsAnother) kept.push(candidate);
    }
    return kept;
  }

  function includesAtPhraseBoundary(haystack, needle) {
    if (!haystack || !needle) return false;
    let index = haystack.indexOf(needle);
    while (index !== -1) {
      const before = index === 0 ? '' : haystack[index - 1];
      const after = index + needle.length >= haystack.length ? '' : haystack[index + needle.length];
      if (!/[\p{L}\p{N}]/u.test(before) && !/[\p{L}\p{N}]/u.test(after)) return true;
      index = haystack.indexOf(needle, index + 1);
    }
    return false;
  }

  /** Matches remembered id -> email -> name -> label, else falls back to the first account. */
  function pickAccountCandidate(candidates, remembered) {
    const list = Array.isArray(candidates) ? candidates.filter(Boolean) : [];
    if (!list.length) return null;
    const target = remembered && typeof remembered === 'object' ? remembered : {};
    const fields = ['id', 'email', 'name', 'label'];
    const identityOf = (candidate) => candidate.identity || candidate;
    for (const field of fields) {
      const wanted = normalizedKey(target[field]);
      if (!wanted) continue;
      for (const candidate of list) {
        if (normalizedKey(identityOf(candidate)[field]) === wanted) return candidate;
      }
    }
    // No exact match: a display-name-only remembered value may be a fragment
    // of a longer card (id, pool/provider path, status). Prefer whole-phrase
    // boundaries over matches inside another word.
    for (const field of fields) {
      const wanted = normalizedKey(target[field]);
      if (!wanted) continue;
      if ((field === 'name' || field === 'label') && wanted.length < 3) continue;
      let loose = null;
      for (const candidate of list) {
        const identity = identityOf(candidate);
        const values = [
          normalizedKey(identity[field]),
          normalizedKey(identity.name),
          normalizedKey(identity.label),
          normalizedKey(candidate.text)
        ].filter(Boolean);
        if (!values.some((value) => value.includes(wanted))) continue;
        if (field === 'id' || field === 'email') return candidate;
        if (values.some((value) => includesAtPhraseBoundary(value, wanted))) return candidate;
        if (!loose) loose = candidate;
      }
      if (loose) return loose;
    }
    return list[0];
  }

  function readAttemptState(store, url, now) {
    if (!store || typeof store.getItem !== 'function') return { url, attempts: [] };
    let parsed = null;
    try {
      parsed = JSON.parse(store.getItem(ATTEMPT_KEY) || 'null');
    } catch {
      parsed = null;
    }
    if (!parsed || typeof parsed !== 'object' || parsed.url !== url || !Array.isArray(parsed.attempts)) {
      return { url, attempts: [] };
    }
    return {
      url,
      attempts: parsed.attempts
        .map((value) => Number(value))
        .filter((value) => Number.isFinite(value) && now - value < ATTEMPT_WINDOW_MS)
    };
  }

  function writeAttemptState(store, state) {
    if (!store || typeof store.setItem !== 'function') return;
    try {
      store.setItem(ATTEMPT_KEY, JSON.stringify(state));
    } catch {}
  }

  function identityFromTarget(target) {
    let el = target && target.nodeType === 1 ? target : null;
    let best = null;
    let depth = 0;
    while (el && depth < 20) {
      const text = textOf(el);
      if (text && !isNonAccountText(text)) {
        const identity = parseAccountIdentity(text, mergedAttrs(el));
        if (identity) {
          const score = (identity.id ? 4 : 0) + (identity.email ? 2 : 0) + (identity.name ? 1 : 0);
          if (!best || score > best.score) best = { identity, score };
        }
      }
      el = parentElementOf(el.parentNode);
      depth++;
    }
    return best ? best.identity : null;
  }

  function installManualClickTracking(doc, storage) {
    if (!doc || typeof doc.addEventListener !== 'function' || doc.__geminiBridgeSelectSessionClickTracked) return;
    doc.__geminiBridgeSelectSessionClickTracked = true;
    doc.addEventListener(
      'click',
      (event) => {
        try {
          const identity = identityFromTarget(event && event.target);
          if (!identity) return;
          Promise.resolve(storage.set({ enterpriseLastAccount: identity })).catch(() => {});
        } catch {}
      },
      true
    );
  }

  function waitForCandidates({ doc, schedule, cancel, timeoutMs, pollMs, Observer }) {
    return new Promise((resolve) => {
      const startedAt = Date.now();
      let done = false;
      let timer = null;
      let observer = null;
      const finish = (candidates) => {
        if (done) return;
        done = true;
        if (timer) cancel(timer);
        if (observer && typeof observer.disconnect === 'function') {
          try {
            observer.disconnect();
          } catch {}
        }
        resolve({ candidates });
      };
      const scan = () => findAccountCandidates(doc);
      const poll = () => {
        if (done) return;
        const candidates = scan();
        if (candidates.length) return finish(candidates);
        if (Date.now() - startedAt >= timeoutMs) return finish([]);
        timer = schedule(poll, pollMs);
      };
      if (Observer) {
        try {
          observer = new Observer(() => {
            const candidates = scan();
            if (candidates.length) finish(candidates);
          });
          observer.observe(doc.body || doc.documentElement || doc, { childList: true, subtree: true });
        } catch {
          observer = null;
        }
      }
      timer = schedule(poll, pollMs);
    });
  }

  /**
   * Runs the auto-selection. All browser dependencies are injectable so the
   * behavior can be unit tested:
   *   { document, location, chrome, sessionStorage, MutationObserver,
   *     timeoutMs, pollIntervalMs, now, setTimeout, clearTimeout }
   */
  async function runAutoSelectSession(options = {}) {
    const doc = options.document || (typeof document !== 'undefined' ? document : null);
    const loc = options.location || (typeof location !== 'undefined' ? location : null);
    const chromeApi = options.chrome || (typeof chrome !== 'undefined' ? chrome : null);
    const storage = chromeApi && chromeApi.storage && chromeApi.storage.local;
    const store = options.sessionStorage || (typeof sessionStorage !== 'undefined' ? sessionStorage : null);
    const now = typeof options.now === 'function' ? options.now : Date.now;
    const schedule = options.setTimeout || setTimeout;
    const cancel = options.clearTimeout || clearTimeout;
    const timeoutMs = Number.isFinite(Number(options.timeoutMs)) ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
    const pollMs = Number.isFinite(Number(options.pollIntervalMs)) ? Number(options.pollIntervalMs) : DEFAULT_POLL_MS;

    if (!doc || !loc || !storage) return { clicked: false, reason: 'unavailable' };
    if (!String(loc.pathname || '').startsWith('/select-session')) return { clicked: false, reason: 'not-select-session' };

    let stored = {};
    try {
      stored = await storage.get({ autoSelectSession: true, autoRefreshOnError: true, enterpriseLastAccount: null });
    } catch {
      return { clicked: false, reason: 'storage-error' };
    }
    if (stored.autoSelectSession === false) return { clicked: false, reason: 'auto-select-disabled' };
    if (stored.autoRefreshOnError === false) return { clicked: false, reason: 'auto-refresh-disabled' };
    if (clickedThisPage) return { clicked: false, reason: 'already-clicked' };

    const url = String(loc.href || loc.pathname || '');
    const attemptState = readAttemptState(store, url, now());
    if (attemptState.attempts.length >= MAX_ATTEMPTS) return { clicked: false, reason: 'attempt-cap' };

    installManualClickTracking(doc, storage);

    let candidates = findAccountCandidates(doc);
    if (!candidates.length) {
      const Observer =
        options.MutationObserver || (typeof MutationObserver === 'function' ? MutationObserver : null);
      const found = await waitForCandidates({ doc, schedule, cancel, timeoutMs, pollMs, Observer });
      candidates = found.candidates;
      if (!candidates.length) return { clicked: false, reason: 'timeout' };
    }

    const remembered =
      stored.enterpriseLastAccount && typeof stored.enterpriseLastAccount === 'object'
        ? stored.enterpriseLastAccount
        : null;
    const chosen = pickAccountCandidate(candidates, remembered);
    if (!chosen) return { clicked: false, reason: 'no-candidate' };

    clickedThisPage = true;
    attemptState.attempts.push(now());
    writeAttemptState(store, attemptState);

    try {
      if (typeof chosen.element.click === 'function') {
        chosen.element.click();
      } else if (typeof chosen.element.dispatchEvent === 'function') {
        chosen.element.dispatchEvent(new Event('click', { bubbles: true }));
      } else {
        return { clicked: false, reason: 'not-clickable' };
      }
    } catch {
      return { clicked: false, reason: 'click-failed' };
    }

    if (!remembered) {
      try {
        await storage.set({ enterpriseLastAccount: chosen.identity });
      } catch {}
    }
    return { clicked: true, account: chosen.identity, element: chosen.element };
  }

  const api = {
    parseAccountIdentity,
    isNonAccountText,
    findAccountCandidates,
    pickAccountCandidate,
    runAutoSelectSession
  };
  if (typeof globalThis !== 'undefined') globalThis.__geminiBridgeSelectSession = api;

  try {
    if (
      typeof document !== 'undefined' &&
      typeof location !== 'undefined' &&
      String(location.pathname || '').startsWith('/select-session')
    ) {
      runAutoSelectSession().catch(() => {});
    }
  } catch {}
})();
