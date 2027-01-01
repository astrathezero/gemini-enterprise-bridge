'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const EXT_DIR = path.join(__dirname, '..', 'chrome-extension');

test('manifest.json includes vertexaisearch.cloud.google permissions and matches', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8'));
  assert.ok(manifest.host_permissions.includes('https://vertexaisearch.cloud.google/*'));
  assert.ok(manifest.host_permissions.includes('https://*.vertexaisearch.cloud.google/*'));
  assert.ok(manifest.content_scripts[0].matches.includes('https://vertexaisearch.cloud.google/*'));
  assert.ok(manifest.content_scripts[0].matches.includes('https://*.vertexaisearch.cloud.google/*'));
});

test('manifest.json registers enterprise-main.js as a MAIN-world script for Enterprise hosts only', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8'));
  assert.ok(fs.existsSync(path.join(EXT_DIR, 'enterprise-main.js')));
  const mainScripts = manifest.content_scripts.filter((s) => s.world === 'MAIN');
  assert.equal(mainScripts.length, 1);
  assert.deepEqual(mainScripts[0].js, ['enterprise-main.js']);
  assert.equal(mainScripts[0].run_at, 'document_idle');
  for (const match of mainScripts[0].matches) {
    assert.match(match, /vertexaisearch\.cloud\.google(?:\.com)?/);
  }
  assert.ok(mainScripts[0].matches.includes('https://vertexaisearch.cloud.google/*'));
  assert.ok(mainScripts[0].matches.includes('https://*.vertexaisearch.cloud.google/*'));
  assert.ok(mainScripts[0].matches.includes('https://vertexaisearch.cloud.google.com/*'));
  assert.ok(mainScripts[0].matches.includes('https://*.vertexaisearch.cloud.google.com/*'));
  assert.equal(mainScripts[0].matches.some((m) => m.includes('gemini.google.com') || m.includes('chatgpt') || m.includes('claude')), false);
});

/* ---------------- background.js harness ---------------- */

function createBackgroundHarness({ stored = {}, existingTabs = [], sendMessageImpl = null } = {}) {
  const code = fs.readFileSync(path.join(EXT_DIR, 'background.js'), 'utf8');
  const storageData = { ...stored };
  const createdTabs = [];
  const updatedTabs = [];
  const reloadedTabs = [];
  const sentTabMessages = [];
  const extensionReloads = [];
  const intervals = new Map();
  let nextIntervalId = 1;
  let runtimeMessageListener = null;
  let tabUpdatedListener = null;
  let tabRemovedListener = null;

  const pickStored = (keys) => {
    const out = {};
    for (const k of keys) if (Object.prototype.hasOwnProperty.call(storageData, k)) out[k] = storageData[k];
    return out;
  };

  const chromeMock = {
    storage: {
      local: {
        get: async (keys) => {
          if (Array.isArray(keys)) return pickStored(keys);
          if (typeof keys === 'string') return pickStored([keys]);
          if (keys && typeof keys === 'object') return { ...keys, ...pickStored(Object.keys(keys)) };
          return { ...storageData };
        },
        set: async (obj) => {
          Object.assign(storageData, obj);
        }
      }
    },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
      onClicked: { addListener: () => {} }
    },
    alarms: {
      get: async () => ({ name: 'bridge-health' }),
      create: () => {},
      onAlarm: { addListener: () => {} }
    },
    runtime: {
      getManifest: () => ({ version: '1.2.0' }),
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onMessage: {
        addListener: (fn) => {
          runtimeMessageListener = fn;
        }
      },
      reload: () => {
        extensionReloads.push({ ...storageData });
      }
    },
    tabs: {
      query: async ({ url }) => {
        const patterns = Array.isArray(url) ? url : [url];
        const isAuthQuery = patterns.some((u) =>
          /accounts\.google\.com|auth\.cloud\.google|aipass\.go\.th|login\.microsoftonline\.com|auth0\.com/.test(String(u))
        );
        if (isAuthQuery) {
          return existingTabs
            .filter((t) => {
              let host = '';
              try {
                host = new URL(String(t.url || '')).hostname.toLowerCase();
              } catch {
                return false;
              }
              return (
                host === 'accounts.google.com' ||
                host.endsWith('.accounts.google.com') ||
                host === 'auth.cloud.google' ||
                host.endsWith('.auth.cloud.google') ||
                host === 'aipass.go.th' ||
                host.endsWith('.aipass.go.th') ||
                host === 'login.microsoftonline.com' ||
                host.endsWith('.login.microsoftonline.com') ||
                host === 'auth0.com' ||
                host.endsWith('.auth0.com')
              );
            })
            .map((t) => ({ ...t }));
        }
        if (patterns.some((u) => String(u).includes('vertexaisearch'))) {
          return existingTabs.map((t) => ({ ...t }));
        }
        return [{ id: 1, windowId: 10 }];
      },
      create: async (opts) => {
        createdTabs.push(opts);
        return { id: 99, ...opts };
      },
      update: async (id, opts) => {
        updatedTabs.push({ id, opts });
      },
      reload: async (tabId) => {
        reloadedTabs.push(tabId);
      },
      sendMessage: async (tabId, message) => {
        sentTabMessages.push({ tabId, message });
        if (sendMessageImpl) return sendMessageImpl(tabId, message);
        return { ok: true, pong: true };
      },
      onUpdated: {
        addListener: (fn) => {
          tabUpdatedListener = fn;
        }
      },
      onRemoved: {
        addListener: (fn) => {
          tabRemovedListener = fn;
        }
      }
    },
    windows: {
      update: async () => {}
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: async () => {}
    }
  };

  const ctx = {
    chrome: chromeMock,
    fetch: async () => {
      throw new Error('offline');
    },
    WebSocket: class {
      close() {}
    },
    setTimeout,
    clearTimeout,
    setInterval: (cb, ms) => {
      const id = nextIntervalId++;
      intervals.set(id, { cb, ms });
      return id;
    },
    clearInterval: (id) => {
      intervals.delete(id);
    },
    console: { log: () => {}, warn: () => {}, error: () => {} },
    Date,
    Math,
    JSON,
    URL,
    Object,
    Array,
    String,
    Error
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx);

  return {
    ctx,
    storageData,
    createdTabs,
    updatedTabs,
    reloadedTabs,
    sentTabMessages,
    extensionReloads,
    fireIntervals: (ms) => {
      for (const entry of [...intervals.values()]) {
        if (entry.ms === ms) entry.cb();
      }
    },
    intervalCount: (ms) => [...intervals.values()].filter((entry) => entry.ms === ms).length,
    notifyTabRemoved: (tabId) => tabRemovedListener && tabRemovedListener(tabId),
    sendRuntimeMessage: (message, sender) =>
      new Promise((resolve) => {
        runtimeMessageListener(message, sender || { tab: { id: 7, url: 'https://vertexaisearch.cloud.google/us/home/cid/enterprise-123' } }, resolve);
      }),
    notifyTabUpdated: (tab) => tabUpdatedListener && tabUpdatedListener(tab.id, { url: tab.url }, tab)
  };
}

test('background.js falls back to the Enterprise root when no home URL is stored', async () => {
  const h = createBackgroundHarness();
  const res = await h.ctx.openOrFocusWebchat('Gemini Enterprise');
  assert.equal(res.opened, true);
  assert.equal(h.createdTabs[0].url, 'https://vertexaisearch.cloud.google/');
  assert.equal(h.updatedTabs.length, 0);
});

test('background.js stores the reported Enterprise home URL (query/session stripped) and opens it', async () => {
  const h = createBackgroundHarness();
  const reply = await h.sendRuntimeMessage({
    type: 'ENTERPRISE_HOME_URL',
    platform: 'Gemini Enterprise',
    url: 'https://vertexaisearch.cloud.google/us/home/cid/xyz-789/r/session/s1?foo=bar#frag'
  });
  assert.equal(reply.ok, true);
  assert.equal(reply.url, 'https://vertexaisearch.cloud.google/us/home/cid/xyz-789');
  assert.equal(h.storageData.enterpriseHomeUrl, 'https://vertexaisearch.cloud.google/us/home/cid/xyz-789');

  const res = await h.ctx.openOrFocusWebchat('Gemini Enterprise');
  assert.equal(res.opened, true);
  assert.equal(h.createdTabs[0].url, 'https://vertexaisearch.cloud.google/us/home/cid/xyz-789');
});

test('background.js reloads itself for changed files only while no webchat tab is in use', async () => {
  let state = { ok: true, busy: true };
  const h = createBackgroundHarness({
    existingTabs: [{ id: 5, url: 'https://vertexaisearch.cloud.google/us/home/cid/x' }],
    sendMessageImpl: async () => state
  });
  const ask = () => h.ctx.handleCommand({ type: 'RELOAD_EXTENSION', build: 'new', whenIdle: true });
  await ask();
  state = { ok: true, busy: false, hasUnsentInput: true };
  await ask();
  assert.equal(h.extensionReloads.length, 0);
  state = { ok: true, busy: false, hasUnsentInput: false };
  await ask();
  assert.equal(h.extensionReloads.length, 1);
  assert.equal(h.extensionReloads[0].build, 'new', 'stored first, so the bridge does not ask again');

  // The next start of the extension: it came back, and the tabs get the new page script.
  const next = createBackgroundHarness({
    stored: { ...h.extensionReloads[0] },
    existingTabs: [{ id: 5, url: 'https://vertexaisearch.cloud.google/us/home/cid/x' }]
  });
  await waitFor(() => next.reloadedTabs.length);
  assert.deepEqual([next.storageData.reloadWorks, next.storageData.pendingTabReload], [true, false]);
});

test('background.js ignores home URL reports from other hosts', async () => {
  const h = createBackgroundHarness();
  const reply = await h.sendRuntimeMessage(
    { type: 'ENTERPRISE_HOME_URL', platform: 'Gemini Enterprise', url: 'https://example.com/us/home/cid/nope' },
    { tab: { id: 3, url: 'https://example.com/' } }
  );
  assert.equal(reply.ok, false);
  assert.equal(h.storageData.enterpriseHomeUrl, undefined);
});

test('background.js moves an existing root (404) Enterprise tab to the stored home URL', async () => {
  const stored = 'https://vertexaisearch.cloud.google/us/home/cid/abc-123';
  const h = createBackgroundHarness({
    stored: { enterpriseHomeUrl: stored },
    existingTabs: [{ id: 7, windowId: 3, url: 'https://vertexaisearch.cloud.google/' }]
  });
  const res = await h.ctx.openOrFocusWebchat('Gemini Enterprise');
  assert.equal(res.opened, false);
  assert.equal(h.createdTabs.length, 0);
  assert.equal(h.updatedTabs.length, 1);
  assert.equal(h.updatedTabs[0].id, 7);
  assert.equal(h.updatedTabs[0].opts.url, stored);
  assert.equal(h.updatedTabs[0].opts.active, true);
});

test('background.js does not hijack an Enterprise tab already on a conversation', async () => {
  const h = createBackgroundHarness({
    stored: { enterpriseHomeUrl: 'https://vertexaisearch.cloud.google/us/home/cid/abc-123' },
    existingTabs: [{ id: 7, windowId: 3, url: 'https://vertexaisearch.cloud.google/us/home/cid/other-999/r/session/s9' }]
  });
  const res = await h.ctx.openOrFocusWebchat('Gemini Enterprise');
  assert.equal(res.opened, false);
  assert.equal(h.updatedTabs.length, 1);
  assert.equal(h.updatedTabs[0].id, 7);
  assert.equal(h.updatedTabs[0].opts.active, true);
  assert.equal(h.updatedTabs[0].opts.url, undefined);
});

test('background.js protectWebchatTabs sets autoDiscardable:false and skips tabs already protected', async () => {
  const h = createBackgroundHarness({
    existingTabs: [
      { id: 11, windowId: 1, url: 'https://vertexaisearch.cloud.google/us/home/cid/abc-123', autoDiscardable: true },
      { id: 12, windowId: 1, url: 'https://gemini.google.com/app', autoDiscardable: false },
      { id: 13, windowId: 1, url: 'https://vertexaisearch.cloud.google/us/home/cid/other-456' }
    ]
  });

  await h.ctx.protectWebchatTabs();

  assert.equal(h.updatedTabs.length, 2);
  assert.deepEqual(
    h.updatedTabs.map((u) => u.id),
    [11, 13]
  );
  for (const update of h.updatedTabs) {
    assert.equal(update.opts.autoDiscardable, false);
  }
});

test('background.js recoverStaleWebchatTabs reloads a discarded tab when disconnected', async () => {
  const h = createBackgroundHarness({
    existingTabs: [
      { id: 21, windowId: 1, url: 'https://vertexaisearch.cloud.google/us/home/cid/abc-123', discarded: true, autoDiscardable: true }
    ]
  });

  assert.equal(await h.ctx.recoverStaleWebchatTabs({ connected: true }), 0);
  assert.deepEqual(h.reloadedTabs, []);

  const recovered = await h.ctx.recoverStaleWebchatTabs({ connected: false });
  assert.equal(recovered, 1);
  assert.deepEqual(h.reloadedTabs, [21]);
  assert.ok(h.storageData.lastRecoverAt > 0);
});

test('background.js recoverStaleWebchatTabs reloads an unresponsive tab (BRIDGE_PING rejects)', async () => {
  const h = createBackgroundHarness({
    existingTabs: [
      { id: 22, windowId: 1, url: 'https://vertexaisearch.cloud.google/us/home/cid/abc-123', discarded: false }
    ],
    sendMessageImpl: async (tabId, message) => {
      if (message && message.type === 'BRIDGE_PING') throw new Error('no receiver');
      return { ok: true, pong: true };
    }
  });

  const recovered = await h.ctx.recoverStaleWebchatTabs({ connected: false });
  assert.equal(recovered, 1);
  assert.deepEqual(h.reloadedTabs, [22]);
});

test('background.js recoverStaleWebchatTabs skips healthy responsive and loading tabs', async () => {
  const h = createBackgroundHarness({
    existingTabs: [
      { id: 23, windowId: 1, url: 'https://vertexaisearch.cloud.google/us/home/cid/abc-123', status: 'complete' },
      { id: 24, windowId: 1, url: 'https://vertexaisearch.cloud.google/us/home/cid/abc-123', status: 'loading', discarded: true }
    ]
  });

  const recovered = await h.ctx.recoverStaleWebchatTabs({ connected: false });
  assert.equal(recovered, 0);
  assert.deepEqual(h.reloadedTabs, []);
  assert.equal(h.storageData.lastRecoverAt, undefined);
});

test('background.js recoverStaleWebchatTabs enforces RECOVER_COOLDOWN_MS', async () => {
  const h = createBackgroundHarness({
    existingTabs: [
      { id: 25, windowId: 1, url: 'https://vertexaisearch.cloud.google/us/home/cid/abc-123', discarded: true }
    ]
  });

  assert.equal(await h.ctx.recoverStaleWebchatTabs({ connected: false }), 1);
  assert.deepEqual(h.reloadedTabs, [25]);

  // A second attempt inside the cooldown does not reload again.
  assert.equal(await h.ctx.recoverStaleWebchatTabs({ connected: false }), 0);
  assert.deepEqual(h.reloadedTabs, [25]);
});

test('background.js recoverStaleWebchatTabs navigates a crashed bare-root Enterprise tab to the stored home URL', async () => {
  const storedHome = 'https://vertexaisearch.cloud.google/us/home/cid/abc-123';
  const h = createBackgroundHarness({
    stored: { enterpriseHomeUrl: storedHome },
    existingTabs: [{ id: 31, windowId: 3, url: 'https://vertexaisearch.cloud.google/', discarded: true }]
  });

  const recovered = await h.ctx.recoverStaleWebchatTabs({ connected: false });
  assert.equal(recovered, 1);
  assert.deepEqual(h.reloadedTabs, []);
  assert.equal(h.updatedTabs.length, 1);
  assert.equal(h.updatedTabs[0].id, 31);
  assert.equal(h.updatedTabs[0].opts.url, storedHome);
  assert.equal(h.updatedTabs[0].opts.autoDiscardable, false);
});

test('background.js isAuthRedirectUrl treats aipass.go.th as an auth/portal URL', () => {
  const h = createBackgroundHarness();
  assert.equal(h.ctx.isAuthRedirectUrl('https://aipass.go.th/'), true);
  assert.equal(h.ctx.isAuthRedirectUrl('https://login.aipass.go.th/'), true);
  assert.equal(h.ctx.isAuthRedirectUrl('https://vertexaisearch.cloud.google/us/home/cid/abc-123'), false);
});

test('manifest.json requests the tabs permission (title/auth-tab inspection) without changing host or script matches', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8'));
  assert.ok(manifest.permissions.includes('tabs'));
  assert.ok(manifest.host_permissions.includes('https://de.aipass.net/*'));
  assert.ok(manifest.content_scripts[0].matches.includes('https://de.aipass.net/*'));
});

test('background.js isErrorOrConfirmTitle covers sign-in confirmation and HTTP/browser error titles; isAuthRedirectUrl covers auth.cloud.google', () => {
  const h = createBackgroundHarness();
  for (const title of [
    'Sign-in confirmation',
    'Confirm sign-in',
    'ยืนยันการลงชื่อเข้าใช้',
    'Error 405',
    'Error 400',
    'Error 503',
    '405 Method Not Allowed',
    '502 Bad Gateway',
    '503 Service Unavailable',
    '504 Gateway Time-out',
    "That's an error",
    'That’s an error',
    'Aw, Snap!',
    'This site can’t be reached',
    'This page isn’t working',
    'หน้าเว็บนี้ไม่ทำงาน',
    'ไม่สามารถเข้าถึงเว็บไซต์นี้'
  ]) {
    assert.equal(h.ctx.isErrorOrConfirmTitle(title), true, title);
  }
  for (const title of ['', 'Gemini Enterprise - Home', 'ChatGPT', '404 Nothing here']) {
    assert.equal(h.ctx.isErrorOrConfirmTitle(title), false, title || '(empty)');
  }
  assert.equal(h.ctx.isAuthRedirectUrl('https://auth.cloud.google/oauth2/v2/auth'), true);
  assert.equal(h.ctx.isAuthRedirectUrl('https://login.auth.cloud.google/'), true);
});

function errorPing(tab, overrides = {}) {
  return {
    ok: true,
    pong: true,
    platform: 'Gemini Enterprise',
    ready: false,
    hasInputBox: false,
    busy: false,
    hasUnsentInput: false,
    pageError: 'http_error',
    title: tab.title || '',
    url: tab.url,
    lastActivityAt: Date.now(),
    ...overrides
  };
}

for (const [label, title, pageError] of [
  ['Error 405', 'Error 405', 'http_error'],
  ['Sign-in confirmation', 'Sign-in confirmation', 'sign_in_confirmation']
]) {
  test(`background.js recoverErrorAndConfirmTabs navigates a ${label} tab back to its last good Enterprise URL`, async () => {
    const home = 'https://vertexaisearch.cloud.google/us/home/cid/abc-123';
    const tab = { id: 7, windowId: 1, url: `${home}/r/session/s1?x=1`, title, status: 'complete' };
    const h = createBackgroundHarness({
      stored: {
        enterpriseHomeUrl: home,
        tabHealthState: { 7: { platform: 'Gemini Enterprise', lastGoodUrl: home, consecutiveRecovers: 0 } }
      },
      existingTabs: [tab],
      sendMessageImpl: async () => errorPing(tab, { pageError })
    });

    const recovered = await h.ctx.recoverErrorAndConfirmTabs({
      connected: true,
      tabs: [{ tabId: 7, platform: 'Gemini Enterprise', ready: false, pageError, title }]
    });

    assert.equal(recovered, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(h.updatedTabs)), [{ id: 7, opts: { url: home, autoDiscardable: false } }]);
    assert.deepEqual(h.reloadedTabs, []);
    assert.equal(h.storageData.tabHealthState['7'].consecutiveRecovers, 1);
    assert.equal(h.storageData.tabHealthState['7'].lastGoodUrl, home);
  });
}

