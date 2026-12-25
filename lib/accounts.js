'use strict';

/**
 * Which account a webchat tab is signed in to, and which tabs may take a
 * request. Several browser profiles can share one bridge, each with its own
 * login. A saved conversation opens only in the account it was started in
 * (another account gets a "no permission" page), and every account has its
 * own daily quota.
 */

const { compareTabs } = require('./routing');

/** The Gemini Enterprise app id (the `/cid/<id>` path segment) of a URL, or null. */
function enterpriseAppId(url) {
  const m = typeof url === 'string' ? url.match(/\/cid\/([0-9a-z-]+)/i) : null;
  return m ? m[1].toLowerCase() : null;
}

/**
 * The account a tab is signed in to, or null. `tab.account` is the last one
 * the tab reported: pages that are loading or show an error report none.
 */
function accountOf(tab) {
  return (tab && (tab.account || (tab.session && tab.session.account))) || null;
}

/** The app of a tab. A page without access is the page of another account: its address says nothing. */
function appIdOf(tab) {
  return tab && tab.pageError !== 'no_access' ? enterpriseAppId(tab.url) : null;
}

/** The login of a tab, or of anything else with an account and a URL (or app id). */
function loginOf(source) {
  return { account: accountOf(source), appId: (source && source.appId) || appIdOf(source) };
}

// A name and a masked e-mail can stand for the same account: do not compare them.
const comparable = (a, b) => Boolean(a && b) && a.includes('@') === b.includes('@');

/**
 * True for two views of one login, which then share a daily quota. The app id
 * counts too, because masked e-mails of two accounts can look the same.
 */
function sameLogin(a, b) {
  const named = comparable(a.account, b.account);
  if (named && a.account !== b.account) return false;
  if (a.appId && b.appId && a.appId !== b.appId) return false;
  if (named || (a.appId && b.appId)) return true;
  return !a.account && !a.appId && !b.account && !b.appId;
}

/** How a login is named in messages. */
function loginLabel(source) {
  const { account, appId } = loginOf(source);
  return account || (appId ? `app ${appId.slice(0, 8)}` : 'this account');
}

/** 3 same account and app, 2 same account, 1 nothing speaks against it, 0 another account. */
function fit(thread, tab) {
  const threadApp = enterpriseAppId(thread.url);
  const tabApp = appIdOf(tab);
  const account = accountOf(tab);
  if (comparable(thread.account, account)) {
    if (thread.account !== account) return 0;
    return threadApp === tabApp ? 3 : 2;
  }
  // Saved before accounts were kept, or a tab that does not tell: go by the app.
  return threadApp && tabApp && threadApp !== tabApp ? 0 : 1;
}

const withoutErrorPages = (tabs) => (tabs || []).filter((tab) => tab && !tab.pageError);

function readyFirst(tabs) {
  const ready = tabs.filter((tab) => tab.ready !== false);
  return ready.length ? ready : tabs;
}

/** The tabs that may continue a saved conversation; empty when its account has none. */
function tabsForThread(thread, tabs) {
  const open = withoutErrorPages(tabs);
  const best = Math.max(0, ...open.map((tab) => fit(thread, tab)));
  return best ? readyFirst(open.filter((tab) => fit(thread, tab) === best)) : [];
}

/**
 * The tabs a new conversation may use; empty when every account is paused.
 * While `inUse`, the login new work goes to, has a usable tab, only its tabs
 * count: a busy one is waited for, so accounts run out one after the other.
 */
function tabsForNew(tabs, isPaused = () => false, inUse = null) {
  const open = (tabs || []).filter((tab) => tab && !isPaused(tab));
  const good = withoutErrorPages(open);
  const own = inUse ? good.filter((tab) => sameLogin(loginOf(tab), inUse)) : [];
  if (own.length) return readyFirst(own);
  // Nothing but error pages: let the page itself say what is wrong.
  return readyFirst(good.length ? good : open);
}

// Chrome calls a page hidden when it unloads. The next page needs a few seconds to say otherwise.
const PAGE_LOAD_MS = 10000;

/** The login whose window is in front, or was last, also while its tab is answering or loading a page. */
function frontLogin(tabs) {
  const settled = (tab) => ({
    ...tab, ready: true, busy: false, isBusy: false, inFlight: null, pending: null,
    ...(Date.now() - tab.hiddenAt < PAGE_LOAD_MS ? { visibilityState: 'visible' } : {})
  });
  const [front] = [...tabs].sort((a, b) => compareTabs(settled(a), settled(b)));
  return loginOf(front);
}

/** Rank for a new conversation: the account in front first, then a tab that holds no conversation. */
function rankForNew(tab, tabs) {
  return (sameLogin(loginOf(tab), frontLogin(tabs)) ? 2 : 0) + (tab.currentThreadId ? 0 : 1);
}

module.exports = { enterpriseAppId, accountOf, loginOf, sameLogin, loginLabel, fit, tabsForThread, tabsForNew, frontLogin, rankForNew };