test('background.js recoverErrorAndConfirmTabs moves a no_access tab to the remembered home of another app id, and leaves it alone when the remembered home has the same app id', async () => {
  const deniedHome = 'https://vertexaisearch.cloud.google/us/home/cid/denied-789';
  const rememberedHome = 'https://vertexaisearch.cloud.google/us/home/cid/other-456';
  const lastGoodHome = 'https://vertexaisearch.cloud.google/us/home/cid/last-good-111';
  const tab = { id: 7, windowId: 1, url: deniedHome, title: 'Gemini Enterprise', status: 'complete' };

  // Remembered home (different app id) wins over lastGoodUrl.
  const moves = createBackgroundHarness({
    stored: {
      enterpriseHomeUrl: rememberedHome,
      tabHealthState: { 7: { platform: 'Gemini Enterprise', lastGoodUrl: lastGoodHome, consecutiveRecovers: 0 } }
    },
    existingTabs: [tab],
    sendMessageImpl: async () => errorPing(tab, { pageError: 'no_access' })
  });
  assert.equal(
    await moves.ctx.recoverErrorAndConfirmTabs({
      connected: true,
      tabs: [{ tabId: 7, platform: 'Gemini Enterprise', ready: false, pageError: 'no_access' }]
    }),
    1
  );
  assert.deepEqual(JSON.parse(JSON.stringify(moves.updatedTabs)), [
    { id: 7, opts: { url: rememberedHome, autoDiscardable: false } }
  ]);
  assert.deepEqual(moves.reloadedTabs, []);
  assert.equal(moves.storageData.tabHealthState['7'].consecutiveRecovers, 1);

  // Remembered home has the same app id as the denied page, and lastGoodUrl
  // is that same page too: leave the tab alone, no navigation, no reload,
  // and no recovery counted.
  const leaves = createBackgroundHarness({
    stored: {
      enterpriseHomeUrl: deniedHome,
      tabHealthState: { 7: { platform: 'Gemini Enterprise', lastGoodUrl: deniedHome, consecutiveRecovers: 0 } }
    },
    existingTabs: [tab],
    sendMessageImpl: async () => errorPing(tab, { pageError: 'no_access' })
  });
  assert.equal(
    await leaves.ctx.recoverErrorAndConfirmTabs({
      connected: true,
      tabs: [{ tabId: 7, platform: 'Gemini Enterprise', ready: false, pageError: 'no_access' }]
    }),
    0
  );
  assert.deepEqual(leaves.updatedTabs, []);
  assert.deepEqual(leaves.reloadedTabs, []);
  assert.equal(leaves.storageData.tabHealthState['7'].consecutiveRecovers, 0);
});

test('background.js recoverErrorAndConfirmTabs skips a tab with a usable input box (normal form/chat page)', async () => {
  const tab = {
    id: 7,
    windowId: 1,
    url: 'https://vertexaisearch.cloud.google/us/home/cid/abc-123',
    title: 'Error 405',
    status: 'complete'
  };
  const h = createBackgroundHarness({
    existingTabs: [tab],
    sendMessageImpl: async () => errorPing(tab, { ready: true, hasInputBox: true, pageError: null })
  });

  assert.equal(await h.ctx.recoverErrorAndConfirmTabs({ connected: true }), 0);
  assert.deepEqual(h.updatedTabs, []);
  assert.deepEqual(h.reloadedTabs, []);
});

test('background.js recoverErrorAndConfirmTabs skips busy tabs (ping.busy and server inFlight)', async () => {
  const tab = {
    id: 7,
    windowId: 1,
    url: 'https://vertexaisearch.cloud.google/us/home/cid/abc-123',
    title: 'Error 405',
    status: 'complete'
  };
  const pingBusy = createBackgroundHarness({
    existingTabs: [tab],
    sendMessageImpl: async () => errorPing(tab, { busy: true })
  });
  assert.equal(await pingBusy.ctx.recoverErrorAndConfirmTabs({ connected: true }), 0);
  assert.deepEqual(pingBusy.updatedTabs, []);

  const serverBusy = createBackgroundHarness({
    existingTabs: [tab],
    sendMessageImpl: async () => errorPing(tab)
  });
  assert.equal(
    await serverBusy.ctx.recoverErrorAndConfirmTabs({ connected: true, tabs: [{ tabId: 7, inFlight: true, busy: false }] }),
    0
  );
  assert.deepEqual(serverBusy.updatedTabs, []);
});

test('background.js recoverErrorAndConfirmTabs backs off exponentially and resets consecutiveRecovers when healthy', async () => {
  const home = 'https://vertexaisearch.cloud.google/us/home/cid/abc-123';
  const resolvedHome = 'https://vertexaisearch.cloud.google/us/home/cid/resolved-999';
  const tab = { id: 7, windowId: 1, url: home, title: 'Error 405', status: 'complete' };

  // consecutiveRecovers=1 doubles the 60s cooldown to 120s: 70s ago is too soon.
  const tooSoon = createBackgroundHarness({
    stored: {
      enterpriseHomeUrl: resolvedHome,
      tabHealthState: {
        7: { platform: 'Gemini Enterprise', lastGoodUrl: home, consecutiveRecovers: 1, lastRecoverAt: Date.now() - 70000 }
      }
    },
    existingTabs: [tab],
    sendMessageImpl: async () => errorPing(tab)
  });
  assert.equal(await tooSoon.ctx.recoverErrorAndConfirmTabs({ connected: true }), 0);
  assert.deepEqual(tooSoon.updatedTabs, []);

  // 130s ago clears the doubled cooldown, and a repeat failure resolves the
  // platform URL (stored Enterprise home) instead of the older lastGoodUrl.
  const readyNow = createBackgroundHarness({
    stored: {
      enterpriseHomeUrl: resolvedHome,
      tabHealthState: {
        7: { platform: 'Gemini Enterprise', lastGoodUrl: home, consecutiveRecovers: 1, lastRecoverAt: Date.now() - 130000 }
      }
    },
    existingTabs: [tab],
    sendMessageImpl: async () => errorPing(tab)
  });
  assert.equal(await readyNow.ctx.recoverErrorAndConfirmTabs({ connected: true }), 1);
  assert.deepEqual(JSON.parse(JSON.stringify(readyNow.updatedTabs)), [{ id: 7, opts: { url: resolvedHome, autoDiscardable: false } }]);
  assert.equal(readyNow.storageData.tabHealthState['7'].consecutiveRecovers, 2);

  // A healthy tab (usable input, no error) resets the counter.
  const healthy = createBackgroundHarness({
    stored: { tabHealthState: { 7: { platform: 'Gemini Enterprise', lastGoodUrl: home, consecutiveRecovers: 2 } } },
    existingTabs: [{ ...tab, title: 'Gemini Enterprise' }],
    sendMessageImpl: async () =>
      errorPing(tab, { ready: true, hasInputBox: true, pageError: null, title: 'Gemini Enterprise' })
  });
  assert.equal(await healthy.ctx.recoverErrorAndConfirmTabs({ connected: true }), 0);
  assert.equal(healthy.storageData.tabHealthState['7'].consecutiveRecovers, 0);
});

test('background.js recoverErrorAndConfirmTabs navigates a tracked auth.cloud.google tab back to the Enterprise home URL (and waits 45s when alone)', async () => {
  const home = 'https://vertexaisearch.cloud.google/us/home/cid/abc-123';
  const fresh = createBackgroundHarness({
    stored: {
      enterpriseHomeUrl: home,
      tabHealthState: { 9: { platform: 'Gemini Enterprise', lastGoodUrl: home, firstSeenAt: Date.now() } }
    },
    existingTabs: [
      {
        id: 9,
        windowId: 1,
        url: 'https://auth.cloud.google/oauth2/v2/auth?continue=https%3A%2F%2Fvertexaisearch.cloud.google%2Fus%2Fhome%2Fcid%2Fabc-123',
        title: 'Sign-in confirmation',
        status: 'complete'
      }
    ]
  });
  assert.equal(await fresh.ctx.recoverErrorAndConfirmTabs({ connected: true }), 1);
  assert.deepEqual(JSON.parse(JSON.stringify(fresh.updatedTabs)), [{ id: 9, opts: { url: home, autoDiscardable: false } }]);

  // With no error title/pageError, an auth tab recovers only after persisting >= 45s.
  const authTab = {
    id: 9,
    windowId: 1,
    url: 'https://auth.cloud.google/oauth2/v2/auth?continue=https%3A%2F%2Fvertexaisearch.cloud.google%2Fus%2Fhome%2Fcid%2Fabc-123',
    title: '',
    status: 'complete'
  };
  const justArrived = createBackgroundHarness({
    stored: {
      enterpriseHomeUrl: home,
      tabHealthState: { 9: { platform: 'Gemini Enterprise', lastGoodUrl: home, authSince: Date.now() } }
    },
    existingTabs: [authTab]
  });
  assert.equal(await justArrived.ctx.recoverErrorAndConfirmTabs({ connected: true }), 0);
  assert.deepEqual(justArrived.updatedTabs, []);

  const persisted = createBackgroundHarness({
    stored: {
      enterpriseHomeUrl: home,
      tabHealthState: { 9: { platform: 'Gemini Enterprise', lastGoodUrl: home, authSince: Date.now() - 50000 } }
    },
    existingTabs: [authTab]
  });
  assert.equal(await persisted.ctx.recoverErrorAndConfirmTabs({ connected: true }), 1);
  assert.deepEqual(JSON.parse(JSON.stringify(persisted.updatedTabs)), [{ id: 9, opts: { url: home, autoDiscardable: false } }]);
});

test('background.js recoverStaleWebchatTabs stays backward-compatible, then recovers tabs missing from a multi-tab status', async () => {
  const h = createBackgroundHarness({
    existingTabs: [
      { id: 7, windowId: 1, url: 'https://vertexaisearch.cloud.google/us/home/cid/abc-123', status: 'complete' },
      { id: 8, windowId: 1, url: 'https://claude.ai/new', status: 'complete' }
    ]
  });

  // Legacy single-tab connected status: no recovery (old behaviour).
  assert.equal(await h.ctx.recoverStaleWebchatTabs({ connected: true }), 0);
  assert.deepEqual(h.reloadedTabs, []);

  // Multi-tab status: tab 7 is present, tab 8 is missing from the server list.
  const recovered = await h.ctx.recoverStaleWebchatTabs({
    connected: true,
    tabs: [{ tabId: 7, platform: 'Gemini Enterprise', ready: true }]
  });
  assert.equal(recovered, 1);
  assert.deepEqual(h.reloadedTabs, [8]);
});

test('background.js refreshIdleWebchatTabs reloads only past the idle threshold and staggers one tab per minute', async () => {
  const now = Date.now();
  const mkTab = (id) => ({
    id,
    windowId: 1,
    url: `https://vertexaisearch.cloud.google/us/home/cid/ent-${id}`,
    title: 'Gemini Enterprise',
    status: 'complete'
  });
  const idlePingFor = (tab) => ({
    ok: true,
    pong: true,
    platform: 'Gemini Enterprise',
    ready: true,
    hasInputBox: true,
    busy: false,
    hasUnsentInput: false,
    pageError: null,
    title: tab.title,
    url: tab.url,
    lastActivityAt: now - 31 * 60000
  });

  // Below threshold: no reload.
  const below2 = createBackgroundHarness({
    stored: { idleRefreshMinutes: 30 },
    existingTabs: [mkTab(7)],
    sendMessageImpl: async (tabId) => ({ ...idlePingFor(mkTab(tabId)), lastActivityAt: Date.now() - 10000 })
  });
  assert.equal(await below2.ctx.refreshIdleWebchatTabs({ connected: true, tabs: [{ tabId: 7 }] }), 0);
  assert.deepEqual(below2.reloadedTabs, []);
  assert.ok(below2.storageData.tabHealthState['7'].firstSeenAt > 0);

  // Past threshold, two idle tabs: only the first reloads, the next call in
  // the same 60s stagger window reloads nothing.
  const h = createBackgroundHarness({
    stored: { idleRefreshMinutes: 30 },
    existingTabs: [mkTab(7), mkTab(8)],
    sendMessageImpl: async (tabId) => idlePingFor(mkTab(tabId))
  });
  assert.equal(await h.ctx.refreshIdleWebchatTabs({ connected: true, tabs: [{ tabId: 7 }, { tabId: 8 }] }), 1);
  assert.deepEqual(h.reloadedTabs, [7]);
  assert.equal(await h.ctx.refreshIdleWebchatTabs({ connected: true, tabs: [{ tabId: 7 }, { tabId: 8 }] }), 0);
  assert.deepEqual(h.reloadedTabs, [7]);
});

test('background.js refreshIdleWebchatTabs seeds firstSeenAt for unknown-age tabs and skips busy / unsent-input tabs', async () => {
  const now = Date.now();
  const mkTab = (id) => ({
    id,
    windowId: 1,
    url: `https://vertexaisearch.cloud.google/us/home/cid/ent-${id}`,
    title: 'Gemini Enterprise',
    status: 'complete'
  });
  const basePing = (tab, overrides = {}) => ({
    ok: true,
    pong: true,
    platform: 'Gemini Enterprise',
    ready: true,
    hasInputBox: true,
    busy: false,
    hasUnsentInput: false,
    pageError: null,
    title: tab.title,
    url: tab.url,
    lastActivityAt: now - 60 * 60000,
    ...overrides
  });

  // Unknown age: no lastActivityAt anywhere -> seed firstSeenAt, no early reload.
  const unknown = createBackgroundHarness({
    existingTabs: [mkTab(7)],
    sendMessageImpl: async (tabId) => {
      const ping = basePing(mkTab(tabId));
      delete ping.lastActivityAt;
      return ping;
    }
  });
  assert.equal(await unknown.ctx.refreshIdleWebchatTabs({ connected: true, tabs: [{ tabId: 7 }] }), 0);
  assert.deepEqual(unknown.reloadedTabs, []);
  assert.ok(unknown.storageData.tabHealthState['7'].firstSeenAt > 0);

  // Busy (server), busy (ping), and unsent-input tabs are skipped; the healthy idle one reloads.
  const h = createBackgroundHarness({
    existingTabs: [mkTab(1), mkTab(2), mkTab(3), mkTab(4)],
    sendMessageImpl: async (tabId) => {
      const tab = mkTab(tabId);
      if (tabId === 2) return basePing(tab, { busy: true });
      if (tabId === 3) return basePing(tab, { hasUnsentInput: true });
      return basePing(tab);
    }
  });
  const status = {
    connected: true,
    tabs: [{ tabId: 1, busy: true }, { tabId: 2 }, { tabId: 3 }, { tabId: 4 }]
  };
  assert.equal(await h.ctx.refreshIdleWebchatTabs(status), 1);
  assert.deepEqual(h.reloadedTabs, [4]);
});

test('background.js schedules a debounced recovery on BRIDGE_PAGE_ERROR and prunes tabHealthState on tab close', async () => {
  const home = 'https://vertexaisearch.cloud.google/us/home/cid/abc-123';
  const tab = { id: 7, windowId: 1, url: home, title: 'Error 405', status: 'complete' };
  const h = createBackgroundHarness({
    stored: { tabHealthState: { 7: { platform: 'Gemini Enterprise', lastGoodUrl: home }, 8: { platform: 'Claude' } } },
    existingTabs: [tab],
    sendMessageImpl: async () => errorPing(tab)
  });

  await h.sendRuntimeMessage({ type: 'BRIDGE_PAGE_ERROR', platform: 'Gemini Enterprise', pageError: 'http_error', title: 'Error 405', url: home }, { tab: { id: 7, url: home } });
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.deepEqual(JSON.parse(JSON.stringify(h.updatedTabs)), [{ id: 7, opts: { url: home, autoDiscardable: false } }]);

  h.notifyTabRemoved(7);
  await waitFor(() => !h.storageData.tabHealthState || !h.storageData.tabHealthState['7']);
  assert.equal(h.storageData.tabHealthState['8'].platform, 'Claude');
});

test('background.js onUpdated protects de.aipass.net tabs and records healthy tab health', async () => {
  const h = createBackgroundHarness();
  h.notifyTabUpdated({ id: 11, windowId: 1, url: 'https://de.aipass.net/chat?session=x', title: 'AI Pass', autoDiscardable: true });
  await waitFor(() => h.storageData.tabHealthState && h.storageData.tabHealthState['11']);
  assert.deepEqual(JSON.parse(JSON.stringify(h.updatedTabs)), [{ id: 11, opts: { autoDiscardable: false } }]);
  assert.equal(h.storageData.tabHealthState['11'].platform, 'AI Pass');
  assert.equal(h.storageData.tabHealthState['11'].lastGoodUrl, 'https://de.aipass.net/chat');
});

test('background.js onUpdated alone no longer stores enterpriseHomeUrl', async () => {
  const h = createBackgroundHarness();
  h.notifyTabUpdated({
    id: 11,
    windowId: 1,
    url: 'https://vertexaisearch.cloud.google/us/home/cid/abc-123',
    title: 'Gemini Enterprise',
    autoDiscardable: true
  });
  // Wait until the listener's async health recording has run.
  await waitFor(() => h.storageData.tabHealthState && h.storageData.tabHealthState['11']);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(h.storageData.enterpriseHomeUrl, undefined);
});

test('background.js relays BRIDGE_TICK every 500ms while a prompt is in flight, and stops on finish/close', async () => {
  const h = createBackgroundHarness();
  const sender = (id) => ({ tab: { id, url: 'https://vertexaisearch.cloud.google/us/home/cid/abc-123' } });

  let reply = await h.sendRuntimeMessage({ type: 'BRIDGE_PROMPT_START' }, sender(42));
  assert.equal(reply.ok, true);
  assert.equal(h.intervalCount(500), 1, 'one 500ms tick timer for the in-flight tab');
  h.fireIntervals(500);
  h.fireIntervals(500);
  assert.deepEqual(JSON.parse(JSON.stringify(h.sentTabMessages)), [
    { tabId: 42, message: { type: 'BRIDGE_TICK' } },
    { tabId: 42, message: { type: 'BRIDGE_TICK' } }
  ]);

  // A second start for the same tab does not double the relay.
  await h.sendRuntimeMessage({ type: 'BRIDGE_PROMPT_START' }, sender(42));
  assert.equal(h.intervalCount(500), 1);

  // Finish stops it.
  reply = await h.sendRuntimeMessage({ type: 'BRIDGE_PROMPT_FINISH' }, sender(42));
  assert.equal(reply.ok, true);
  assert.equal(h.intervalCount(500), 0);
  h.fireIntervals(500);
  assert.equal(h.sentTabMessages.length, 2);

  // Closing the tab stops it too, without affecting other tabs' relays.
  await h.sendRuntimeMessage({ type: 'BRIDGE_PROMPT_START' }, sender(7));
  await h.sendRuntimeMessage({ type: 'BRIDGE_PROMPT_START' }, sender(9));
  assert.equal(h.intervalCount(500), 2);
  h.notifyTabRemoved(7);
  assert.equal(h.intervalCount(500), 1);
  h.fireIntervals(500);
  assert.equal(h.sentTabMessages[h.sentTabMessages.length - 1].tabId, 9);
});

test('tool protocol states the listed tools ARE connected through the harness', () => {
  const { toolProtocol, buildDeltaPrompt } = require('../lib/prompt');
  const tools = [
    {
      type: 'function',
      function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }
    }
  ];
  const text = toolProtocol(tools);
  assert.match(text, /ARE connected and available through the harness/);
  assert.match(text, /even if your own environment reports otherwise/);
  assert.match(text, /tool_call block rather than using your own built-in tools/);

  const delta = buildDeltaPrompt([{ role: 'user', content: 'hi' }], { tools });
  assert.match(delta, /ARE connected through the harness even if your environment says otherwise/);
});

/**
 * Tiny DOM + Shadow DOM test harness for verifying content.js against a
 * vertexaisearch.cloud.google-style shadow-DOM component tree.
 */
function createEnterpriseDomHarness() {
  const allElements = [];

  class NodeBase {
    constructor(nodeType) {
      this.nodeType = nodeType;
      this.childNodes = [];
      this.parentNode = null;
      this.parentElement = null;
      this._rootNode = null;
      this._listeners = {};
    }
    appendChild(child) {
      child.parentNode = this;
      child.parentElement = this.nodeType === 1 ? this : null;
      child._rootNode = this._rootNode || (this.nodeType === 11 ? this : null);
      this.childNodes.push(child);
      return child;
    }
    addEventListener(type, fn) {
      (this._listeners[type] = this._listeners[type] || []).push(fn);
    }
    dispatchEvent(evt) {
      evt.target = evt.target || this;
      for (const fn of this._listeners[evt.type] || []) fn(evt);
      return true;
    }
    getRootNode() {
      return this._rootNode || doc;
    }
  }

  class Element extends NodeBase {
    constructor(tagName, attrs = {}) {
      super(1);
      this.tagName = tagName.toUpperCase();
      this.attrs = { ...attrs };
      this.style = {};
      this.disabled = Boolean(attrs.disabled);
      this._value = '';
      this.shadowRoot = null;
      this.rect = { left: 10, top: 10, width: 120, height: 36 };
      allElements.push(this);
    }
    get id() {
      return this.attrs.id || '';
    }
    set id(v) {
      this.attrs.id = v;
    }
    get className() {
      return this.attrs.class || '';
    }
    set className(v) {
      this.attrs.class = v;
    }
    get value() {
      return this._value;
    }
    set value(v) {
      this._value = String(v);
    }
    get textContent() {
      return this.childNodes.map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join('');
    }
    set textContent(v) {
      this.childNodes = v ? [{ nodeType: 3, nodeValue: String(v), parentNode: this }] : [];
    }
    get innerText() {
      return this.textContent;
    }
    get outerHTML() {
      return `<${this.tagName.toLowerCase()}></${this.tagName.toLowerCase()}>`;
    }
    get innerHTML() {
      return '';
    }
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? String(this.attrs[name]) : null;
    }
    setAttribute(name, val) {
      this.attrs[name] = String(val);
    }
    hasAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name);
    }
    getBoundingClientRect() {
      return this.rect;
    }
    focus() {}
    click() {
      this.dispatchEvent({ type: 'click', bubbles: true });
    }
    remove() {}
    attachShadow() {
      const sr = new ShadowRoot(this);
      this.shadowRoot = sr;
      return sr;
    }
    querySelectorAll(selector) {
      return matchSelector(this, selector);
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  class ShadowRoot extends NodeBase {
    constructor(host) {
      super(11);
      this.host = host;
      this._rootNode = this;
    }
    querySelectorAll(selector) {
      return matchSelector(this, selector);
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  function collectSubtree(root, out = []) {
    for (const c of root.childNodes || []) {
      if (c.nodeType === 1) {
        out.push(c);
        collectSubtree(c, out);
      }
    }
    return out;
  }

  function matchesSimple(el, part) {
    part = part.trim();
    if (!part) return false;
    if (part === '*') return true;
    const negations = [];
    const stripped = part.replace(/:not\(([^)]+)\)/g, (_m, inner) => {
      negations.push(inner.trim());
      return '';
    });
    for (const neg of negations) {
      if (matchesSimple(el, neg)) return false;
    }
    const tagMatch = stripped.match(/^([a-zA-Z0-9_-]+)/);
    if (tagMatch && el.tagName.toLowerCase() !== tagMatch[1].toLowerCase()) return false;
    const attrMatches = [...stripped.matchAll(/\[([^\]=*~|^$]+)(?:([*~|^$]?=)"([^"]*)")?(?:\s+i)?\]/g)];
    for (const m of attrMatches) {
      const attrName = m[1];
      const op = m[2];
      const expected = m[3];
      const actual = el.getAttribute(attrName);
      if (!op) {
        if (actual === null) return false;
      } else if (op === '=') {
        if (actual === null || actual.toLowerCase() !== expected.toLowerCase()) return false;
      } else if (op === '*=') {
        if (actual === null || !actual.toLowerCase().includes(expected.toLowerCase())) return false;
      } else if (op === '^=') {
        if (actual === null || !actual.toLowerCase().startsWith(expected.toLowerCase())) return false;
      }
    }
    if (stripped.includes('.')) {
      const clsMatch = stripped.match(/\.([a-zA-Z0-9_-]+)/g) || [];
      for (const c of clsMatch) {
        const name = c.slice(1);
        if (!(' ' + el.className + ' ').includes(' ' + name + ' ')) return false;
      }
    }
    return true;
  }

  function matchSelector(scope, selector) {
    const nodes = collectSubtree(scope);
    const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
    const matched = [];
    for (const el of nodes) {
      for (const p of parts) {
        if (p.includes(':has(')) continue;
        if (p.replace(/\[[^\]]*\]/g, '').includes(' ')) continue;
        if (matchesSimple(el, p)) {
          matched.push(el);
          break;
        }
      }
    }
    return matched;
  }

  const body = new Element('body');
  const docEl = new Element('html');
  docEl.appendChild(body);
  const docListeners = {};
  const doc = {
    nodeType: 9,
    documentElement: docEl,
    body,
    visibilityState: 'visible',
    hasFocus: () => true,
    createElement: (tag) => new Element(tag),
    querySelectorAll: (sel) => matchSelector(docEl, sel),
    querySelector: (sel) => matchSelector(docEl, sel)[0] || null,
    addEventListener: (type, fn) => {
      (docListeners[type] = docListeners[type] || []).push(fn);
    },
    dispatchEvent: (evt) => {
      for (const fn of docListeners[evt.type] || []) fn(evt);
      return true;
    }
  };
  return {
    doc,
    body,
    Element,
    allElements,
    triggerDocumentEvent: (type) => {
      for (const fn of docListeners[type] || []) fn({ type });
    }
  };
}

function appendText(el, text) {
  el.appendChild({ nodeType: 3, nodeValue: text, parentNode: null });
}

const LONG_PROMPT_LABEL =
  'Agent task: inspect the files, then stop and wait for the output. Send the result as a new chat message when done.';

/**
 * Loads content.js against a mock Enterprise page.
 * withInput=true mirrors the real chat page: ucs-prosemirror-editor in shadow
 * DOM, mic button sharing the send-button class, ucs-model-selector, and
 * ucs-results > ucs-conversation. withInput=false is the bare 404 page.
 */
function createContentHarness({
  url = 'https://vertexaisearch.cloud.google/us/home/cid/enterprise-123',
  withInput = true,
  selectedModel = 'Gemini 4 Hydrogen',
  longPromptButton = false,
  multipart = false,
  withFooter = true,
  stubIntervals = false,
  withMainWorld = false,
  mainWorldScenario = null,
  mainWorldTransitionMs = 1500,
  modelNames = null,
  directModelClickWorks = true,
  // Stale-answer regression setup: a previous SUCCEEDED turn already on
  // the page before the prompt under test is sent.
  preExistingAnswer = null,
  // Fake New-chat button that clears the previous turn (SPA-style, no
  // reload) and, with reattachPreExistingOnInject, puts it back when the
  // prompt is injected - i.e. after the pre-inject baseline was taken.
  withNewChatButton = false,
  title = '',
  bodyText = '',
  reattachPreExistingOnInject = false,
  // Signed-in account fixture: accountTitle may carry an email/id, while the
  // visible nav text stays a display name.
  accountName = 'Test User',
  accountTitle = null,
  accountId = null,
  // Omit the .nav-account-name label, and/or add a button carrying this
  // aria-label (an account button, or a long prompt mentioning an account).
  withNavAccount = true,
  accountButtonLabel = null,
  // Page text placed inside the app shadow root (not in the light DOM).
  shadowText = '',
  // Delay before the submitted prompt's turn renders, so the monitor
  // runs while only the previous answer is on the page.
  newTurnDelayMs = 0
} = {}) {
  const { doc, body, Element, triggerDocumentEvent } = createEnterpriseDomHarness();
  doc.title = title || '';
  if (bodyText) {
    const bodyTextEl = new Element('div');
    bodyTextEl.textContent = bodyText;
    body.appendChild(bodyTextEl);
  }
  const mutationObservers = [];
  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.observed = [];
      this.disconnected = false;
      mutationObservers.push(this);
    }
    observe(target, options) {
      this.observed.push({ target, options });
    }
    disconnect() {
      this.disconnected = true;
      this.observed = [];
    }
    takeRecords() {
      return [];
    }
  }
  const windowListeners = {};
  let runtimeOnMessageListener = null;
  let intervalStubCalls = 0;
  let statusTimerCallback = null;

  const ucsApp = new Element('ucs-app');
  const appShadow = ucsApp.attachShadow();
  body.appendChild(ucsApp);

  let editor = null;
  let sendBtn = null;
  let convShadow = null;
  let submittedPrompt = '';
  let footerAppearedAt = null;
  let secondPartAppearedAt = null;
  let mainWorldTransitionedAt = null;
  const multipartTimers = [];
  // Model-selector mock state: every menu-item click, the trigger clicks,
  // and the interleaving with prompt submission (eventOrder).
  const modelClicks = [];
  const eventOrder = [];
  const modelState = { triggerClicks: 0, menuOpen: false, selected: selectedModel };

  function buildQuestionBlock(submitted) {
    const questionBlock = new Element('div', { class: 'question-block' });
    const qWrap = new Element('div', { class: 'question-wrapper' });
    const qMd = new Element('ucs-fast-markdown');
    const qP = new Element('p');
    qP.textContent = submitted;
    qMd.appendChild(qP);
    qWrap.appendChild(qMd);
    questionBlock.appendChild(qWrap);
    return questionBlock;
  }

  // One answer part the way Enterprise nests it: streamer (shadow) >
  // ucs-response-markdown (shadow, with its own "Gemini replied" header and
  // icon ligatures) > ucs-fast-markdown (shadow) > markdown document.
  function buildResponsePart({ paragraph = null, codeText = null } = {}) {
    const streamer = new Element('ucs-text-streamer');
    const streamerShadow = streamer.attachShadow();
    const respMd = new Element('ucs-response-markdown');
    const respShadow = respMd.attachShadow();

    const header = new Element('div', { class: 'response-header' });
    header.textContent = 'Gemini replied';
    respShadow.appendChild(header);
    const icon = new Element('span');
    icon.textContent = 'keyboard_arrow_up';
    respShadow.appendChild(icon);
    const copyIcon = new Element('span');
    copyIcon.textContent = 'copy';
    respShadow.appendChild(copyIcon);

    const fastMd = new Element('ucs-fast-markdown');
    const fastShadow = fastMd.attachShadow();
    const mdDoc = new Element('div', { class: 'markdown-document' });
    if (paragraph) {
      const p = new Element('p');
      p.textContent = paragraph;
      mdDoc.appendChild(p);
    }
    if (codeText) {
      const pre = new Element('pre');
      const code = new Element('code', { class: 'language-tool_call' });
      code.textContent = codeText;
      pre.appendChild(code);
      mdDoc.appendChild(pre);
    }
    fastShadow.appendChild(mdDoc);
    respShadow.appendChild(fastMd);
    streamerShadow.appendChild(respMd);
    return streamer;
  }

  // Main-world scenario: the rendered DOM stays truncated (the hidden-tab
  // streamer bug) and no footer ever appears, while ucs-summary.answer
  // flips partial -> terminal on a timer. Only the page data holds the
  // complete answer.
  function renderMainWorldTurn(submitted) {
    const turn = new Element('div', { class: 'turn last' });
    turn.appendChild(buildQuestionBlock(submitted));

    const summaryHost = new Element('ucs-summary');
    summaryHost.currentTurnId = 'turn-main-1';
    const isMulti = mainWorldScenario === 'multi-segment';
    const isQuota = mainWorldScenario === 'quota';
    const isError = mainWorldScenario === 'error' || isQuota;
    const isMarkdownFallback = mainWorldScenario === 'markdown-fallback';
    const isMarkers = mainWorldScenario === 'markers';
    const isBanned = mainWorldScenario === 'banned';

    let partialSegments;
    let finalSegments;
    let finalState = 'SUCCEEDED';
    let finalHasError = false;
    let domParagraph = null;
    let domCode = null;
    if (isMulti) {
      partialSegments = [{ text: 'กำลังตรวจสอบไฟล์…' }];
      finalSegments = [
        { text: 'ฉันจะตรวจสอบรายการไฟล์ในโฟลเดอร์ที่กำหนดให้ครับ' },
        { text: '```tool_call\n{"name": "run_shell", "arguments": {"command": "ls -la /tmp/demo"}}\n```' }
      ];
      domParagraph = 'กำลังตรวจสอบไฟล์…';
    } else if (isError) {
      partialSegments = [{ text: 'Working on it' }];
      finalSegments = [{ text: 'Working on it' }];
      finalState = 'FAILED';
      finalHasError = true;
      domParagraph = 'Working on it';
    } else if (isMarkers) {
      partialSegments = [{ text: 'กำลังตรวจสอบไฟล์…' }];
      finalSegments = [
        {
          text: [
            'ฉันจะตรวจสอบรายการไฟล์ในโฟลเดอร์ที่กำหนดให้ครับ [[section:List files in folder]]',
            '[[section:Check Disk Usage]]',
            '',
            '',
            '',
            'เสร็จแล้ว [[citation:1]] ครับ [[note]]'
          ].join('\n')
        },
        {
          text:
            '```tool_call\n{"name": "run_shell", "arguments": {"command": "echo [[section:keep]] && ls -la /tmp/demo"}}\n```\n\n```text\nkeep [[section:keep-other]] and [[note]] in fence\n```'
        }
      ];
      domParagraph = 'กำลังตรวจสอบไฟล์…';
    } else if (isBanned) {
      // Live policy-block shape: no state, no segments, skipped reasons.
      partialSegments = [];
      finalSegments = [];
    } else if (mainWorldScenario === 'plain') {
      partialSegments = [{ text: 'All' }];
      finalSegments = [{ text: 'All done.' }];
      domParagraph = 'All';
    } else if (isMarkdownFallback) {
      partialSegments = [];
      finalSegments = [];
      domParagraph = 'partial markdown answer';
      domCode = '{"name": "run_shell", "arguments": {"command": "ls -la /tmp/demo"';
    } else {
      partialSegments = [{ text: '```tool_call\n{"name": "run_shell", "arguments": {"command": "ls -la /tmp/demo"' }];
      finalSegments = [{ text: '```tool_call\n{"name": "run_shell", "arguments": {"command": "ls -la /tmp/demo"}}\n```' }];
      domCode = '{"name": "run_shell", "arguments": {"command": "ls -la /tmp/demo"';
    }

    summaryHost.answer = {
      state: 'RUNNING',
      isPartial: true,
      hasError: false,
      segments: partialSegments,
      requestId: 'turn-main-1',
      name: 'sessions/mock'
    };
    if (isBanned) {
      summaryHost.answer = {
        hasError: false,
        segments: [],
        answerSkippedReasons: ['CUSTOMER_POLICY_VIOLATION']
      };
    }
    const sShadow = summaryHost.attachShadow();
    const thinking = new Element('details', { class: 'thinking-group' });
    const thinkingSummary = new Element('summary');
    thinkingSummary.textContent = 'Show thinking Hide thinking (2s)';
    thinking.appendChild(thinkingSummary);
    sShadow.appendChild(thinking);

    if (isBanned) {
      const banned = new Element('ucs-banned-answer');
      banned.textContent =
        'warning Violation Gemini Enterprise cannot reply as the input prompt is a security policy violation';
      sShadow.appendChild(banned);
    }

    if (isQuota) {
      const card = new Element('ucs-usage-limit-card', { class: 'user-quota-card' });
      const cardShadow = card.attachShadow();
      const titleEl = new Element('div', { class: 'title' });
      titleEl.textContent = 'ถึงขีดจำกัดโควต้าของผู้ใช้แล้ว';
      cardShadow.appendChild(titleEl);
      const bodyEl = new Element('div', { class: 'body' });
      bodyEl.textContent = 'คุณใช้งานฟีเจอร์นี้ถึงขีดจำกัดการใช้งานต่อวันแล้ว';
      cardShadow.appendChild(bodyEl);
      sShadow.appendChild(card);
    }

    const streamer = buildResponsePart({ paragraph: domParagraph, codeText: domCode });
    let fallbackRespMd = null;
    if (isMarkdownFallback) {
      fallbackRespMd = (streamer.shadowRoot.childNodes || []).find((c) => c.tagName === 'UCS-RESPONSE-MARKDOWN') || null;
      if (fallbackRespMd) {
        fallbackRespMd.markdown = '```tool_call\n{"name": "run_shell", "arguments": {"command": "ls -la /tmp/demo"';
      }
    }
    sShadow.appendChild(streamer);
    turn.appendChild(summaryHost);
    convShadow.appendChild(turn);

    multipartTimers.push(
      setTimeout(() => {
        if (isBanned) {
          summaryHost.answer = {
            hasError: false,
            segments: [],
            answerSkippedReasons: ['CUSTOMER_POLICY_VIOLATION']
          };
          mainWorldTransitionedAt = Date.now();
          return;
        }
        summaryHost.answer = {
          state: finalState,
          isPartial: false,
          hasError: finalHasError,
          segments: finalSegments,
          requestId: 'turn-main-1',
          name: 'sessions/mock'
        };
        if (isMarkdownFallback && fallbackRespMd) {
          fallbackRespMd.markdown = '```tool_call\n{"name": "run_shell", "arguments": {"command": "ls -la /tmp/demo"}}\n```';
        }
        mainWorldTransitionedAt = Date.now();
      }, mainWorldTransitionMs)
    );
  }

  function renderMultipartTurn(submitted) {
    const turn = new Element('div', { class: 'turn last' });
    turn.appendChild(buildQuestionBlock(submitted));

    const summaryHost = new Element('ucs-summary');
    const sShadow = summaryHost.attachShadow();
    const thinking = new Element('details', { class: 'thinking-group' });
    const thinkingSummary = new Element('summary');
    thinkingSummary.textContent = 'Show thinking Hide thinking (2s)';
    thinking.appendChild(thinkingSummary);
    sShadow.appendChild(thinking);

    // Part 1 arrives immediately; part 2 (the tool_call) and the answer
    // footer arrive seconds later, as they do on the real page.
    sShadow.appendChild(
      buildResponsePart({ paragraph: 'ฉันจะตรวจสอบรายการไฟล์ในโฟลเดอร์ที่กำหนดให้ครับ' })
    );
    turn.appendChild(summaryHost);
    convShadow.appendChild(turn);

    multipartTimers.push(
      setTimeout(() => {
        sShadow.appendChild(
          buildResponsePart({
            codeText: '{"name": "run_shell", "arguments": {"command": "ls -la /tmp/demo"}}'
          })
        );
        secondPartAppearedAt = Date.now();
      }, 2500)
    );
    multipartTimers.push(
      setTimeout(() => {
        const footer = new Element('ucs-answer-footer');
        footer.textContent = 'FOOTER_MARKER';
        sShadow.appendChild(footer);
        footerAppearedAt = Date.now();
      }, 5000)
    );
  }

  function renderTurn(submitted) {
    if (mainWorldScenario) {
      renderMainWorldTurn(submitted);
      return;
    }
    if (multipart) {
      renderMultipartTurn(submitted);
      return;
    }
    const turn = new Element('div', { class: 'turn last' });

    // User question (must never be read as the answer).
    const questionBlock = new Element('div', { class: 'question-block' });
    const qWrap = new Element('div', { class: 'question-wrapper' });
    const qMd = new Element('ucs-fast-markdown');
    const qP = new Element('p');
    qP.textContent = submitted;
    qMd.appendChild(qP);
    qWrap.appendChild(qMd);
    questionBlock.appendChild(qWrap);
    turn.appendChild(questionBlock);

    // Model answer: ucs-summary with thinking/suggestions/footer siblings.
    const summaryHost = new Element('ucs-summary');
    const sShadow = summaryHost.attachShadow();

    const thinking = new Element('details', { class: 'thinking-group' });
    const thinkingSummary = new Element('summary');
    thinkingSummary.textContent = 'Show thinking Hide thinking (2s)';
    thinking.appendChild(thinkingSummary);
    const thinkingBody = new Element('div', { class: 'thinking-group-body' });
    const timeline = new Element('ucs-activity-timeline');
    const section = new Element('details', { class: 'section' });
    const sectionSummary = new Element('summary');
    sectionSummary.textContent = 'Read Notes File';
    section.appendChild(sectionSummary);
    const toolDetails = new Element('details', { class: 'tool-details' });
    const toolName = new Element('span', { class: 'tool-name' });
    toolName.textContent = 'Get Environment Status';
    toolDetails.appendChild(toolName);
    timeline.appendChild(section);
    timeline.appendChild(toolDetails);
    thinkingBody.appendChild(timeline);
    thinking.appendChild(thinkingBody);
    sShadow.appendChild(thinking);

    const container = new Element('div', { class: 'summary-container' });
    const contents = new Element('div', { class: 'summary-contents' });
    const summaryDiv = new Element('div', { class: 'summary' });
    const streamer = new Element('ucs-text-streamer');
    const streamerShadow = streamer.attachShadow();
    const respMd = new Element('ucs-response-markdown');
    const respShadow = respMd.attachShadow();
    const fastMd = new Element('ucs-fast-markdown');
    const fastShadow = fastMd.attachShadow();
    const mdDoc = new Element('div', { class: 'markdown-document' });

    const p1 = new Element('p');
    appendText(p1, 'BRIDGE_OK 42 — see ');
    const link = new Element('a', { href: 'https://example.com/docs' });
    appendText(link, 'the docs');
    const linkLabel = new Element('span', { class: 'accessibility-label' });
    linkLabel.textContent = 'opens in a new tab';
    link.appendChild(linkLabel);
    p1.appendChild(link);
    appendText(p1, '.');
    const p2 = new Element('p');
    p2.textContent = 'I will read the file.';
    const pre = new Element('pre');
    const code = new Element('code', { class: 'language-tool_call' });
    code.textContent = '{"name":"read_file","arguments":{"path":"notes.txt"}}';
    pre.appendChild(code);
    mdDoc.appendChild(p1);
    mdDoc.appendChild(p2);
    mdDoc.appendChild(pre);
    fastShadow.appendChild(mdDoc);
    respShadow.appendChild(fastMd);
    streamerShadow.appendChild(respMd);
    summaryDiv.appendChild(streamer);
    contents.appendChild(summaryDiv);
    container.appendChild(contents);
    sShadow.appendChild(container);

    const sugg = new Element('div', { class: 'suggestions-wrapper' });
    const suggHeader = new Element('h3', { class: 'suggestions-header' });
    suggHeader.textContent = 'Suggestions';
    sugg.appendChild(suggHeader);
    const suggList = new Element('ul');
    suggList.appendChild(new Element('li'));
    suggList.appendChild(new Element('li'));
    sugg.appendChild(suggList);
    sShadow.appendChild(sugg);

    if (withFooter) {
      const footer = new Element('ucs-answer-footer');
      footer.textContent = 'FOOTER_MARKER';
      sShadow.appendChild(footer);
      footerAppearedAt = Date.now();
    }
    const attachments = new Element('ucs-summary-attachments');
    attachments.textContent = 'ATTACHMENT_MARKER';
    sShadow.appendChild(attachments);

    turn.appendChild(summaryHost);
    convShadow.appendChild(turn);
  }

  if (withInput) {
    const searchBar = new Element('ucs-search-bar');
    const barShadow = searchBar.attachShadow();

    const prosemirrorHost = new Element('ucs-prosemirror-editor');
    const editorShadow = prosemirrorHost.attachShadow();
    editor = new Element('div', { role: 'textbox', contenteditable: 'true', 'aria-label': 'Ask Gemini Enterprise', class: 'ProseMirror' });
    editorShadow.appendChild(editor);
    barShadow.appendChild(prosemirrorHost);

    // Mic shares the send-button class and comes first in the DOM.
    const micBtn = new Element('button', { class: 'send-button microphone', 'aria-label': 'Use microphone' });
    const micIcon = new Element('span');
    micIcon.textContent = 'mic';
    micBtn.appendChild(micIcon);
    barShadow.appendChild(micBtn);

    // While a prompt is submitted Enterprise renders an element whose
    // aria-label is the whole prompt text. It shares the control classes
    // here and its label mentions stop/send/new chat, so only the
    // short-label guard keeps it from being picked as a control.
    if (longPromptButton) {
      const promptButton = new Element('button', {
        class: 'send-button stop-button',
        'aria-label': LONG_PROMPT_LABEL
      });
      barShadow.appendChild(promptButton);
    }

    sendBtn = new Element('button', { class: 'send-button', 'aria-label': 'Send message' });
    barShadow.appendChild(sendBtn);
    appShadow.appendChild(searchBar);

    // Signed-in nav account label: a display name, not an email.
    if (withNavAccount) {
      const nav = new Element('nav');
      const navAccountEl = new Element('div', {
        class: 'nav-account-name',
        title: accountTitle || accountName,
        ...(accountId ? { 'data-identifier': accountId } : {})
      });
      navAccountEl.textContent = accountName;
      nav.appendChild(navAccountEl);
      appShadow.appendChild(nav);
    }
    if (accountButtonLabel !== null) {
      appShadow.appendChild(new Element('button', { 'aria-label': accountButtonLabel }));
    }

    sendBtn.addEventListener('click', () => {
      submittedPrompt = editor.textContent;
      eventOrder.push({ type: 'submit', text: submittedPrompt });
      editor.textContent = '';
      if (newTurnDelayMs > 0) {
        multipartTimers.push(setTimeout(() => renderTurn(submittedPrompt), newTurnDelayMs));
      } else {
        renderTurn(submittedPrompt);
      }
    });

    const modelSelector = new Element('ucs-model-selector');
    const modelShadow = modelSelector.attachShadow();
    const chooseBtn = new Element('button', { 'aria-label': 'Choose model' });
    chooseBtn.textContent = 'Choose model';
    chooseBtn.addEventListener('click', () => {
      modelState.triggerClicks++;
      modelState.menuOpen = true;
      eventOrder.push({ type: 'model-trigger' });
    });
    modelShadow.appendChild(chooseBtn);
    const options = new Element('div', { class: 'model-options' });
    const names =
      modelNames ||
      ['Auto', 'Gemini 4 Neon', 'Gemini 4 Hydrogen', 'Gemini 4 Carbon', 'Gemini 4 Argon', 'Gemini 3.8 Flash', 'Gemini 3.5 Flash', 'Gemini 3.1 Pro · Preview'];
    const optionByName = new Map();
    const iconByName = new Map();
    function detachIcon(name) {
      const icon = iconByName.get(name);
      if (icon && icon.parentNode && Array.isArray(icon.parentNode.childNodes)) {
        icon.parentNode.childNodes = icon.parentNode.childNodes.filter((c) => c !== icon);
        icon.parentNode = null;
      }
      iconByName.delete(name);
    }
    function selectMockModel(name) {
      for (const other of names) detachIcon(other);
      modelState.selected = name;
      const option = optionByName.get(name);
      if (!option) return;
      const icon = new Element('md-icon', { class: 'model-selected-icon' });
      icon.textContent = 'check';
      option.appendChild(icon);
      iconByName.set(name, icon);
    }
    for (const name of names) {
      const option = new Element('md-menu-item');
      // Mirror the real page: the row's own shadow root holds an empty
      // <li role="menuitem"><slot></slot></li>; the visible label is the
      // slotted light-DOM child below, so the <li>'s textContent is empty
      // while option.textContent carries the label (plus the check icon).
      const optionShadow = option.attachShadow();
      const shadowItem = new Element('li', { role: 'menuitem' });
      shadowItem.appendChild(new Element('slot'));
      optionShadow.appendChild(shadowItem);
      const label = new Element('span');
      // Trailing space keeps the mock's concatenated textContent readable
      // ("Gemini 4 Carbon check"), as innerText spacing would in a browser.
      label.textContent = `${name === 'Auto' ? 'Auto We choose the best fit' : name} `;
      option.appendChild(label);
      option.addEventListener('click', () => {
        modelClicks.push(name);
        eventOrder.push({ type: 'model-click', label: name });
        if (!directModelClickWorks && !modelState.menuOpen) return;
        selectMockModel(name);
      });
      optionByName.set(name, option);
      if (name === selectedModel) {
        const icon = new Element('md-icon', { class: 'model-selected-icon' });
        icon.textContent = 'check';
        option.appendChild(icon);
        iconByName.set(name, icon);
      }
      options.appendChild(option);
    }
    modelShadow.appendChild(options);
    appShadow.appendChild(modelSelector);

    const results = new Element('ucs-results');
    const resultsShadow = results.attachShadow();
    const conv = new Element('ucs-conversation');
    convShadow = conv.attachShadow();
    resultsShadow.appendChild(conv);
    appShadow.appendChild(results);
  } else {
    const notFound = new Element('div');
    notFound.textContent = '404 Nothing here';
    appShadow.appendChild(notFound);
  }
  if (shadowText) {
    const shadowTextEl = new Element('div');
    shadowTextEl.textContent = shadowText;
    appShadow.appendChild(shadowTextEl);
  }

  // Previous turn already on the page (a finished, SUCCEEDED answer),
  // as after an earlier request filled this same tab.
  let preTurnEl = null;
  if (withInput && preExistingAnswer) {
    const turn = new Element('div', { class: 'turn' });
    turn.appendChild(buildQuestionBlock('previous prompt'));
    const summaryHost = new Element('ucs-summary');
    const sShadow = summaryHost.attachShadow();
    sShadow.appendChild(buildResponsePart({ paragraph: preExistingAnswer.text }));
    if (withMainWorld) {
      summaryHost.currentTurnId = preExistingAnswer.turnId;
      summaryHost.answer = {
        state: 'SUCCEEDED',
        isPartial: false,
        hasError: false,
        segments: [{ text: preExistingAnswer.text }],
        requestId: preExistingAnswer.turnId,
        name: 'sessions/mock'
      };
    } else {
      const footer = new Element('ucs-answer-footer');
      footer.textContent = 'FOOTER_MARKER';
      sShadow.appendChild(footer);
    }
    turn.appendChild(summaryHost);
    convShadow.appendChild(turn);
    preTurnEl = turn;
    if (reattachPreExistingOnInject && editor) {
      editor.addEventListener('input', () => {
        if (preTurnEl && !convShadow.childNodes.includes(preTurnEl)) convShadow.appendChild(preTurnEl);
      });
    }
  }

  if (withInput && withNewChatButton && preTurnEl) {
    const newChatBtn = new Element('button', { 'aria-label': 'New chat' });
    newChatBtn.addEventListener('click', () => {
      convShadow.childNodes = convShadow.childNodes.filter((c) => c !== preTurnEl);
      locationObj.pathname = locationObj.pathname.replace(/\/r\/session\/[^/]+$/, '');
    });
    appShadow.appendChild(newChatBtn);
  }

  const sentOverWs = [];
  const runtimeMessages = [];
  let wsInstance = null;

  class MockWebSocket {
    constructor(wsUrl) {
      this.url = wsUrl;
      this.readyState = 1;
      wsInstance = this;
      setImmediate(() => {
        if (this.onopen) this.onopen();
      });
    }
    send(data) {
      sentOverWs.push(JSON.parse(data));
    }
    close() {
      this.readyState = 3;
    }
  }
  MockWebSocket.OPEN = 1;

  const mdModule = require(path.join(EXT_DIR, 'markdown.js'));
  const locationObj = new URL(url);

  function FakeEvent(type, init = {}) {
    this.type = type;
    Object.assign(this, init);
  }
  function FakeCustomEvent(type, init = {}) {
    this.type = type;
    this.detail = init ? init.detail : undefined;
    this.bubbles = Boolean(init && init.bubbles);
    this.cancelable = Boolean(init && init.cancelable);
  }
  function FakeInput() {}
  function FakeTextArea() {}

  // One shared window for the isolated + main-world scripts in this VM:
  // dispatchEvent delivers synchronously to every listener, as DOM
  // events do between worlds in a real page.
  const mockWindow = {
    location: locationObj,
    addEventListener: (type, fn) => {
      (windowListeners[type] = windowListeners[type] || []).push(fn);
    },
    removeEventListener: (type, fn) => {
      if (!windowListeners[type]) return;
      windowListeners[type] = windowListeners[type].filter((f) => f !== fn);
    },
    dispatchEvent: (event) => {
      if (!event || !event.type) return false;
      if (!event.target) {
        try {
          event.target = mockWindow;
        } catch {}
      }
      for (const fn of [...(windowListeners[event.type] || [])]) fn(event);
      return true;
    },
    innerWidth: 1280,
    innerHeight: 800,
    screenX: 0,
    screenY: 0,
    getSelection: () => ({ removeAllRanges: () => {}, addRange: () => {} })
  };
  mockWindow.CustomEvent = FakeCustomEvent;

  const ctx = {
    window: mockWindow,
    document: doc,
    location: locationObj,
    localStorage: { getItem: () => null, setItem: () => {} },
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    chrome: {
      runtime: {
        id: 'test-ext',
        sendMessage: (payload, cb) => {
          runtimeMessages.push(payload);
          if (typeof cb === 'function') cb({ ok: true });
        },
        onMessage: {
          addListener: (fn) => {
            runtimeOnMessageListener = fn;
          }
        }
      }
    },
    MutationObserver: FakeMutationObserver,
    queueMicrotask,
    WebSocket: MockWebSocket,
    Event: FakeEvent,
    CustomEvent: FakeCustomEvent,
    InputEvent: FakeEvent,
    FocusEvent: FakeEvent,
    MouseEvent: FakeEvent,
    PointerEvent: FakeEvent,
    KeyboardEvent: FakeEvent,
    HTMLInputElement: FakeInput,
    HTMLTextAreaElement: FakeTextArea,
    globalThis: null,
    console: { log: () => {}, warn: () => {}, error: () => {} },
    setTimeout,
    clearTimeout,
    // stubIntervals simulates a throttled hidden tab: page intervals are
    // registered but never fire, so only BRIDGE_TICK / mutations can drive
    // waiters and the response monitor.
    setInterval: (cb, ms) => {
      if (ms === 3000) statusTimerCallback = cb;
      if (stubIntervals) {
        intervalStubCalls++;
        return 0;
      }
      return setInterval(cb, ms);
    },
    clearInterval,
    Date,
    Math,
    JSON,
    URL,
    Array,
    Set,
    Map,
    Promise,
    Object,
    String,
    Boolean,
    Number,
    Error
  };
  ctx.globalThis = ctx;
  ctx.globalThis.__geminiBridgeMarkdown = mdModule;

  const contentCode = fs.readFileSync(path.join(EXT_DIR, 'content.js'), 'utf8');
  vm.createContext(ctx);
  vm.runInContext(contentCode, ctx);
  if (withMainWorld) {
    // Loaded after content.js on purpose: the isolated script's startup
    // probe has already missed, so the ready announcement (and the
    // per-request re-probe) is what must connect them.
    const mainCode = fs.readFileSync(path.join(EXT_DIR, 'enterprise-main.js'), 'utf8');
    vm.runInContext(mainCode, ctx);
  }

  function findBadgeText() {
    const stack = [...(body.childNodes || [])];
    while (stack.length) {
      const node = stack.pop();
      if (node && node.nodeType === 1 && node.id === 'gemini-agent-bridge-badge') return node.textContent;
      if (node && node.childNodes) stack.push(...node.childNodes);
    }
    return '';
  }

  return {
    sentOverWs,
    runtimeMessages,
    doc,
    mutationObservers,
    intervalStubCalls: () => intervalStubCalls,
    sendBridgeTick: () => {
      if (runtimeOnMessageListener) runtimeOnMessageListener({ type: 'BRIDGE_TICK' }, {}, () => {});
    },
    fireStatusTimer: () => {
      if (statusTimerCallback) statusTimerCallback();
    },
    ping: () =>
      new Promise((resolve) => {
        if (runtimeOnMessageListener) runtimeOnMessageListener({ type: 'BRIDGE_PING' }, {}, resolve);
        else resolve(null);
      }),
    setEditorText: (text) => {
      if (editor) editor.textContent = text;
    },
    triggerMutations: () => {
      for (const obs of mutationObservers) {
        if (!obs.disconnected) obs.callback([], obs);
      }
    },
    triggerDocumentEvent,
    triggerWindowEvent: (type) => {
      for (const fn of windowListeners[type] || []) fn({ type });
    },
    getWs: () => wsInstance,
    submittedPrompt: () => submittedPrompt,
    modelClicks,
    eventOrder,
    modelState,
    selectedMockModel: () => modelState.selected,
    badgeText: findBadgeText,
    footerAppearedAt: () => footerAppearedAt,
    secondPartAppearedAt: () => secondPartAppearedAt,
    mainWorldTransitionedAt: () => mainWorldTransitionedAt,
    cleanup: () => {
      multipartTimers.forEach((t) => clearTimeout(t));
      if (ctx.window.__geminiBridgeCleanup) ctx.window.__geminiBridgeCleanup();
    }
  };
}

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return predicate();
}

const EXPECTED_ENTERPRISE_REPLY =
  'BRIDGE_OK 42 — see [the docs](https://example.com/docs).\n\n' +
  'I will read the file.\n\n' +
  '```tool_call\n{"name":"read_file","arguments":{"path":"notes.txt"}}\n```';

const EXPECTED_MULTIPART_REPLY =
  'ฉันจะตรวจสอบรายการไฟล์ในโฟลเดอร์ที่กำหนดให้ครับ\n\n' +
  '```tool_call\n{"name": "run_shell", "arguments": {"command": "ls -la /tmp/demo"}}\n```';

const EXPECTED_MAIN_WORLD_REPLY = '```tool_call\n{"name": "run_shell", "arguments": {"command": "ls -la /tmp/demo"}}\n```';

function sourceLogs(harness) {
  return harness.sentOverWs.filter(
    (m) => m.type === 'STATUS' && typeof m.log === 'string' && m.log.includes('reply source=')
  );
}

test('content.js extracts only the ucs-summary answer (fence intact, no thinking/suggestions/link labels)', async () => {
  const h = createContentHarness();
  try {
    await waitFor(() => h.sentOverWs.some((m) => m.type === 'HELLO'));
    const hello = h.sentOverWs.find((m) => m.type === 'HELLO');
    assert.ok(hello, 'HELLO frame should be sent');
    assert.equal(hello.platform, 'Gemini Enterprise');
    assert.equal(hello.model, 'Gemini 4 Hydrogen');
    assert.equal(hello.ready, true);
    assert.equal(hello.signedIn, true);
    assert.equal(hello.account, 'Test User');

    const homeReport = h.runtimeMessages.find((m) => m.type === 'ENTERPRISE_HOME_URL');
    assert.ok(homeReport, 'content script should report the Enterprise home URL to the background worker');
    assert.equal(homeReport.url, 'https://vertexaisearch.cloud.google/us/home/cid/enterprise-123');

    await h.getWs().onmessage({
      data: JSON.stringify({ type: 'PROMPT', id: 'p-ent-1', text: 'Hello Enterprise', safeMode: false, thread: { mode: 'new' } })
    });

    assert.equal(h.submittedPrompt(), 'Hello Enterprise', 'send must click the real send button, not the microphone');
    const response = h.sentOverWs.find((m) => m.type === 'RESPONSE');
    assert.ok(response, 'RESPONSE frame should be sent');
    assert.equal(response.id, 'p-ent-1');
    assert.equal(response.text, EXPECTED_ENTERPRISE_REPLY);
    assert.doesNotMatch(response.text, /Show thinking|Hide thinking|Read Notes File|Get Environment Status|Suggestions|FOOTER_MARKER|ATTACHMENT_MARKER|opens in a new tab/);
    // No main-world script loaded in this harness: the DOM path is used
    // and exactly one STATUS line per prompt says so.
    const logs = sourceLogs(h);
    assert.equal(logs.length, 1);
    assert.match(logs[0].log, /reply source=dom/);
  } finally {
    h.cleanup();
  }
});

test('content.js ignores a long prompt aria-label containing "stop" and still completes quickly', async () => {
  const h = createContentHarness({ longPromptButton: true });
  try {
    await waitFor(() => h.sentOverWs.some((m) => m.type === 'HELLO'));
    const start = Date.now();
    await h.getWs().onmessage({
      data: JSON.stringify({
        type: 'PROMPT',
        id: 'p-long-stop',
        text: LONG_PROMPT_LABEL,
        safeMode: false,
        thread: { mode: 'new' }
      })
    });
    const elapsed = Date.now() - start;
    const response = h.sentOverWs.find((m) => m.type === 'RESPONSE');
    assert.ok(response, 'RESPONSE frame should be sent despite the stop-word prompt label');
    assert.equal(response.id, 'p-long-stop');
    assert.equal(response.text, EXPECTED_ENTERPRISE_REPLY);
    assert.ok(elapsed < 6000, `reply should complete quickly once the answer + footer are there, took ${elapsed}ms`);
    assert.equal(h.submittedPrompt(), LONG_PROMPT_LABEL);
  } finally {
    h.cleanup();
  }
});

test('content.js joins multi-part answers and does not finish before the answer footer', async () => {
  const h = createContentHarness({ multipart: true });
  try {
    await waitFor(() => h.sentOverWs.some((m) => m.type === 'HELLO'));
    const start = Date.now();
    const promptPromise = h.getWs().onmessage({
      data: JSON.stringify({
        type: 'PROMPT',
        id: 'p-multipart',
        text: 'List the files in /tmp/demo',
        safeMode: false,
        thread: { mode: 'new' }
      })
    });

    const sawSecondPart = await waitFor(() => h.secondPartAppearedAt() !== null, 8000);
    assert.ok(sawSecondPart, 'second answer part should appear a few seconds after the first');
    // Part 2 is in but the footer is not: settling on part 1 (or on part 1+2
    // by timer) here would hand the harness a truncated reply.
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal(h.footerAppearedAt(), null);
    assert.equal(
      h.sentOverWs.some((m) => m.type === 'RESPONSE'),
      false,
      'must not finish before the answer footer appears'
    );

    let responseAt = null;
    const sawResponse = await waitFor(() => {
      const found = h.sentOverWs.find((m) => m.type === 'RESPONSE');
      if (found) {
        responseAt = Date.now();
        return true;
      }
      return false;
    }, 10000);
    assert.ok(sawResponse, 'RESPONSE frame should be sent after the footer');
    await promptPromise;

    const response = h.sentOverWs.find((m) => m.type === 'RESPONSE');
    assert.equal(response.id, 'p-multipart');
    assert.equal(response.text, EXPECTED_MULTIPART_REPLY);
    assert.doesNotMatch(response.text, /Gemini replied|keyboard_arrow_up|FOOTER_MARKER|Show thinking/);
    assert.ok(
      responseAt >= h.footerAppearedAt() - 100,
      `response at ${responseAt} must not precede the footer at ${h.footerAppearedAt()}`
    );
    assert.ok(Date.now() - start >= 4000, 'multi-part reply should wait for the delayed footer');
  } finally {
    h.cleanup();
  }
});

test('content.js falls back to the 8s settle when the answer footer never appears', async () => {
  const h = createContentHarness({ withFooter: false });
  try {
    await waitFor(() => h.sentOverWs.some((m) => m.type === 'HELLO'));
    const start = Date.now();
    await h.getWs().onmessage({
      data: JSON.stringify({ type: 'PROMPT', id: 'p-no-footer', text: 'Hello Enterprise', safeMode: false, thread: { mode: 'new' } })
    });
    const elapsed = Date.now() - start;
    const response = h.sentOverWs.find((m) => m.type === 'RESPONSE');
    assert.ok(response, 'RESPONSE frame should be sent by the missing-footer fallback');
    assert.equal(response.id, 'p-no-footer');
    assert.equal(response.text, EXPECTED_ENTERPRISE_REPLY);
    assert.ok(elapsed >= 8000, `fallback should wait ~8s of stability, took ${elapsed}ms`);
    assert.ok(elapsed < 16000, `fallback should not hang, took ${elapsed}ms`);
    assert.equal(h.footerAppearedAt(), null);
  } finally {
    h.cleanup();
  }
});

test('content.js reports "Gemini Enterprise (Auto)" when Auto is the selected model', async () => {
  const h = createContentHarness({ selectedModel: 'Auto' });
  try {
    await waitFor(() => h.sentOverWs.some((m) => m.type === 'HELLO'));
    const hello = h.sentOverWs.find((m) => m.type === 'HELLO');
    assert.ok(hello, 'HELLO frame should be sent');
    assert.equal(hello.model, 'Gemini Enterprise (Auto)');
  } finally {
    h.cleanup();
  }
});

test('content.js is not ready on an Enterprise page without an input box and rejects prompts', async () => {
  const h = createContentHarness({ url: 'https://vertexaisearch.cloud.google/', withInput: false });
  try {
    await waitFor(() => h.sentOverWs.some((m) => m.type === 'HELLO'));
    const hello = h.sentOverWs.find((m) => m.type === 'HELLO');
    assert.ok(hello, 'HELLO frame should be sent');
    assert.equal(hello.platform, 'Gemini Enterprise');
    assert.equal(hello.ready, false);

    const badge = h.badgeText();
    assert.match(badge, /Not ready/);
    assert.match(badge, /not a chat page/);
    assert.match(badge, /\/home\/cid\//);

    await h.getWs().onmessage({
      data: JSON.stringify({ type: 'PROMPT', id: 'p-404', text: 'Hello?', safeMode: false, thread: { mode: 'current' } })
    });

    const error = h.sentOverWs.find((m) => m.type === 'ERROR' && m.id === 'p-404');
    assert.ok(error, 'prompt on a non-chat page should be rejected with an ERROR frame');
    assert.match(error.message, /not ready/);
    assert.match(error.message, /not a chat page/);
    assert.match(error.message, /\/home\/cid\//);
    assert.equal(h.sentOverWs.some((m) => m.type === 'RESPONSE'), false);
  } finally {
    h.cleanup();
  }
});

test('content.js sends no prompt when an attachment cannot be read', async () => {
  const h = createContentHarness();
  try {
    await waitFor(() => h.sentOverWs.some((m) => m.type === 'HELLO'));
    await h.getWs().onmessage({
      data: JSON.stringify({
        type: 'PROMPT', id: 'p-file', text: 'What is in it?', safeMode: false, thread: { mode: 'current' },
        files: [{ name: 'a.png', type: 'image/png', data: '' }]
      })
    });
    const error = h.sentOverWs.find((m) => m.type === 'ERROR' && m.id === 'p-file');
    assert.match(error && error.message, /Attachment 1 has no readable content/);
    assert.equal(h.sentOverWs.some((m) => m.type === 'RESPONSE'), false);
  } finally {
    h.cleanup();
  }
});

test('content.js BRIDGE_PING reports platform/ready/input/busy/unsent/pageError/title/url/lastActivityAt and tracks activity', async () => {
  const h = createContentHarness();
  try {
    await waitFor(() => h.sentOverWs.some((m) => m.type === 'HELLO'));
    const ping = await h.ping();
    assert.equal(ping.ok, true);
    assert.equal(ping.pong, true);
    assert.equal(ping.platform, 'Gemini Enterprise');
    assert.equal(ping.ready, true);
    assert.equal(ping.hasInputBox, true);
    assert.equal(ping.busy, false);
    assert.equal(ping.hasUnsentInput, false);
    assert.equal(ping.pageError, null);
    assert.equal(ping.title, '');
    assert.match(ping.url, /vertexaisearch\.cloud\.google\/us\/home\/cid\/enterprise-123/);
    assert.equal(typeof ping.lastActivityAt, 'number');
    assert.ok(ping.lastActivityAt > 0);

    // Unsent draft text in the input box is reported...
    h.setEditorText('a draft typed by hand, not sent yet');
    const draftPing = await h.ping();
    assert.equal(draftPing.hasUnsentInput, true);

    // ...and passive document activity updates lastActivityAt.
    await new Promise((resolve) => setTimeout(resolve, 30));
    h.triggerDocumentEvent('keydown');
    const activePing = await h.ping();
    assert.ok(activePing.lastActivityAt > draftPing.lastActivityAt, 'keydown updates lastActivityAt');
  } finally {
    h.cleanup();
  }
});

test('content.js reports pageError in HELLO/ping and notifies BRIDGE_PAGE_ERROR once for Error 405 / sign-in confirmation titles', async () => {
  for (const [title, pageError] of [
    ['Error 405', 'http_error'],
    ['Sign-in confirmation', 'sign_in_confirmation'],
    ['ยืนยันการลงชื่อเข้าใช้', 'sign_in_confirmation']
  ]) {
    const h = createContentHarness({ withInput: false, title });
    try {
      await waitFor(() => h.sentOverWs.some((m) => m.type === 'HELLO'));
      const hello = h.sentOverWs.find((m) => m.type === 'HELLO');
      assert.equal(hello.ready, false, title);
      assert.equal(hello.title, title);
      assert.equal(hello.pageError, pageError, title);
      assert.match(h.badgeText(), /Not ready — not a chat page\. Open the \/home\/cid\/\.\.\. URL/);

      const reports = h.runtimeMessages.filter((m) => m.type === 'BRIDGE_PAGE_ERROR');
      assert.equal(reports.length, 1, `${title}: one transition report`);
      assert.equal(reports[0].platform, 'Gemini Enterprise');
      assert.equal(reports[0].pageError, pageError);
      assert.equal(reports[0].title, title);
      assert.match(reports[0].url, /vertexaisearch\.cloud\.google/);

      const ping = await h.ping();
      assert.equal(ping.ready, false);
      assert.equal(ping.hasInputBox, false);
      assert.equal(ping.pageError, pageError);
      assert.equal(ping.title, title);
      // A second ping with the same error does not re-notify.
      assert.equal(h.runtimeMessages.filter((m) => m.type === 'BRIDGE_PAGE_ERROR').length, 1);
    } finally {
      h.cleanup();
    }
  }
});

test('content.js detectPageError also reads body text, ignores the bare-root 404 fixture, and never fires while a chat input exists', async () => {
  // Body-text HTTP error with an empty title.
  const bodyError = createContentHarness({ withInput: false, bodyText: '405 Method Not Allowed' });
  try {
    await waitFor(() => bodyError.sentOverWs.some((m) => m.type === 'HELLO'));
    const ping = await bodyError.ping();
    assert.equal(ping.pageError, 'http_error');
    assert.equal(ping.ready, false);
  } finally {
    bodyError.cleanup();
  }

  // Bare-root fixture: title empty, "404 Nothing here" — no pageError, and
  // readiness is still false via the existing no-input path.
  const bare = createContentHarness({ url: 'https://vertexaisearch.cloud.google/', withInput: false });
  try {
    await waitFor(() => bare.sentOverWs.some((m) => m.type === 'HELLO'));
    const hello = bare.sentOverWs.find((m) => m.type === 'HELLO');
    assert.equal(hello.pageError, null);
    assert.equal(hello.ready, false);
    const ping = await bare.ping();
    assert.equal(ping.pageError, null);
    assert.equal(bare.runtimeMessages.some((m) => m.type === 'BRIDGE_PAGE_ERROR'), false);
  } finally {
    bare.cleanup();
  }

  // Error-looking title but a real chat input is present: not an error page.
  const withInput = createContentHarness({ title: 'Error 405' });
  try {
    await waitFor(() => withInput.sentOverWs.some((m) => m.type === 'HELLO'));
    const ping = await withInput.ping();
    assert.equal(ping.hasInputBox, true);
    assert.equal(ping.pageError, null);
    assert.equal(ping.ready, true);
  } finally {
    withInput.cleanup();
  }
});

test('content.js reports pageError no_access in HELLO/ping for the permission text, in light DOM and in a shadow root, but not with a chat input', async () => {
  const noAccessText = '"WidgetService.LookupWidgetConfig" error: The caller does not have permission';

  const lightDom = createContentHarness({ withInput: false, bodyText: noAccessText });
  try {
    await waitFor(() => lightDom.sentOverWs.some((m) => m.type === 'HELLO'));
    const hello = lightDom.sentOverWs.find((m) => m.type === 'HELLO');
    assert.equal(hello.pageError, 'no_access');
    assert.equal(hello.ready, false);
    const ping = await lightDom.ping();
    assert.equal(ping.pageError, 'no_access');
    assert.equal(ping.ready, false);
    assert.equal(ping.hasInputBox, false);
  } finally {
    lightDom.cleanup();
  }

  const shadowDom = createContentHarness({ withInput: false, shadowText: noAccessText });
  try {
    await waitFor(() => shadowDom.sentOverWs.some((m) => m.type === 'HELLO'));
    const hello = shadowDom.sentOverWs.find((m) => m.type === 'HELLO');
    assert.equal(hello.pageError, 'no_access');
    assert.equal(hello.ready, false);
    const ping = await shadowDom.ping();
    assert.equal(ping.pageError, 'no_access');
    assert.equal(ping.ready, false);
  } finally {
    shadowDom.cleanup();
  }

  // Same text, but a chat input exists: not a no-access page.
  const withInput = createContentHarness({ shadowText: noAccessText });
  try {
    await waitFor(() => withInput.sentOverWs.some((m) => m.type === 'HELLO'));
    const hello = withInput.sentOverWs.find((m) => m.type === 'HELLO');
    assert.equal(hello.pageError, null);
    const ping = await withInput.ping();
    assert.equal(ping.hasInputBox, true);
    assert.equal(ping.pageError, null);
    assert.equal(ping.ready, true);
  } finally {
    withInput.cleanup();
  }
});

test('content.js fails a prompt at once with a no_access ERROR on a no-access page', async () => {
  const h = createContentHarness({
    withInput: false,
    shadowText: '"WidgetService.LookupWidgetConfig" error: The caller does not have permission'
  });
  try {
    await waitFor(() => h.sentOverWs.some((m) => m.type === 'HELLO'));
    const start = Date.now();
    await h.getWs().onmessage({
      data: JSON.stringify({ type: 'PROMPT', id: 'p-no-access', text: 'Hello Enterprise', safeMode: false })
    });
    const elapsed = Date.now() - start;
    const error = h.sentOverWs.find((m) => m.type === 'ERROR');
    assert.ok(error, 'ERROR frame should be sent');
    assert.equal(error.id, 'p-no-access');
    assert.equal(error.errorType, 'no_access');
    assert.equal(error.code, 'no_access');
    assert.equal(
      error.message,
      'Gemini Enterprise: the account of this tab has no permission to open this page; it belongs to another account.'
    );
    assert.ok(elapsed < 5000, `no-access prompt should fail well under 5s, took ${elapsed}ms`);
  } finally {
    h.cleanup();
  }
});

test('content.js reports the Enterprise home URL only from a page with a chat input', async () => {
  const noInput = createContentHarness({ withInput: false });
  try {
    await waitFor(() => noInput.sentOverWs.some((m) => m.type === 'HELLO'));
    assert.equal(noInput.runtimeMessages.some((m) => m.type === 'ENTERPRISE_HOME_URL'), false);
    // The periodic retry must not report it either while there is no input,
    // and must not consume the report: it is still gated, not yet reported.
    noInput.fireStatusTimer();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(noInput.runtimeMessages.some((m) => m.type === 'ENTERPRISE_HOME_URL'), false);
  } finally {
    noInput.cleanup();
  }

  const withInput = createContentHarness();
  try {
    await waitFor(() => withInput.sentOverWs.some((m) => m.type === 'HELLO'));
    const report = withInput.runtimeMessages.find((m) => m.type === 'ENTERPRISE_HOME_URL');
    assert.ok(report, 'home URL should be reported from a ready chat page');
    assert.equal(report.url, 'https://vertexaisearch.cloud.google/us/home/cid/enterprise-123');
  } finally {
    withInput.cleanup();
  }
});

test('content.js monitorResponse completes via BRIDGE_TICK/mutations when page intervals never fire (throttled hidden tab)', async () => {
  const h = createContentHarness({ stubIntervals: true });
  const driver = setInterval(() => {
    h.sendBridgeTick();
    h.triggerMutations();
  }, 100);
  try {
    await waitFor(() => h.sentOverWs.some((m) => m.type === 'HELLO'));
    const start = Date.now();
    const promptPromise = h.getWs().onmessage({
      data: JSON.stringify({ type: 'PROMPT', id: 'p-throttled', text: 'Hello Enterprise', safeMode: false, thread: { mode: 'new' } })
    });

    const sawResponse = await waitFor(() => h.sentOverWs.some((m) => m.type === 'RESPONSE'), 10000);
    assert.ok(sawResponse, 'RESPONSE should arrive driven only by BRIDGE_TICK messages and mutations');
    await promptPromise;
    const elapsed = Date.now() - start;

    const response = h.sentOverWs.find((m) => m.type === 'RESPONSE');
    assert.ok(response, 'RESPONSE frame should be sent in a throttled tab');
    assert.equal(response.id, 'p-throttled');
    assert.equal(response.text, EXPECTED_ENTERPRISE_REPLY);
    assert.ok(elapsed >= 1000, `must not finish before the settle window elapses (Date.now-based), took ${elapsed}ms`);
    assert.ok(h.intervalStubCalls() >= 2, 'page intervals were registered but never fired (status + monitor)');
    assert.ok(h.mutationObservers.length >= 1, 'a MutationObserver should watch the conversation while monitoring');
    assert.ok(h.mutationObservers.some((o) => o.disconnected), 'observer disconnected after finishing');

    const signalTypes = h.runtimeMessages.map((m) => m.type);
    assert.ok(signalTypes.includes('BRIDGE_PROMPT_START'), 'content script told the background worker the prompt started');
    assert.ok(signalTypes.includes('BRIDGE_PROMPT_FINISH'), 'content script told the background worker the prompt finished');
    assert.ok(
      signalTypes.indexOf('BRIDGE_PROMPT_START') < signalTypes.indexOf('BRIDGE_PROMPT_FINISH'),
      'start signal precedes finish signal'
    );
  } finally {
    clearInterval(driver);
    h.cleanup();
  }
});

test('content.js reports visibilityState and focused on HELLO and on visibilitychange/focus/blur', async () => {
  const h = createContentHarness();
  try {
    await waitFor(() => h.sentOverWs.some((m) => m.type === 'HELLO'));
    const hello = h.sentOverWs.find((m) => m.type === 'HELLO');
    assert.equal(hello.visibilityState, 'visible');
    assert.equal(hello.focused, true);

    const lastStatus = () => [...h.sentOverWs].reverse().find((m) => m.type === 'STATUS');

    h.doc.visibilityState = 'hidden';
    h.doc.hasFocus = () => false;
    h.triggerDocumentEvent('visibilitychange');
    assert.equal(lastStatus().visibilityState, 'hidden');
    assert.equal(lastStatus().focused, false);

    h.doc.visibilityState = 'visible';
    h.triggerWindowEvent('blur');
    assert.equal(lastStatus().visibilityState, 'visible');
    assert.equal(lastStatus().focused, false);

    h.doc.hasFocus = () => true;
    h.triggerWindowEvent('focus');
    assert.equal(lastStatus().visibilityState, 'visible');
    assert.equal(lastStatus().focused, true);
  } finally {
    h.cleanup();
  }
});

/* ---------- enterprise-main.js (page data) ---------- */

test('enterprise-main.js answers getLatestAnswer from the last ucs-summary and ignores channel-less requests', () => {
  const { doc, body, Element } = createEnterpriseDomHarness();
  const listeners = {};
  const events = [];
  function FakeCustomEvent(type, init = {}) {
    this.type = type;
    this.detail = init ? init.detail : undefined;
  }
  const locationObj = new URL('https://vertexaisearch.cloud.google/us/home/cid/enterprise-123');
  const win = {
    location: locationObj,
    addEventListener: (type, fn) => {
      (listeners[type] = listeners[type] || []).push(fn);
    },
    removeEventListener: (type, fn) => {
      if (!listeners[type]) return;
      listeners[type] = listeners[type].filter((f) => f !== fn);
    },
    dispatchEvent: (event) => {
      events.push(event);
      for (const fn of [...(listeners[event.type] || [])]) fn(event);
      return true;
    }
  };
  const ctx = {
    window: win,
    document: doc,
    location: locationObj,
    CustomEvent: FakeCustomEvent,
    Event: FakeCustomEvent,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math,
    JSON,
    URL,
    Array,
    Set,
    Map,
    Promise,
    Object,
    String,
    Boolean,
    Number,
    Error
  };
  ctx.globalThis = ctx;

  const app = new Element('ucs-app');
  const appShadow = app.attachShadow();
  body.appendChild(app);

  function addSummary(turnId, answer, markdowns) {
    const host = new Element('ucs-summary');
    host.currentTurnId = turnId;
    host.answer = answer;
    const shadow = host.attachShadow();
    for (const md of markdowns) {
      const streamer = new Element('ucs-text-streamer');
      const streamerShadow = streamer.attachShadow();
      const respMd = new Element('ucs-response-markdown');
      respMd.markdown = md;
      streamerShadow.appendChild(respMd);
      shadow.appendChild(streamer);
    }
    appShadow.appendChild(host);
    return host;
  }

  addSummary(
    'turn-old',
    { state: 'SUCCEEDED', isPartial: false, hasError: false, segments: [{ text: 'old answer' }], requestId: 'turn-old' },
    ['old markdown']
  );
  // Latest turn: segments empty, so text must fall back to each
  // ucs-response-markdown's `markdown` property, in order.
  addSummary(
    'turn-new',
    { state: 'SUCCEEDED', isPartial: false, hasError: false, segments: [], requestId: 'req-new' },
    ['First part', '```tool_call\n{"name":"run_shell","arguments":{"command":"ls"}}\n```']
  );

  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(EXT_DIR, 'enterprise-main.js'), 'utf8'), ctx);

  const readyEvents = () => events.filter((e) => e.type === 'gemini-bridge:enterprise-main:ready');
  const responseEvents = () => events.filter((e) => e.type === 'gemini-bridge:enterprise-main:latestAnswer');
  assert.equal(readyEvents().length, 1, 'main script announces itself on load');
  const channelId = readyEvents()[0].detail.channelId;
  assert.equal(typeof channelId, 'string');
  assert.ok(channelId.length > 0);

  // Requests without the channel id (or with a wrong one) are ignored.
  win.dispatchEvent(
    new FakeCustomEvent('gemini-bridge:enterprise-main:getLatestAnswer', { detail: { requestId: 'bad-1' } })
  );
  win.dispatchEvent(
    new FakeCustomEvent('gemini-bridge:enterprise-main:getLatestAnswer', {
      detail: { channelId: 'not-the-channel', requestId: 'bad-2' }
    })
  );
  assert.equal(responseEvents().length, 0);

  win.dispatchEvent(
    new FakeCustomEvent('gemini-bridge:enterprise-main:getLatestAnswer', {
      detail: { channelId, requestId: 'good-1', action: 'getLatestAnswer' }
    })
  );
  assert.equal(responseEvents().length, 1);
  const detail = responseEvents()[0].detail;
  assert.equal(detail.requestId, 'good-1');
  assert.equal(detail.channelId, channelId);
  assert.equal(detail.found, true);
  assert.equal(detail.turnId, 'turn-new', 'currentTurnId wins over answer.requestId');
  assert.equal(detail.state, 'SUCCEEDED');
  assert.equal(detail.isPartial, false);
  assert.equal(detail.hasError, false);
  assert.equal(detail.hasAnswerData, true);
  assert.equal(detail.summaryCount, 2);
  assert.equal(detail.text, 'First part\n\n```tool_call\n{"name":"run_shell","arguments":{"command":"ls"}}\n```');
  // Every summary's identity is listed, in order, so the content script
  // can snapshot the pre-send answers and refuse them as "new" later.
  // (join-compare: payload arrays come from the vm realm, so
  // deepStrictEqual would fail on prototypes despite equal contents)
  assert.equal(detail.turnIds.join('|'), 'turn-old|turn-new');
  assert.equal(detail.summaryIds.length, 2);
  assert.equal(typeof detail.summaryIds[0], 'string');
  assert.equal(typeof detail.summaryIds[1], 'string');
  assert.notEqual(detail.summaryIds[0], detail.summaryIds[1], 'each summary element has its own stamp');
  assert.equal(detail.summaryId, detail.summaryIds[1], 'summaryId is the last summary stamp');

  // Stamps are stable per element across calls (same node, same stamp),
  // which is what lets a pre-send snapshot recognise the old answer.
  win.dispatchEvent(
    new FakeCustomEvent('gemini-bridge:enterprise-main:getLatestAnswer', {
      detail: { channelId, requestId: 'good-again', action: 'getLatestAnswer' }
    })
  );
  const again = responseEvents().find((e) => e.detail.requestId === 'good-again');
  assert.ok(again);
  assert.equal(again.detail.summaryIds.join('|'), detail.summaryIds.join('|'));
  assert.equal(again.detail.turnIds.join('|'), detail.turnIds.join('|'));

  // A probe re-announces the same channel (first-contact handshake for a
  // content script that loaded after the main-world one).
  win.dispatchEvent(new FakeCustomEvent('gemini-bridge:enterprise-main:probe', { detail: { source: 'test' } }));
  assert.equal(readyEvents().length, 2);
  assert.equal(readyEvents()[1].detail.channelId, channelId);
});

test('enterprise-main.js strips internal [[...]] markers from segments outside fences, never inside fences', () => {
  const { doc, body, Element } = createEnterpriseDomHarness();
  const listeners = {};
  const events = [];
  function FakeCustomEvent(type, init = {}) {
    this.type = type;
    this.detail = init ? init.detail : undefined;
  }
  const locationObj = new URL('https://vertexaisearch.cloud.google/us/home/cid/enterprise-123');
  const win = {
    location: locationObj,
    addEventListener: (type, fn) => {
      (listeners[type] = listeners[type] || []).push(fn);
    },
    removeEventListener: (type, fn) => {
      if (!listeners[type]) return;
      listeners[type] = listeners[type].filter((f) => f !== fn);
    },
    dispatchEvent: (event) => {
      events.push(event);
      for (const fn of [...(listeners[event.type] || [])]) fn(event);
      return true;
    }
  };
  const ctx = {
    window: win,
    document: doc,
    location: locationObj,
    CustomEvent: FakeCustomEvent,
    Event: FakeCustomEvent,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math,
    JSON,
    URL,
    Array,
    Set,
    Map,
    Promise,
    Object,
    String,
    Boolean,
    Number,
    Error
  };
  ctx.globalThis = ctx;

  const app = new Element('ucs-app');
  const appShadow = app.attachShadow();
  body.appendChild(app);

  const segment = [
    '',
    '[[section:Opening]]',
    'Opening prose [[section:List files in folder]] continues here.',
    '[[section:Check Disk Usage]]',
    'Middle line with [[citation:7]] and [[note]] inline.',
    '',
    '',
    '',
    '',
    'After blanks.',
    '```tool_call',
    '{"name":"run_shell","arguments":{"command":"echo [[section:keep]]"}}',
    '',
    '',
    '```',
    '```text',
    'other fence [[section:keep-other]] stays',
    '```',
    '~~~',
    'tilde fence [[section:keep-tilde]] stays',
    '~~~',
    'Closing prose [[section:Done]]tail.',
    '[[trailing-marker]]',
    '   '
  ].join('\n');
  const host = new Element('ucs-summary');
  host.currentTurnId = 'turn-markers';
  host.answer = {
    state: 'SUCCEEDED',
    isPartial: false,
    hasError: false,
    segments: [{ text: segment }],
    requestId: 'turn-markers'
  };
  appShadow.appendChild(host);
  const hostShadow = host.attachShadow();
  const fallbackRespMd = new Element('ucs-response-markdown');
  fallbackRespMd.markdown =
    'Fallback [[section:From Markdown]] prose.\n```tool_call\n{"name":"x","arguments":{"command":"echo [[section:keep]]"}}\n```';
  hostShadow.appendChild(fallbackRespMd);

  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(EXT_DIR, 'enterprise-main.js'), 'utf8'), ctx);

  const ready = events.find((e) => e.type === 'gemini-bridge:enterprise-main:ready');
  assert.ok(ready, 'main script announces itself on load');
  const channelId = ready.detail.channelId;

  win.dispatchEvent(
    new FakeCustomEvent('gemini-bridge:enterprise-main:getLatestAnswer', {
      detail: { channelId, requestId: 'markers-1', action: 'getLatestAnswer' }
    })
  );
  const responses = events.filter((e) => e.type === 'gemini-bridge:enterprise-main:latestAnswer');
  assert.equal(responses.length, 1);
  const expected = [
    'Opening prose continues here.',
    'Middle line with and inline.',
    '',
    'After blanks.',
    '```tool_call',
    '{"name":"run_shell","arguments":{"command":"echo [[section:keep]]"}}',
    '',
    '',
    '```',
    '```text',
    'other fence [[section:keep-other]] stays',
    '```',
    '~~~',
    'tilde fence [[section:keep-tilde]] stays',
    '~~~',
    'Closing prose tail.'
  ].join('\n');
  assert.equal(responses[0].detail.text, expected);
  const fenceBody = responses[0].detail.text
    .split('```tool_call\n')[1]
    .split('\n```')[0];
  assert.deepEqual(JSON.parse(fenceBody), {
    name: 'run_shell',
    arguments: { command: 'echo [[section:keep]]' }
  });

  // The markdown-property fallback (segments empty) is stripped too.
  host.answer = { state: 'SUCCEEDED', isPartial: false, hasError: false, segments: [], requestId: 'turn-markers' };
  win.dispatchEvent(
    new FakeCustomEvent('gemini-bridge:enterprise-main:getLatestAnswer', {
      detail: { channelId, requestId: 'markers-2', action: 'getLatestAnswer' }
    })
  );
  const fallbackResponses = events.filter(
    (e) => e.type === 'gemini-bridge:enterprise-main:latestAnswer' && e.detail.requestId === 'markers-2'
  );
  assert.equal(fallbackResponses.length, 1);
  assert.equal(
    fallbackResponses[0].detail.text,
    'Fallback prose.\n```tool_call\n{"name":"x","arguments":{"command":"echo [[section:keep]]"}}\n```'
  );
});

test('content.js uses the main-world answer.data when the DOM still shows a truncated tool_call', async () => {
  const h = createContentHarness({
    withMainWorld: true,
    mainWorldScenario: 'truncated-success',
    withFooter: false,
    mainWorldTransitionMs: 1500
  });
  try {
    await waitFor(() => h.sentOverWs.some((m) => m.type === 'HELLO'));
    const start = Date.now();
    const promptPromise = h.getWs().onmessage({
      data: JSON.stringify({ type: 'PROMPT', id: 'p-main-1', text: 'List /tmp/demo', safeMode: false, thread: { mode: 'new' } })
    });

    let responseAt = null;
    const sawResponse = await waitFor(() => {
      const found = h.sentOverWs.find((m) => m.type === 'RESPONSE');
      if (found) {
        responseAt = Date.now();
        return true;
      }
      return false;
    }, 10000);
    assert.ok(sawResponse, 'RESPONSE should arrive from page data even though the DOM stays truncated');
    await promptPromise;

    const response = h.sentOverWs.find((m) => m.type === 'RESPONSE');
    assert.equal(response.id, 'p-main-1');
    assert.equal(response.text, EXPECTED_MAIN_WORLD_REPLY);
    const fenceBody = response.text.replace(/^```tool_call\n/, '').replace(/\n```$/, '');
    assert.deepEqual(JSON.parse(fenceBody), { name: 'run_shell', arguments: { command: 'ls -la /tmp/demo' } });
    assert.equal(h.footerAppearedAt(), null, 'completion did not wait for an answer footer');
    assert.ok(h.mainWorldTransitionedAt() !== null, 'answer flipped partial -> SUCCEEDED');
    assert.ok(responseAt >= h.mainWorldTransitionedAt() - 100, 'must not finish on the partial answer');
    assert.ok(Date.now() - start < 8000, 'must not fall through to the 8s DOM settle');

    const logs = sourceLogs(h);
    assert.equal(logs.length, 1);
    assert.match(logs[0].log, /reply source=answer-data/);
  } finally {
    h.cleanup();
  }
});

test('content.js waits for follow-up chips only when the reply holds no command', async () => {
  // The fake page never shows a chip, so a wait lasts the whole limit.
  const waited = async (mainWorldScenario) => {
    const h = createContentHarness({ withMainWorld: true, mainWorldScenario, withFooter: false });
    try {
      await waitFor(() => h.sentOverWs.some((m) => m.type === 'HELLO'));
      const done = h.getWs().onmessage({
        data: JSON.stringify({
          type: 'PROMPT', id: 'p-chips', text: 'Go on', safeMode: false, thread: { mode: 'new' },
          wantSuggestions: true, suggestionsWaitMs: 4000
        })
      });
      await waitFor(() => sourceLogs(h).length > 0, 15000);
      const read = Date.now(); // the reply is complete here
      await done;
      assert.ok(h.sentOverWs.some((m) => m.type === 'RESPONSE'));
      return Date.now() - read;
    } finally {
      h.cleanup();
    }
  };
  const [command, answer] = await Promise.all([waited('truncated-success'), waited('plain')]);
  assert.ok(command < 2000, `waited ${command} ms after a command`);
  assert.ok(answer >= 3500, `waited only ${answer} ms after an answer`);
});

test('content.js (main world) joins multi-segment answers in order', async () => {
  const h = createContentHarness({
    withMainWorld: true,
    mainWorldScenario: 'multi-segment',
    withFooter: false,
    mainWorldTransitionMs: 1200
  });
  try {
    await waitFor(() => h.sentOverWs.some((m) => m.type === 'HELLO'));
    const promptPromise = h.getWs().onmessage({
      data: JSON.stringify({ type: 'PROMPT', id: 'p-main-multi', text: 'List the files in /tmp/demo', safeMode: false, thread: { mode: 'new' } })
    });
    const sawResponse = await waitFor(() => h.sentOverWs.some((m) => m.type === 'RESPONSE'), 10000);
    assert.ok(sawResponse);
    await promptPromise;

    const response = h.sentOverWs.find((m) => m.type === 'RESPONSE');
    assert.equal(response.id, 'p-main-multi');
    assert.equal(response.text, EXPECTED_MULTIPART_REPLY);
    const logs = sourceLogs(h);
    assert.equal(logs.length, 1);
    assert.match(logs[0].log, /reply source=answer-data/);
  } finally {
    h.cleanup();
  }
});

test('content.js (main world) strips internal markers from answer-data prose but keeps fences byte-exact', async () => {
  const h = createContentHarness({
    withMainWorld: true,
    mainWorldScenario: 'markers',
    withFooter: false,
    mainWorldTransitionMs: 1200
  });
  try {
    await waitFor(() => h.sentOverWs.some((m) => m.type === 'HELLO'));
    const promptPromise = h.getWs().onmessage({
      data: JSON.stringify({ type: 'PROMPT', id: 'p-main-markers', text: 'List the files in /tmp/demo', safeMode: false, thread: { mode: 'new' } })
    });
    const sawResponse = await waitFor(() => h.sentOverWs.some((m) => m.type === 'RESPONSE'), 10000);
    assert.ok(sawResponse);
    await promptPromise;

    const response = h.sentOverWs.find((m) => m.type === 'RESPONSE');
    assert.equal(response.id, 'p-main-markers');
    const expected = [
      'ฉันจะตรวจสอบรายการไฟล์ในโฟลเดอร์ที่กำหนดให้ครับ',
      '',
      'เสร็จแล้ว ครับ',
      '',
      '```tool_call',
      '{"name": "run_shell", "arguments": {"command": "echo [[section:keep]] && ls -la /tmp/demo"}}',
      '```',
      '',
      '```text',
      'keep [[section:keep-other]] and [[note]] in fence',
      '```'
    ].join('\n');
    assert.equal(response.text, expected);
    const fenceBody = response.text.replace(/^[\s\S]*?```tool_call\n/, '').split('\n```')[0];
    assert.deepEqual(JSON.parse(fenceBody), {
      name: 'run_shell',
      arguments: { command: 'echo [[section:keep]] && ls -la /tmp/demo' }
    });
    const logs = sourceLogs(h);
    assert.equal(logs.length, 1);
    assert.match(logs[0].log, /reply source=answer-data/);
  } finally {
    h.cleanup();
  }
});

test('content.js (main world) falls back to ucs-response-markdown.markdown when segments are empty', async () => {
  const h = createContentHarness({
    withMainWorld: true,
    mainWorldScenario: 'markdown-fallback',
    withFooter: false,
    mainWorldTransitionMs: 1200
  });
  try {
    await waitFor(() => h.sentOverWs.some((m) => m.type === 'HELLO'));
    const promptPromise = h.getWs().onmessage({
      data: JSON.stringify({ type: 'PROMPT', id: 'p-main-md', text: 'List /tmp/demo', safeMode: false, thread: { mode: 'new' } })
    });
    const sawResponse = await waitFor(() => h.sentOverWs.some((m) => m.type === 'RESPONSE'), 10000);
    assert.ok(sawResponse);
    await promptPromise;

    const response = h.sentOverWs.find((m) => m.type === 'RESPONSE');
    assert.equal(response.id, 'p-main-md');
    assert.equal(response.text, EXPECTED_MAIN_WORLD_REPLY);
  } finally {
    h.cleanup();
  }
});

test('content.js (main world) returns an error result, not a hang, when the answer hasError', async () => {
  const h = createContentHarness({
    withMainWorld: true,
    mainWorldScenario: 'error',
    withFooter: false,
    mainWorldTransitionMs: 1200
  });
  try {
    await waitFor(() => h.sentOverWs.some((m) => m.type === 'HELLO'));
    const start = Date.now();
    const promptPromise = h.getWs().onmessage({
      data: JSON.stringify({ type: 'PROMPT', id: 'p-main-error', text: 'Say something', safeMode: false, thread: { mode: 'new' } })
    });
    const sawError = await waitFor(() => h.sentOverWs.some((m) => m.type === 'ERROR' && m.id === 'p-main-error'), 10000);
    assert.ok(sawError, 'ERROR frame should arrive instead of hanging on the failed answer');
    await promptPromise;
    const elapsed = Date.now() - start;

    const error = h.sentOverWs.find((m) => m.type === 'ERROR' && m.id === 'p-main-error');
    assert.match(error.message, /reported an error/);
    assert.equal(h.sentOverWs.some((m) => m.type === 'RESPONSE'), false);
    assert.ok(elapsed < 8000, `error should finish promptly, took ${elapsed}ms`);
    const logs = sourceLogs(h);
    assert.equal(logs.length, 1);
    assert.match(logs[0].log, /reply source=answer-data/);
  } finally {
    h.cleanup();
  }
});

test('enterprise-main.js reports banned + answerSkippedReasons for a policy-blocked summary', () => {
  const { doc, body, Element } = createEnterpriseDomHarness();
  const listeners = {};
  const events = [];
  function FakeCustomEvent(type, init = {}) {
    this.type = type;
    this.detail = init ? init.detail : undefined;
  }
  const locationObj = new URL('https://vertexaisearch.cloud.google/us/home/cid/enterprise-123');
  const win = {
    location: locationObj,
    addEventListener: (type, fn) => {
      (listeners[type] = listeners[type] || []).push(fn);
    },
    removeEventListener: (type, fn) => {
      if (!listeners[type]) return;
      listeners[type] = listeners[type].filter((f) => f !== fn);
    },
    dispatchEvent: (event) => {
      events.push(event);
      for (const fn of [...(listeners[event.type] || [])]) fn(event);
      return true;
    }
  };
  const ctx = {
    window: win,
    document: doc,
    location: locationObj,
    CustomEvent: FakeCustomEvent,
    Event: FakeCustomEvent,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math,
    JSON,
    URL,
    Array,
    Set,
    Map,
    Promise,
    Object,
    String,
    Boolean,
    Number,
    Error
  };
  ctx.globalThis = ctx;

  const app = new Element('ucs-app');
  const appShadow = app.attachShadow();
  body.appendChild(app);

  const host = new Element('ucs-summary');
  host.currentTurnId = 'turn-banned';
  host.answer = {
    hasError: false,
    segments: [],
    answerSkippedReasons: ['CUSTOMER_POLICY_VIOLATION']
  };
  const hostShadow = host.attachShadow();
  const banned = new Element('ucs-banned-answer');
  banned.textContent =
    'warning Violation Gemini Enterprise cannot reply as the input prompt is a security policy violation';
  hostShadow.appendChild(banned);
  appShadow.appendChild(host);

  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(EXT_DIR, 'enterprise-main.js'), 'utf8'), ctx);

  const ready = events.find((e) => e.type === 'gemini-bridge:enterprise-main:ready');
  assert.ok(ready, 'main script announces itself on load');
  const channelId = ready.detail.channelId;

  win.dispatchEvent(
    new FakeCustomEvent('gemini-bridge:enterprise-main:getLatestAnswer', {
      detail: { channelId, requestId: 'banned-1', action: 'getLatestAnswer' }
    })
  );
  const responses = events.filter((e) => e.type === 'gemini-bridge:enterprise-main:latestAnswer');
  assert.equal(responses.length, 1);
  const detail = responses[0].detail;
  assert.equal(detail.found, true);
  assert.equal(detail.banned, true);
  assert.equal(detail.answerSkippedReasons.join('|'), 'CUSTOMER_POLICY_VIOLATION');
  assert.equal(detail.state, null, 'banned answers carry no state');
  assert.equal(detail.hasError, false);
  assert.equal(detail.hasAnswerData, true);
  assert.equal(detail.summaryCount, 1);
});

test('content.js (main world) finishes fast with content_policy when the new answer is banned/skipped', async () => {
  const h = createContentHarness({
    withMainWorld: true,
    mainWorldScenario: 'banned',
    withFooter: false,
    mainWorldTransitionMs: 1200
  });
  try {
    await waitFor(() => h.sentOverWs.some((m) => m.type === 'HELLO'));
    const start = Date.now();
    const promptPromise = h.getWs().onmessage({
      data: JSON.stringify({ type: 'PROMPT', id: 'p-banned', text: 'Say something with a secret', safeMode: false, thread: { mode: 'new' } })
    });
    const sawError = await waitFor(() => h.sentOverWs.some((m) => m.type === 'ERROR' && m.id === 'p-banned'), 10000);
    assert.ok(sawError, 'ERROR frame should arrive instead of hanging on the banned answer');
    await promptPromise;
    const elapsed = Date.now() - start;

    const error = h.sentOverWs.find((m) => m.type === 'ERROR' && m.id === 'p-banned');
    assert.equal(error.errorType, 'content_policy');
    assert.equal(error.code, 'content_policy');
    assert.equal((error.answerSkippedReasons || []).join('|'), 'CUSTOMER_POLICY_VIOLATION');
    assert.equal((error.reasons || []).join('|'), 'CUSTOMER_POLICY_VIOLATION');
    assert.match(error.message, /blocked the prompt \(CUSTOMER_POLICY_VIOLATION\)/);
    assert.match(error.message, /credentials or personal data/);
    assert.equal(h.sentOverWs.some((m) => m.type === 'RESPONSE'), false);
    assert.ok(elapsed < 8000, `policy block should finish promptly, took ${elapsed}ms`);
    const logs = sourceLogs(h);
    assert.equal(logs.length, 1);
    assert.match(logs[0].log, /reply source=answer-data/);
  } finally {
    h.cleanup();
  }
});

test('content.js (DOM fallback) finishes fast with content_policy when a ucs-banned-answer appears, no main world', async () => {
  const h = createContentHarness({
    withMainWorld: false,
    mainWorldScenario: 'banned',
    withFooter: false,
    mainWorldTransitionMs: 1200
  });
  try {
    await waitFor(() => h.sentOverWs.some((m) => m.type === 'HELLO'));
    const start = Date.now();
    const promptPromise = h.getWs().onmessage({
      data: JSON.stringify({ type: 'PROMPT', id: 'p-banned-dom', text: 'Say something with a secret', safeMode: false, thread: { mode: 'new' } })
    });
    const sawError = await waitFor(() => h.sentOverWs.some((m) => m.type === 'ERROR' && m.id === 'p-banned-dom'), 10000);
    assert.ok(sawError, 'ERROR frame should arrive via the DOM banned-answer path');
    await promptPromise;
    const elapsed = Date.now() - start;

    const error = h.sentOverWs.find((m) => m.type === 'ERROR' && m.id === 'p-banned-dom');
    assert.equal(error.errorType, 'content_policy');
    assert.match(error.message, /blocked the prompt/);
    assert.match(error.message, /credentials or personal data/);
    assert.equal(h.sentOverWs.some((m) => m.type === 'RESPONSE'), false);
    assert.ok(elapsed < 8000, `DOM policy block should finish promptly, took ${elapsed}ms`);
    const logs = sourceLogs(h);
    assert.equal(logs.length, 1);
    assert.match(logs[0].log, /reply source=dom/);
  } finally {
    h.cleanup();
  }
});

test('enterprise-main.js reports usageLimit title/body for a quota-blocked summary', () => {
  const { doc, body, Element } = createEnterpriseDomHarness();
  const listeners = {};
  const events = [];
  function FakeCustomEvent(type, init = {}) {
    this.type = type;
    this.detail = init ? init.detail : undefined;
  }
  const locationObj = new URL('https://vertexaisearch.cloud.google/us/home/cid/enterprise-123');
  const win = {
    location: locationObj,
    addEventListener: (type, fn) => {
      (listeners[type] = listeners[type] || []).push(fn);
    },
    removeEventListener: (type, fn) => {
      if (!listeners[type]) return;
      listeners[type] = listeners[type].filter((f) => f !== fn);
    },
    dispatchEvent: (event) => {
      events.push(event);
      for (const fn of [...(listeners[event.type] || [])]) fn(event);
      return true;
    }
  };
  const ctx = {
    window: win,
    document: doc,
    location: locationObj,
    CustomEvent: FakeCustomEvent,
    Event: FakeCustomEvent,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math,
    JSON,
    URL,
    Array,
    Set,
    Map,
    Promise,
    Object,
    String,
    Boolean,
    Number,
    Error
  };
  ctx.globalThis = ctx;

  const app = new Element('ucs-app');
  const appShadow = app.attachShadow();
  body.appendChild(app);

  const host = new Element('ucs-summary');
  host.currentTurnId = 'turn-quota';
  host.answer = { state: 'FAILED', isPartial: false, hasError: true, segments: [], requestId: 'turn-quota' };
  const hostShadow = host.attachShadow();
  const card = new Element('ucs-usage-limit-card', { class: 'user-quota-card' });
  const cardShadow = card.attachShadow();
  const titleEl = new Element('div', { class: 'title' });
  titleEl.textContent = 'ถึงขีดจำกัดโควต้าของผู้ใช้แล้ว';
  cardShadow.appendChild(titleEl);
  const bodyEl = new Element('div', { class: 'body' });
  bodyEl.textContent = 'คุณใช้งานฟีเจอร์นี้ถึงขีดจำกัดการใช้งานต่อวันแล้ว';
  cardShadow.appendChild(bodyEl);
  hostShadow.appendChild(card);
  appShadow.appendChild(host);

  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(EXT_DIR, 'enterprise-main.js'), 'utf8'), ctx);

  const ready = events.find((e) => e.type === 'gemini-bridge:enterprise-main:ready');
  assert.ok(ready, 'main script announces itself on load');
  const channelId = ready.detail.channelId;

  win.dispatchEvent(
    new FakeCustomEvent('gemini-bridge:enterprise-main:getLatestAnswer', {
      detail: { channelId, requestId: 'quota-1', action: 'getLatestAnswer' }
    })
  );
  const responses = events.filter((e) => e.type === 'gemini-bridge:enterprise-main:latestAnswer');
  assert.equal(responses.length, 1);
  const detail = responses[0].detail;
  assert.equal(detail.found, true);
  assert.equal(detail.usageLimit.title, 'ถึงขีดจำกัดโควต้าของผู้ใช้แล้ว');
  assert.equal(detail.usageLimit.body, 'คุณใช้งานฟีเจอร์นี้ถึงขีดจำกัดการใช้งานต่อวันแล้ว');
  assert.equal(detail.state, 'FAILED');
  assert.equal(detail.hasError, true);
});

test('content.js (main world) finishes fast with quota_exceeded when the new answer is quota-blocked', async () => {
  const h = createContentHarness({
    withMainWorld: true,
    mainWorldScenario: 'quota',
    withFooter: false,
    mainWorldTransitionMs: 1200
  });
  try {
    await waitFor(() => h.sentOverWs.some((m) => m.type === 'HELLO'));
    const start = Date.now();
    const promptPromise = h.getWs().onmessage({
      data: JSON.stringify({ type: 'PROMPT', id: 'p-quota', text: 'Say something', safeMode: false, thread: { mode: 'new' } })
    });
    const sawError = await waitFor(() => h.sentOverWs.some((m) => m.type === 'ERROR' && m.id === 'p-quota'), 10000);
    assert.ok(sawError, 'ERROR frame should arrive instead of the generic FAILED error');
    await promptPromise;
    const elapsed = Date.now() - start;

    const error = h.sentOverWs.find((m) => m.type === 'ERROR' && m.id === 'p-quota');
    assert.equal(error.errorType, 'quota_exceeded');
    assert.equal(error.code, 'quota_exceeded');
    assert.match(error.message, /ถึงขีดจำกัดโควต้าของผู้ใช้แล้ว: คุณใช้งานฟีเจอร์นี้ถึงขีดจำกัดการใช้งานต่อวันแล้ว/);
    assert.equal(h.sentOverWs.some((m) => m.type === 'RESPONSE'), false);
    assert.ok(elapsed < 8000, `quota block should finish promptly, took ${elapsed}ms`);
    const logs = sourceLogs(h);
    assert.equal(logs.length, 1);
    assert.match(logs[0].log, /reply source=answer-data/);
  } finally {
    h.cleanup();
  }
});

test('content.js (DOM fallback) finishes fast with quota_exceeded when a ucs-usage-limit-card appears, no main world', async () => {
  const h = createContentHarness({
    withMainWorld: false,
    mainWorldScenario: 'quota',
    withFooter: false,
    mainWorldTransitionMs: 1200
  });
  try {
    await waitFor(() => h.sentOverWs.some((m) => m.type === 'HELLO'));
    const start = Date.now();
    const promptPromise = h.getWs().onmessage({
      data: JSON.stringify({ type: 'PROMPT', id: 'p-quota-dom', text: 'Say something', safeMode: false, thread: { mode: 'new' } })
    });
    const sawError = await waitFor(() => h.sentOverWs.some((m) => m.type === 'ERROR' && m.id === 'p-quota-dom'), 10000);
    assert.ok(sawError, 'ERROR frame should arrive via the DOM usage-limit path');
    await promptPromise;
    const elapsed = Date.now() - start;

    const error = h.sentOverWs.find((m) => m.type === 'ERROR' && m.id === 'p-quota-dom');
    assert.equal(error.errorType, 'quota_exceeded');
    assert.equal(error.code, 'quota_exceeded');
    assert.match(error.message, /ถึงขีดจำกัดโควต้าของผู้ใช้แล้ว: คุณใช้งานฟีเจอร์นี้ถึงขีดจำกัดการใช้งานต่อวันแล้ว/);
    assert.equal(h.sentOverWs.some((m) => m.type === 'RESPONSE'), false);
    assert.ok(elapsed < 8000, `DOM quota block should finish promptly, took ${elapsed}ms`);
    const logs = sourceLogs(h);
    assert.equal(logs.length, 1);
    assert.match(logs[0].log, /reply source=dom/);
  } finally {
    h.cleanup();
  }
});

/* ---------- Enterprise model selection (desiredModel) ---------- */

test('content.js clicks the requested Enterprise model before injecting the prompt and reports it', async () => {
  const h = createContentHarness();
  try {
    await waitFor(() => h.sentOverWs.some((m) => m.type === 'HELLO'));
    await h.getWs().onmessage({
      data: JSON.stringify({
        type: 'PROMPT',
        id: 'p-model-carbon',
        text: 'Hello Carbon',
        safeMode: false,
        thread: { mode: 'current' },
        desiredModel: 'carbon'
      })
    });
    assert.deepEqual(h.modelClicks, ['Gemini 4 Carbon']);
    assert.equal(h.selectedMockModel(), 'Gemini 4 Carbon');
    const clickAt = h.eventOrder.findIndex((e) => e.type === 'model-click');
    const submitAt = h.eventOrder.findIndex((e) => e.type === 'submit');
    assert.ok(clickAt !== -1 && submitAt !== -1 && clickAt < submitAt, `model click must precede submission: ${JSON.stringify(h.eventOrder)}`);
    assert.equal(h.submittedPrompt(), 'Hello Carbon');
    const response = h.sentOverWs.find((m) => m.type === 'RESPONSE');
    assert.ok(response, 'RESPONSE frame should be sent');
    assert.equal(response.model, 'Gemini 4 Carbon');
    const status = h.sentOverWs.filter((m) => m.type === 'STATUS' && m.model === 'Gemini 4 Carbon');
    assert.ok(status.length >= 1, 'a STATUS frame should report the new model');
  } finally {
    h.cleanup();
  }
});

test('content.js does not click when the requested Enterprise model is already selected', async () => {
  const h = createContentHarness({ selectedModel: 'Gemini 4 Carbon' });
  try {
    await waitFor(() => h.sentOverWs.some((m) => m.type === 'HELLO'));
    await h.getWs().onmessage({
      data: JSON.stringify({
        type: 'PROMPT',
        id: 'p-model-same',
        text: 'Hello again',
        safeMode: false,
        thread: { mode: 'new' },
        desiredModel: 'carbon'
      })
    });
    assert.deepEqual(h.modelClicks, []);
    assert.equal(h.submittedPrompt(), 'Hello again');
    assert.ok(h.sentOverWs.some((m) => m.type === 'RESPONSE'), 'prompt still completes');
  } finally {
    h.cleanup();
  }
});

test('content.js fails an unknown Enterprise variant with the available models and never submits', async () => {
  const h = createContentHarness();
  try {
    await waitFor(() => h.sentOverWs.some((m) => m.type === 'HELLO'));
    await h.getWs().onmessage({
      data: JSON.stringify({
        type: 'PROMPT',
        id: 'p-model-unknown',
        text: 'Hello?',
        safeMode: false,
        thread: { mode: 'new' },
        desiredModel: 'unobtainium'
      })
    });
    const error = h.sentOverWs.find((m) => m.type === 'ERROR' && m.id === 'p-model-unknown');
    assert.ok(error, 'unknown variant should fail the prompt with an ERROR frame');
    assert.match(error.message, /Unknown Gemini Enterprise model "unobtainium"/);
    assert.match(error.message, /Available models:/);
    assert.match(error.message, /Gemini 4 Carbon/);
    assert.match(error.message, /Gemini 3\.8 Flash/);
    assert.match(error.message, /Auto/);
    assert.equal(h.submittedPrompt(), '');
    assert.deepEqual(h.modelClicks, []);
    assert.equal(h.sentOverWs.some((m) => m.type === 'RESPONSE'), false);
  } finally {
    h.cleanup();
  }
});

test('content.js makes no model click for plain gemini-enterprise prompts', async () => {
  for (const extra of [{}, { desiredModel: 'gemini-enterprise' }]) {
    const h = createContentHarness();
    try {
      await waitFor(() => h.sentOverWs.some((m) => m.type === 'HELLO'));
      await h.getWs().onmessage({
        data: JSON.stringify({
          type: 'PROMPT',
          id: 'p-model-plain',
          text: 'Plain hello',
          safeMode: false,
          thread: { mode: 'new' },
          ...extra
        })
      });
      assert.deepEqual(h.modelClicks, [], `no click expected for ${JSON.stringify(extra)}`);
      assert.equal(h.submittedPrompt(), 'Plain hello');
      assert.ok(h.sentOverWs.some((m) => m.type === 'RESPONSE'));
    } finally {
      h.cleanup();
    }
  }
});

test('content.js opens the model menu with the trigger when a direct item click does not take', async () => {
  const h = createContentHarness({ directModelClickWorks: false });
  try {
    await waitFor(() => h.sentOverWs.some((m) => m.type === 'HELLO'));
    await h.getWs().onmessage({
      data: JSON.stringify({
        type: 'PROMPT',
        id: 'p-model-trigger',
        text: 'Argon please',
        safeMode: false,
        thread: { mode: 'new' },
        desiredModel: 'argon'
      })
    });
    assert.ok(h.modelState.triggerClicks >= 1, 'trigger should open the menu');
    assert.equal(h.selectedMockModel(), 'Gemini 4 Argon');
    assert.ok(h.modelClicks.includes('Gemini 4 Argon'));
    const lastClickAt = h.eventOrder.map((e) => e.type).lastIndexOf('model-click');
    const submitAt = h.eventOrder.findIndex((e) => e.type === 'submit');
    assert.ok(lastClickAt !== -1 && submitAt !== -1 && lastClickAt < submitAt, 'selection precedes submission');
    const response = h.sentOverWs.find((m) => m.type === 'RESPONSE');
    assert.equal(response.model, 'Gemini 4 Argon');
  } finally {
    h.cleanup();
  }
});

test('content.js loosely matches flash/pro variants to the versioned menu items', async () => {
  for (const [desiredModel, label] of [
    ['flash', 'Gemini 3.8 Flash'],
    ['3.5-flash', 'Gemini 3.5 Flash'],
    ['3.1-pro', 'Gemini 3.1 Pro · Preview']
  ]) {
    const h = createContentHarness();
    try {
      await waitFor(() => h.sentOverWs.some((m) => m.type === 'HELLO'));
      await h.getWs().onmessage({
        data: JSON.stringify({
          type: 'PROMPT',
          id: `p-model-${desiredModel}`,
          text: 'Versioned hello',
          safeMode: false,
          thread: { mode: 'new' },
          desiredModel
        })
      });
      assert.deepEqual(h.modelClicks, [label], `desiredModel ${desiredModel}`);
      const response = h.sentOverWs.find((m) => m.type === 'RESPONSE');
      assert.equal(response.model, label);
    } finally {
      h.cleanup();
    }
  }
});

/* ---------- Stale-answer regression (crossed replies) ---------- */

const OLD_TITLE_TEXT = 'การทำงานของ script บน server';

test('content.js never returns the previous SUCCEEDED answer as the new reply (same chat, answer-data)', async () => {
  const h = createContentHarness({
    withMainWorld: true,
    mainWorldScenario: 'truncated-success',
    withFooter: false,
    mainWorldTransitionMs: 1500,
    // The previous request's finished answer is still on the page, and
    // the new turn only renders 1.2s after submit: the monitor runs
    // for a while with nothing but the old SUCCEEDED answer present.
    preExistingAnswer: { text: OLD_TITLE_TEXT, turnId: 'turn-old-title' },
    newTurnDelayMs: 1200
  });
  try {
    await waitFor(() => h.sentOverWs.some((m) => m.type === 'HELLO'));
    const promptPromise = h.getWs().onmessage({
      data: JSON.stringify({ type: 'PROMPT', id: 'p-stale-current', text: 'Do the real task', safeMode: false, thread: { mode: 'current' } })
    });
    let responseAt = null;
    const sawResponse = await waitFor(() => {
      const found = h.sentOverWs.find((m) => m.type === 'RESPONSE');
      if (found) {
        responseAt = Date.now();
        return true;
      }
      return false;
    }, 15000);
    assert.ok(sawResponse, 'RESPONSE should arrive once the new answer succeeds');
    await promptPromise;

    const response = h.sentOverWs.find((m) => m.type === 'RESPONSE');
    assert.equal(response.id, 'p-stale-current');
    assert.equal(response.text, EXPECTED_MAIN_WORLD_REPLY, 'must return the new answer, not the previous one');
    assert.notEqual(response.text, OLD_TITLE_TEXT);
    assert.ok(h.mainWorldTransitionedAt() !== null, 'new answer flipped partial -> SUCCEEDED');
    assert.ok(responseAt >= h.mainWorldTransitionedAt() - 100, 'must not finish on the old SUCCEEDED answer before the new one succeeds');
    const logs = sourceLogs(h);
    assert.equal(logs.length, 1);
    assert.match(logs[0].log, /reply source=answer-data/);
  } finally {
    h.cleanup();
  }
});

test('content.js thread=new: a lingering previous-chat summary reappearing after the baseline is never returned (answer-data)', async () => {
  const h = createContentHarness({
    withMainWorld: true,
    mainWorldScenario: 'truncated-success',
    withFooter: false,
    mainWorldTransitionMs: 1500,
    preExistingAnswer: { text: OLD_TITLE_TEXT, turnId: 'turn-old-title' },
    withNewChatButton: true,
    // The new-chat click clears the old turn; the SPA puts it back when
    // the prompt is injected, i.e. AFTER the pre-inject baseline was
    // taken (blank chat, no turnId, count 0). Only the snapshot taken
    // right before send can tell this old answer from a new one.
    reattachPreExistingOnInject: true,
    newTurnDelayMs: 1800
  });
  try {
    await waitFor(() => h.sentOverWs.some((m) => m.type === 'HELLO'));
    const promptPromise = h.getWs().onmessage({
      data: JSON.stringify({ type: 'PROMPT', id: 'p-stale-new', text: 'Do the real task', safeMode: false, thread: { mode: 'new' } })
    });
    let responseAt = null;
    const sawResponse = await waitFor(() => {
      const found = h.sentOverWs.find((m) => m.type === 'RESPONSE');
      if (found) {
        responseAt = Date.now();
        return true;
      }
      return false;
    }, 20000);
    assert.ok(sawResponse, 'RESPONSE should arrive once the new answer succeeds');
    await promptPromise;

    const response = h.sentOverWs.find((m) => m.type === 'RESPONSE');
    assert.equal(response.id, 'p-stale-new');
    assert.equal(response.text, EXPECTED_MAIN_WORLD_REPLY, 'thread=new must not return the lingering previous-chat answer');
    assert.notEqual(response.text, OLD_TITLE_TEXT);
    assert.ok(h.mainWorldTransitionedAt() !== null, 'new answer flipped partial -> SUCCEEDED');
    assert.ok(responseAt >= h.mainWorldTransitionedAt() - 100, 'must not finish on the lingering answer before the new one succeeds');
    const logs = sourceLogs(h);
    assert.equal(logs.length, 1);
    assert.match(logs[0].log, /reply source=answer-data/);
  } finally {
    h.cleanup();
  }
});

test('content.js thread=new: a lingering previous-chat summary reappearing after the baseline is never returned (DOM path)', async () => {
  const h = createContentHarness({
    // No main-world script: the DOM/count/text path must also refuse
    // the reappeared previous answer (its element existed at send time).
    preExistingAnswer: { text: OLD_TITLE_TEXT, turnId: 'turn-old-title' },
    withNewChatButton: true,
    reattachPreExistingOnInject: true,
    newTurnDelayMs: 3500
  });
  try {
    await waitFor(() => h.sentOverWs.some((m) => m.type === 'HELLO'));
    const promptPromise = h.getWs().onmessage({
      data: JSON.stringify({ type: 'PROMPT', id: 'p-stale-dom', text: 'Do the real task', safeMode: false, thread: { mode: 'new' } })
    });
    const sawResponse = await waitFor(() => h.sentOverWs.some((m) => m.type === 'RESPONSE'), 20000);
    assert.ok(sawResponse, 'RESPONSE should arrive once the new DOM answer renders');
    await promptPromise;

    const response = h.sentOverWs.find((m) => m.type === 'RESPONSE');
    assert.equal(response.id, 'p-stale-dom');
    assert.equal(response.text, EXPECTED_ENTERPRISE_REPLY, 'DOM path must return the new answer, not the lingering one');
    assert.notEqual(response.text, OLD_TITLE_TEXT);
    const logs = sourceLogs(h);
    assert.equal(logs.length, 1);
    assert.match(logs[0].log, /reply source=dom/);
  } finally {
    h.cleanup();
  }
});

/* ---------------- auth.cloud.google/select-session auto-selection ---------------- */

test('manifest.json grants auth.cloud.google host permissions and registers auth-select-session.js as an isolated content script', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8'));
  assert.ok(manifest.host_permissions.includes('https://auth.cloud.google/*'));
  assert.ok(manifest.host_permissions.includes('https://*.auth.cloud.google/*'));

  assert.ok(fs.existsSync(path.join(EXT_DIR, 'auth-select-session.js')));
  const entry = manifest.content_scripts.find((s) => (s.js || []).includes('auth-select-session.js'));
  assert.ok(entry, 'auth-select-session.js must be registered');
  assert.equal(entry.world, undefined, 'auth-select-session.js runs in the isolated world');
  assert.equal(entry.run_at, 'document_idle');
  assert.ok(entry.matches.includes('https://auth.cloud.google/select-session*'));
  assert.ok(entry.matches.includes('https://*.auth.cloud.google/select-session*'));

  // Existing registrations stay untouched: content.js first, one MAIN world script.
  assert.ok(manifest.content_scripts[0].js.includes('content.js'));
  const mainScripts = manifest.content_scripts.filter((s) => s.world === 'MAIN');
  assert.equal(mainScripts.length, 1);
  assert.deepEqual(mainScripts[0].js, ['enterprise-main.js']);
});

test('background.js stores a normalized ENTERPRISE_LAST_ACCOUNT and validates the sender host', async () => {
  const h = createBackgroundHarness();

  const reply = await h.sendRuntimeMessage({
    type: 'ENTERPRISE_LAST_ACCOUNT',
    platform: 'Gemini Enterprise',
    account: {
      label: '  Test User A   user-a@example.com ',
      name: ' Test User A ',
      email: ' user-a@example.com ',
      id: ' 000000000000000000001 ',
      updatedAt: 111
    }
  });
  assert.equal(reply.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(h.storageData.enterpriseLastAccount)), {
    label: 'Test User A user-a@example.com',
    name: 'Test User A',
    email: 'user-a@example.com',
    id: '000000000000000000001',
    updatedAt: 111
  });

  const authReply = await h.sendRuntimeMessage(
    { type: 'ENTERPRISE_LAST_ACCOUNT', account: { name: 'Test User B', email: 'user-b@example.com' } },
    { tab: { id: 5, url: 'https://auth.cloud.google/select-session' } }
  );
  assert.equal(authReply.ok, true);
  assert.equal(h.storageData.enterpriseLastAccount.name, 'Test User B');

  const enterpriseReply = await h.sendRuntimeMessage(
    { type: 'ENTERPRISE_LAST_ACCOUNT', account: { name: 'Test User A' } },
    { tab: { id: 6, url: 'https://vertexaisearch.cloud.google/us/home/cid/abc-123' } }
  );
  assert.equal(enterpriseReply.ok, true);
  assert.equal(h.storageData.enterpriseLastAccount.name, 'Test User A');

  const untrusted = await h.sendRuntimeMessage(
    { type: 'ENTERPRISE_LAST_ACCOUNT', account: { name: 'Test User C' } },
    { tab: { id: 7, url: 'https://example.com/' } }
  );
  assert.equal(untrusted.ok, false);
  assert.equal(h.storageData.enterpriseLastAccount.name, 'Test User A');

  const invalid = await h.sendRuntimeMessage({ type: 'ENTERPRISE_LAST_ACCOUNT', account: { label: '   ' } });
  assert.equal(invalid.ok, false);
});

test('content.js reports the unmasked ENTERPRISE_LAST_ACCOUNT while HELLO/STATUS keep the masked account', async () => {
  const h = createContentHarness({
    accountName: 'Test User A',
    accountTitle: 'Test User A (user-a@example.com)',
    accountId: '000000000000000000001'
  });
  try {
    await waitFor(() => h.sentOverWs.some((m) => m.type === 'HELLO'));
    const hello = h.sentOverWs.find((m) => m.type === 'HELLO');
    assert.ok(hello, 'HELLO frame should be sent');
    assert.equal(hello.signedIn, true);
    assert.equal(hello.account, 'us***@example.com');
    assert.equal(JSON.stringify(hello).includes('user-a@example.com'), false);

    h.fireStatusTimer();
    await waitFor(() => h.sentOverWs.some((m) => m.type === 'STATUS'));
    const status = h.sentOverWs.find((m) => m.type === 'STATUS');
    assert.ok(status, 'STATUS frame should be sent');
    assert.equal(status.account, 'us***@example.com');
    assert.equal(JSON.stringify(status).includes('user-a@example.com'), false);

    const report = h.runtimeMessages.find((m) => m.type === 'ENTERPRISE_LAST_ACCOUNT');
    assert.ok(report, 'content script should report the full Enterprise account identity');
    assert.equal(report.platform, 'Gemini Enterprise');
    assert.equal(report.account.name, 'Test User A');
    assert.equal(report.account.email, 'user-a@example.com');
    assert.equal(report.account.id, '000000000000000000001');
  } finally {
    h.cleanup();
  }
});

test('content.js does not read the account from a long prompt button label, but still reads a real "Google Account:" button', async () => {
  const longPromptLabel =
    'Agent task: check my Google Account settings, then run the local script with width 72.5@24 and ' +
    'report the whole output back as a new chat message when done. Keep checking every file thoroughly ' +
    'before you stop, and include the full output in the reply so nothing is truncated at all.';
  assert.ok(longPromptLabel.length > 200);

  // With .nav-account-name present, the long prompt button changes nothing.
  const withNav = createContentHarness({ accountButtonLabel: longPromptLabel });
  try {
    await waitFor(() => withNav.sentOverWs.some((m) => m.type === 'HELLO'));
    const hello = withNav.sentOverWs.find((m) => m.type === 'HELLO');
    assert.equal(hello.version, '2.2.3-accounts');
    assert.equal(hello.signedIn, true);
    assert.equal(hello.account, 'Test User');
  } finally {
    withNav.cleanup();
  }

  // Without it, the prompt label is not an account: signed in, account null.
  const withoutNav = createContentHarness({ withNavAccount: false, accountButtonLabel: longPromptLabel });
  try {
    await waitFor(() => withoutNav.sentOverWs.some((m) => m.type === 'HELLO'));
    const hello = withoutNav.sentOverWs.find((m) => m.type === 'HELLO');
    assert.equal(hello.signedIn, true);
    assert.equal(hello.account, null);
    assert.equal(JSON.stringify(hello).includes('72.5@24'), false);
  } finally {
    withoutNav.cleanup();
  }

  // A button whose label starts with "Google Account" is still read.
  const accountButton = createContentHarness({
    withNavAccount: false,
    accountButtonLabel: 'Google Account: Test User (test@example.com)'
  });
  try {
    await waitFor(() => accountButton.sentOverWs.some((m) => m.type === 'HELLO'));
    const hello = accountButton.sentOverWs.find((m) => m.type === 'HELLO');
    assert.equal(hello.signedIn, true);
    assert.equal(hello.account, 'te***@example.com');
  } finally {
    accountButton.cleanup();
  }
});

function createAuthSelectHarness({ stored = {}, session = {}, pathname = '/' } = {}) {
  const { doc, body, Element } = createEnterpriseDomHarness();
  const main = new Element('main');
  const list = new Element('ul', { role: 'list' });
  main.appendChild(list);
  body.appendChild(main);

  const storageData = { ...stored };
  const sessionData = { ...session };
  const clicks = [];

  const chromeMock = {
    storage: {
      local: {
        get: async (keys) => {
          if (Array.isArray(keys)) {
            const out = {};
            for (const key of keys) if (Object.prototype.hasOwnProperty.call(storageData, key)) out[key] = storageData[key];
            return out;
          }
          if (typeof keys === 'string') {
            return Object.prototype.hasOwnProperty.call(storageData, keys) ? { [keys]: storageData[keys] } : {};
          }
          if (keys && typeof keys === 'object') {
            const out = { ...keys };
            for (const key of Object.keys(keys)) {
              if (Object.prototype.hasOwnProperty.call(storageData, key)) out[key] = storageData[key];
            }
            return out;
          }
          return { ...storageData };
        },
        set: async (obj) => {
          Object.assign(storageData, obj);
        }
      }
    }
  };
  const sessionStorageMock = {
    getItem: (key) => (Object.prototype.hasOwnProperty.call(sessionData, key) ? sessionData[key] : null),
    setItem: (key, value) => {
      sessionData[key] = String(value);
    },
    removeItem: (key) => {
      delete sessionData[key];
    }
  };

  const ctx = {
    document: doc,
    location: { pathname, href: `https://auth.cloud.google${pathname}`, origin: 'https://auth.cloud.google' },
    chrome: chromeMock,
    sessionStorage: sessionStorageMock,
    MutationObserver: class {
      constructor(callback) {
        this.callback = callback;
      }
      observe() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    },
    setTimeout,
    clearTimeout,
    console: { log: () => {}, warn: () => {}, error: () => {} },
    Date,
    Math,
    JSON,
    URL,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Error,
    Promise,
    Set,
    Map
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(EXT_DIR, 'auth-select-session.js'), 'utf8'), ctx);
  const api = ctx.__geminiBridgeSelectSession;

  const addAccount = ({ tag = 'li', text = '', attrs = {}, rect = null } = {}) => {
    const el = new Element(tag, attrs);
    el.textContent = text;
    if (rect) el.rect = rect;
    el.addEventListener('click', () => clicks.push(el));
    list.appendChild(el);
    return el;
  };

  return {
    doc,
    body,
    Element,
    list,
    clicks,
    storageData,
    sessionData,
    api,
    addAccount,
    run: (opts = {}) =>
      api.runAutoSelectSession({
        document: doc,
        location: { pathname: '/select-session', href: 'https://auth.cloud.google/select-session' },
        chrome: chromeMock,
        sessionStorage: sessionStorageMock,
        MutationObserver: ctx.MutationObserver,
        timeoutMs: 300,
        pollIntervalMs: 10,
        ...opts
      })
  };
}

test('auth-select-session.js parses account identities and rejects non-account action text', () => {
  const h = createAuthSelectHarness();
  assert.deepEqual(
    JSON.parse(JSON.stringify(h.api.parseAccountIdentity('Test User A user-a@example.com', { 'data-identifier': '000000000000000000001' }))),
    {
      label: 'Test User A user-a@example.com',
      name: 'Test User A',
      email: 'user-a@example.com',
      id: '000000000000000000001'
    }
  );
  assert.equal(h.api.parseAccountIdentity('   ', {}), null);
  assert.equal(h.api.isNonAccountText('Add another account'), true);
  assert.equal(h.api.isNonAccountText('Use another account'), true);
  assert.equal(h.api.isNonAccountText('Sign out'), true);
  assert.equal(h.api.isNonAccountText('person_add'), true);
  assert.equal(h.api.isNonAccountText('เพิ่มบัญชีอื่น'), true);
  assert.equal(h.api.isNonAccountText('ใช้บัญชีอื่น'), true);
  assert.equal(h.api.isNonAccountText('ลบบัญชี'), true);
  assert.equal(h.api.isNonAccountText('Test User A'), false);
});

test('auth-select-session.js matches the remembered account by name, id, and email', async () => {
  const byName = createAuthSelectHarness({ stored: { enterpriseLastAccount: { name: 'Test User B' } } });
  byName.addAccount({ text: 'Test User A user-a@example.com' });
  const namedTarget = byName.addAccount({ text: 'Test User B user-b@example.com' });
  const nameResult = await byName.run();
  assert.equal(nameResult.clicked, true);
  assert.equal(byName.clicks.length, 1);
  assert.equal(byName.clicks[0], namedTarget);

  const byId = createAuthSelectHarness({ stored: { enterpriseLastAccount: { id: '000000000000000000002' } } });
  byId.addAccount({ text: 'Test User A', attrs: { 'data-identifier': '000000000000000000001' } });
  const idTarget = byId.addAccount({ text: 'Test User B', attrs: { 'data-identifier': '000000000000000000002' } });
  const idResult = await byId.run();
  assert.equal(idResult.clicked, true);
  assert.equal(byId.clicks[0], idTarget);

  const byEmail = createAuthSelectHarness({ stored: { enterpriseLastAccount: { email: 'user-b@example.com' } } });
  byEmail.addAccount({ text: 'Test User A user-a@example.com' });
  const emailTarget = byEmail.addAccount({ text: 'Test User B user-b@example.com' });
  const emailResult = await byEmail.run();
  assert.equal(emailResult.clicked, true);
  assert.equal(byEmail.clicks[0], emailTarget);
});

test('auth-select-session.js matches a display-name-only remembered account against multi-line and space-joined cards', async () => {
  const remembered = { label: 'Test User B', name: 'Test User B', email: '', id: '' };

  const multiline = createAuthSelectHarness({ stored: { enterpriseLastAccount: { ...remembered } } });
  multiline.addAccount({ text: 'Test User A (000000000000000000001)\ntest-pool/provider\nSigned out' });
  const multilineTarget = multiline.addAccount({ text: 'Test User B (000000000000000000002)\ntest-pool/provider\nSigned out' });
  const multilineResult = await multiline.run();
  assert.equal(multilineResult.clicked, true);
  assert.equal(multiline.clicks.length, 1);
  assert.equal(multiline.clicks[0], multilineTarget);
  assert.equal(multilineResult.account.name, 'Test User B');
  assert.equal(multilineResult.account.id, '000000000000000000002');

  const joined = createAuthSelectHarness({ stored: { enterpriseLastAccount: { ...remembered } } });
  joined.addAccount({ text: 'Test User A (000000000000000000001) test-pool/provider Signed out' });
  const joinedTarget = joined.addAccount({ text: 'Test User B (000000000000000000002) test-pool/provider Signed out' });
  const joinedResult = await joined.run();
  assert.equal(joinedResult.clicked, true);
  assert.equal(joined.clicks.length, 1);
  assert.equal(joined.clicks[0], joinedTarget);
  assert.equal(joinedResult.account.name, 'Test User B');
  assert.equal(joinedResult.account.id, '000000000000000000002');
});

test('auth-select-session.js falls back to the first account when storage is empty or nothing matches', async () => {
  const empty = createAuthSelectHarness();
  const first = empty.addAccount({ text: 'Test User A user-a@example.com' });
  empty.addAccount({ text: 'Test User B user-b@example.com' });
  const emptyResult = await empty.run();
  assert.equal(emptyResult.clicked, true);
  assert.equal(empty.clicks[0], first);
  // Nothing remembered yet: the chosen account is stored for the next refresh.
  assert.equal(empty.storageData.enterpriseLastAccount.name, 'Test User A');
  assert.equal(empty.storageData.enterpriseLastAccount.email, 'user-a@example.com');

  const noMatch = createAuthSelectHarness({ stored: { enterpriseLastAccount: { name: 'Test User C' } } });
  const fallback = noMatch.addAccount({ text: 'Test User A user-a@example.com' });
  noMatch.addAccount({ text: 'Test User B user-b@example.com' });
  const noMatchResult = await noMatch.run();
  assert.equal(noMatchResult.clicked, true);
  assert.equal(noMatch.clicks[0], fallback);
  // An existing remembered account is never overwritten by a fallback pick.
  assert.equal(noMatch.storageData.enterpriseLastAccount.name, 'Test User C');
});

test('auth-select-session.js skips Add another account / person_add rows', async () => {
  const h = createAuthSelectHarness();
  h.addAccount({ text: 'Add another account', attrs: { 'data-identifier': 'add-more' } });
  h.addAccount({ text: 'person_add Add another account' });
  const real = h.addAccount({ text: 'Test User A user-a@example.com' });

  const candidates = h.api.findAccountCandidates(h.doc);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].element, real);

  const result = await h.run();
  assert.equal(result.clicked, true);
  assert.equal(h.clicks[0], real);
});

test('auth-select-session.js respects autoSelectSession:false and autoRefreshOnError:false', async () => {
  const disabled = createAuthSelectHarness({ stored: { autoSelectSession: false } });
  disabled.addAccount({ text: 'Test User A user-a@example.com' });
  const disabledResult = await disabled.run();
  assert.equal(disabledResult.clicked, false);
  assert.equal(disabledResult.reason, 'auto-select-disabled');
  assert.equal(disabled.clicks.length, 0);

  const errorRefreshOff = createAuthSelectHarness({ stored: { autoRefreshOnError: false } });
  errorRefreshOff.addAccount({ text: 'Test User A user-a@example.com' });
  const refreshResult = await errorRefreshOff.run();
  assert.equal(refreshResult.clicked, false);
  assert.equal(refreshResult.reason, 'auto-refresh-disabled');
  assert.equal(errorRefreshOff.clicks.length, 0);
});

test('auth-select-session.js enforces the anti-loop attempt cap and one click per page load', async () => {
  const now = Date.now();
  const capped = createAuthSelectHarness({
    session: {
      'geminiBridge.selectSessionAttempt': JSON.stringify({
        url: 'https://auth.cloud.google/select-session',
        attempts: [now, now, now]
      })
    }
  });
  capped.addAccount({ text: 'Test User A user-a@example.com' });
  const cappedResult = await capped.run();
  assert.equal(cappedResult.clicked, false);
  assert.equal(cappedResult.reason, 'attempt-cap');
  assert.equal(capped.clicks.length, 0);

  const once = createAuthSelectHarness();
  once.addAccount({ text: 'Test User A user-a@example.com' });
  const firstRun = await once.run();
  assert.equal(firstRun.clicked, true);
  const secondRun = await once.run();
  assert.equal(secondRun.clicked, false);
  assert.equal(secondRun.reason, 'already-clicked');
  assert.equal(once.clicks.length, 1);
  const attempts = JSON.parse(once.sessionData['geminiBridge.selectSessionAttempt']);
  assert.equal(attempts.attempts.length, 1);
});

test('auth-select-session.js waits for async DOM rendering before clicking', async () => {
  const h = createAuthSelectHarness();
  const pending = h.run({ timeoutMs: 500, pollIntervalMs: 10 });
  setTimeout(() => h.addAccount({ text: 'Test User A user-a@example.com' }), 30);
  const result = await pending;
  assert.equal(result.clicked, true);
  assert.equal(h.clicks.length, 1);
});

test('auth-select-session.js only acts on /select-session and updates the remembered account on manual clicks', async () => {
  const elsewhere = createAuthSelectHarness();
  elsewhere.addAccount({ text: 'Test User A user-a@example.com' });
  const elsewhereResult = await elsewhere.run({
    location: { pathname: '/oauth2/auth', href: 'https://auth.cloud.google/oauth2/auth' }
  });
  assert.equal(elsewhereResult.clicked, false);
  assert.equal(elsewhereResult.reason, 'not-select-session');
  assert.equal(elsewhere.clicks.length, 0);

  const manual = createAuthSelectHarness({ stored: { enterpriseLastAccount: { name: 'Test User A' } } });
  manual.addAccount({ text: 'Test User A user-a@example.com' });
  const second = manual.addAccount({ text: 'Test User B user-b@example.com' });
  const manualResult = await manual.run();
  assert.equal(manualResult.clicked, true);
  manual.doc.dispatchEvent({ type: 'click', target: second });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(manual.storageData.enterpriseLastAccount.name, 'Test User B');
  assert.equal(manual.storageData.enterpriseLastAccount.email, 'user-b@example.com');
});

test('auth-select-session.js keeps only the tightest target when account matches are nested', () => {
  const h = createAuthSelectHarness();
  const wrapper = new h.Element('div', { role: 'button' });
  const inner = new h.Element('button');
  inner.textContent = 'Test User A user-a@example.com';
  wrapper.appendChild(inner);
  h.list.appendChild(wrapper);

  const candidates = h.api.findAccountCandidates(h.doc);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].element, inner);
});
