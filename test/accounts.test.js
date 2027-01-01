'use strict';

/**
 * Two browser profiles, each signed in to its own Gemini Enterprise account,
 * on one bridge: a conversation stays with the account it started on, a new
 * one goes to the account whose window is in front, and a used-up daily quota
 * pauses only the account it belongs to.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const accounts = require('../lib/accounts');
const { TabPool } = require('../lib/tabpool');
const { ThreadStore } = require('../lib/threads');
const suggestions = require('../lib/suggestions');
const { QuotaPauses, nextDailyReset } = require('../lib/quota');
const { UsageRecorder } = require('../lib/usage');

const ROOT = path.join(__dirname, '..');
const HOST = 'https://vertexaisearch.cloud.google/us/home/cid';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- unit: lib/accounts.js ---------------- */

const tabOf = (account, app, extra = {}) => ({ account, url: `${HOST}/${app}`, ready: true, pageError: null, ...extra });

test('accounts: app id, account and login of a tab', () => {
  assert.equal(accounts.enterpriseAppId(`${HOST}/ABC-1/r/session/9?x=1`), 'abc-1');
  assert.equal(accounts.enterpriseAppId('https://gemini.google.com/app/1'), null);
  assert.equal(accounts.accountOf({ account: 'One', session: { account: 'Two' } }), 'One');
  assert.equal(accounts.accountOf({ session: { account: 'Two' } }), 'Two');
  assert.equal(accounts.accountOf({ session: {} }), null);
  assert.equal(accounts.loginLabel(tabOf('One', 'a')), 'One');
  assert.equal(accounts.loginLabel(tabOf(null, 'a')), 'app a');
  const same = (a, b) => accounts.sameLogin(accounts.loginOf(a), accounts.loginOf(b));
  const plain = { url: 'https://gemini.google.com/app' };
  assert.ok(same(tabOf('One', 'a'), tabOf('One', 'a', { ready: false })));
  assert.ok(same(tabOf('One', 'a'), tabOf(null, 'a')), 'a page that tells no account goes by its app');
  assert.ok(same(tabOf('One', 'a'), tabOf('One', 'b', { pageError: 'no_access' })), 'the page of another account, not another login');
  assert.ok(same(tabOf('One', 'a'), { account: 'One' }), 'a line of the usage log may know no app');
  assert.ok(same(tabOf('One', 'a'), tabOf('on***@example.com', 'a')), 'a name and an e-mail cannot be compared');
  assert.ok(same(plain, plain));
  assert.ok(!same(tabOf('One', 'a'), tabOf('Two', 'a')));
  assert.ok(!same(tabOf('so***@example.com', 'a'), tabOf('so***@example.com', 'b')));
  assert.ok(!same(tabOf(null, 'a'), tabOf(null, 'b')));
  assert.ok(!same(tabOf('One', 'a'), plain));
});

test('accounts: a conversation is continued only by tabs of its own account', () => {
  const one = tabOf('One', 'a');
  const two = tabOf('Two', 'b');
  const thread = { account: 'One', url: `${HOST}/a/r/session/1` };
  assert.deepEqual(accounts.tabsForThread(thread, [two, one]), [one]);
  assert.deepEqual(accounts.tabsForThread(thread, [two]), []);
  // Two accounts may use the same app: the account decides, not the address.
  assert.deepEqual(accounts.tabsForThread(thread, [tabOf('Two', 'a')]), []);
  // Saved before accounts were kept: the app id decides.
  const old = { url: thread.url };
  assert.deepEqual(accounts.tabsForThread(old, [two, one]), [one]);
  // Masked e-mails can look the same: the tab in the same app goes first.
  const twinA = tabOf('so***@example.com', 'a');
  const twinB = tabOf('so***@example.com', 'b');
  assert.deepEqual(accounts.tabsForThread({ account: 'so***@example.com', url: thread.url }, [twinB, twinA]), [twinA]);
  // Other platforms carry no app id and often no account: any tab will do.
  const plain = { url: 'https://gemini.google.com/app' };
  assert.deepEqual(accounts.tabsForThread({ url: 'https://gemini.google.com/app/1' }, [plain]), [plain]);
});

test('accounts: a tab on an error page is never used, a loading one only when no other fits', () => {
  const thread = { account: 'One', url: `${HOST}/a/r/session/1` };
  const good = tabOf('One', 'a');
  const loading = tabOf('One', 'a', { ready: false });
  const denied = tabOf(null, 'a', { ready: false, pageError: 'no_access' });
  assert.deepEqual(accounts.tabsForThread(thread, [denied, loading, good]), [good]);
  assert.deepEqual(accounts.tabsForThread(thread, [denied, loading]), [loading]);
  assert.deepEqual(accounts.tabsForThread(thread, [denied]), []);
  assert.deepEqual(accounts.tabsForNew([denied, loading, good]), [good]);
  assert.deepEqual(accounts.tabsForNew([denied, loading]), [loading]);
  // Nothing else open: let the page itself say what is wrong.
  assert.deepEqual(accounts.tabsForNew([denied]), [denied]);
});

test('accounts: a new conversation skips paused accounts and follows the window in front', () => {
  const one = tabOf('One', 'a', { visibilityState: 'visible', lastFocusedAt: 20 });
  const two = tabOf('Two', 'b', { visibilityState: 'hidden', lastFocusedAt: 10 });
  const paused = (tab) => accounts.accountOf(tab) === 'One';
  assert.deepEqual(accounts.tabsForNew([one, two], paused), [two]);
  assert.deepEqual(accounts.tabsForNew([one], paused), []);
  assert.deepEqual(accounts.frontLogin([two, one]), accounts.loginOf(one));
  // A window in front stays the front window while its tab is answering.
  assert.deepEqual(accounts.frontLogin([two, { ...one, busy: true }]), accounts.loginOf(one));
  // The same while its tab loads a page. Chrome calls a page hidden when it unloads.
  const shown = { ...two, visibilityState: 'visible' };
  assert.deepEqual(accounts.frontLogin([shown, { ...one, ready: false }]), accounts.loginOf(one));
  const hidden = (ms) => ({ ...one, visibilityState: 'hidden', hiddenAt: Date.now() - ms });
  assert.deepEqual(accounts.frontLogin([shown, hidden(1000)]), accounts.loginOf(one));
  assert.deepEqual(accounts.frontLogin([shown, hidden(60000)]), accounts.loginOf(two), 'really behind the other window');
  // The only account with quota left shows an error page: let that page say what is wrong.
  const broken = { ...two, pageError: 'http_error' };
  assert.deepEqual(accounts.tabsForNew([one, broken], paused), [broken]);
});

test('TabPool: a numeric preference ranks the free tabs, the usual order breaks ties', async () => {
  const tabs = [{ n: 'a', w: 1 }, { n: 'b', w: 3 }, { n: 'c', w: 3 }];
  const pool = new TabPool({ liveTabs: () => tabs, compare: (x, y) => (x.n < y.n ? 1 : -1) });
  const lease = await pool.acquire({ platform: 'G', prefer: (t) => t.w });
  assert.equal(lease.tab.n, 'c');
  lease.release();
});

test('ThreadStore keeps the account of a conversation across a save and a load', () => {
  const store = new ThreadStore({ platform: 'Gemini Enterprise' });
  const messages = [{ role: 'user', content: 'hello there' }];
  store.record(store.plan(messages, []), { url: `${HOST}/a/r/session/1`, account: 'One', reply: { ids: [], text: 'hi' } });
  const back = ThreadStore.fromJSON(JSON.parse(JSON.stringify(store.toJSON())));
  assert.equal(back.threads[0].account, 'One');
  assert.equal(back.summary()[0].account, 'One');
});

test('quota question: moving to another account is offered first, and its answer is understood', () => {
  const plain = suggestions.buildQuotaQuestionArgs('msg').questions[0].options.map((o) => o.label);
  assert.deepEqual(plain, [suggestions.QUOTA_RESET_LABEL, suggestions.QUOTA_WAIT_LABEL]);
  const args = suggestions.buildQuotaQuestionArgs('msg', { otherAccount: 'Two' });
  assert.equal(args.questions[0].options[0].label, suggestions.QUOTA_SWITCH_LABEL);
  assert.match(args.questions[0].options[0].description, /Two/);
  const answer = (text) => suggestions.quotaAnswer([{ role: 'tool', tool_call_id: 'call_quota1', content: text }]);
  assert.equal(answer(`User answered: "msg"="${suggestions.QUOTA_SWITCH_LABEL}"`), 'switch');
  assert.equal(answer(suggestions.QUOTA_RESET_LABEL), 'reset');
  assert.equal(answer(suggestions.QUOTA_WAIT_LABEL), 'wait');
});

/* ---------------- unit: lib/quota.js ---------------- */

test('quota: the daily reset is midnight Pacific time, also when the clocks change', () => {
  const reset = (iso) => new Date(nextDailyReset(Date.parse(iso))).toISOString();
  assert.equal(reset('2026-12-24T14:32:21.850Z'), '2026-12-25T08:00:00.000Z');
  assert.equal(reset('2026-07-01T10:00:00Z'), '2026-07-02T07:00:00.000Z');
  assert.equal(reset('2026-03-08T09:00:00Z'), '2026-03-09T07:00:00.000Z', 'a day of 23 hours');
  assert.equal(reset('2026-11-01T08:00:00Z'), '2026-11-02T08:00:00.000Z', 'a day of 25 hours');
  assert.equal(reset('2026-12-25T07:59:59.500Z'), '2026-12-25T08:00:00.000Z');
});

test('quota: a pause holds one account until its quota is back', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-24T14:00:00Z') });
  const pauses = new QuotaPauses();
  const one = tabOf('One', 'a');
  const until = pauses.pause('Gemini Enterprise', one);
  assert.equal(new Date(until).toISOString(), '2026-12-25T08:00:00.000Z');
  assert.equal(pauses.until('Gemini Enterprise', tabOf('One', 'a')), until);
  assert.equal(pauses.until('Gemini Enterprise', tabOf('Two', 'b')), 0);
  assert.equal(pauses.until('AI Pass', one), 0, 'another platform has its own quota');
  assert.deepEqual(pauses.list('Gemini Enterprise'), [{ label: 'One', until }]);
  t.mock.timers.setTime(until + 1000);
  assert.equal(pauses.until('Gemini Enterprise', one), 0);
  // A refusal right after the reset may still be about the day before.
  assert.equal(pauses.pause('Gemini Enterprise', one), until + 1000 + 15 * 60 * 1000);
  pauses.clear('Gemini Enterprise', one);
  assert.equal(pauses.until('Gemini Enterprise', one), 0);
  // An old line of the usage log pauses nothing.
  assert.equal(pauses.pause('Gemini Enterprise', one, Date.parse('2026-12-24T14:00:00Z')), 0);
  // Other platforms do not say when their quota comes back.
  assert.equal(pauses.pause('AI Pass', one), Date.now() + 30 * 60 * 1000);
});

test('quota: BRIDGE_QUOTA_COOLDOWN_MS sets a fixed pause, 0 none', () => {
  assert.equal(new QuotaPauses({ cooldownMs: 0 }).pause('Gemini Enterprise', tabOf('One', 'a')), 0);
  const at = Date.now();
  assert.equal(new QuotaPauses({ cooldownMs: 60000 }).pause('Gemini Enterprise', tabOf('One', 'a'), at), at + 60000);
});

test('usage log: remembers which accounts ran out of quota and have not answered since', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-quota-'));
  const filePath = path.join(dir, 'usage.jsonl');
  const log = new UsageRecorder({ filePath });
  const platform = 'Gemini Enterprise';
  for (const account of ['One', 'Two', 'Three']) log.recordQuotaEvent(platform, '2026-12-24T14:00:00Z', account, `app-${account}`);
  log.record({ at: '2026-12-24T15:00:00Z', platform, account: 'One', ok: true, usage: {} });
  log.record({ at: '2026-12-24T15:00:00Z', platform, account: 'Two', ok: false, usage: {} });
  const open = new UsageRecorder({ filePath }).openQuotaEvents();
  const at = Date.parse('2026-12-24T14:00:00Z');
  assert.deepEqual(open, [
    { platform, account: 'Two', appId: 'app-Two', at },
    { platform, account: 'Three', appId: 'app-Three', at }
  ]);
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ---------------- end to end: two logins on one bridge ---------------- */

function freePort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function ask(port, messages, extra = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST', headers: { 'Content-Type': 'application/json' } },
      (res) => {
        let buf = '';
        res.on('data', (c) => (buf += c));
        res.on('end', () => {
          const json = buf ? JSON.parse(buf) : null;
          const message = json && json.choices ? json.choices[0].message : null;
          resolve({ status: res.statusCode, json, message, text: message ? message.content : null });
        });
      }
    );
    req.on('error', reject);
    req.end(JSON.stringify({ model: 'gemini-enterprise', messages, ...extra }));
  });
}

const user = (content) => ({ role: 'user', content });
const assistant = (content) => ({ role: 'assistant', content });
const QUESTION_TOOL = { type: 'function', function: { name: 'question', description: 'ask', parameters: { type: 'object', properties: { questions: { type: 'array' } } } } };

/**
 * A Chrome tab signed in to one Enterprise account. Like the real page it
 * cannot open a conversation of an app its account has no access to: it ends
 * up on an error page at that address and stays there, not ready.
 */
function loginTab(port, { name, account, app, tabId, front = false, delayMs = 30 }) {
  const home = `${HOST}/${app}`;
  const tab = { name, account, home, url: home, prompts: [], ws: null, seq: 0, reply: null, delayMs, ready: true };
  const send = (frame) => tab.ws.send(JSON.stringify(frame));
  const view = (visible) => ({ visibilityState: visible ? 'visible' : 'hidden', focused: visible });
  tab.connect = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise((r, j) => (ws.on('open', r), ws.on('error', j)));
    tab.ws = ws;
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw);
      if (msg.type !== 'PROMPT') return;
      const thread = msg.thread || { mode: 'current' };
      const event = { tab: name, text: msg.text, mode: thread.mode, start: Date.now(), end: null };
      tab.prompts.push(event);
      const answer = (frame) => setTimeout(() => ((event.end = Date.now()), send({ id: msg.id, url: tab.url, ...frame })), tab.delayMs);
      if (thread.mode === 'continue' && accounts.enterpriseAppId(thread.url) !== app) {
        tab.url = thread.url;
        tab.ready = false;
        send({ type: 'STATUS', platform: 'Gemini Enterprise', url: tab.url, ready: false, signedIn: null, account: null });
        return answer({ type: 'ERROR', message: 'Gemini Enterprise is not ready: this page has no chat input (not a chat page).' });
      }
      const custom = tab.reply ? tab.reply(msg, event) : null;
      if (custom && custom.type) return answer(custom);
      if (thread.mode === 'new') tab.url = `${home}/r/session/${name}${++tab.seq}`;
      else if (thread.mode === 'continue') tab.url = thread.url;
      answer({ type: 'RESPONSE', text: typeof custom === 'string' ? custom : `reply ${tab.prompts.length} from ${name}, long enough to match` });
    });
    send({
      type: 'HELLO', platform: 'Gemini Enterprise', model: 'Gemini Enterprise (Auto)', url: tab.url, ready: tab.ready, tabId,
      capabilities: ['threads', 'prompt-ids', 'tab-id'], version: 'test', signedIn: true, account, ...view(front)
    });
    await sleep(60);
    return tab;
  };
  tab.report = async (state) => {
    send({ type: 'STATUS', platform: 'Gemini Enterprise', url: tab.url, ready: tab.ready, signedIn: true, account, ...state });
    await sleep(40);
  };
  tab.setFront = (visible) => tab.report(view(visible));
  return tab;
}

// In its first minute a bridge waits for every tab to come back. The tests are
// about the time after that, so this makes a new one look old.
const LONG_RUNNING = '--import=data:text/javascript,process.uptime%3D()%3D%3E9999';

async function withBridge(fn, env = {}) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const port = await freePort();
    const proc = spawn(process.execPath, [path.join(ROOT, 'cli.js'), '-p', String(port), '--fast'], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env, BRIDGE_USAGE_LOG: 'off', BRIDGE_BLOCKED_DIR: 'off', BRIDGE_THREADS_FILE: 'off', BRIDGE_TOOL_STYLE: '',
        BRIDGE_TAB_WAIT_MS: '1500', BRIDGE_QUOTA_COOLDOWN_MS: '', NODE_OPTIONS: LONG_RUNNING, ...env
      }
    });
    let log = '';
    proc.stdout.on('data', (d) => (log += d));
    proc.stderr.on('data', (d) => (log += d));
    const tabs = [];
    let started = false;
    try {
      for (let i = 0; i < 200 && !log.includes('Waiting for browser') && proc.exitCode === null; i++) await sleep(50);
      if (!log.includes('Waiting for browser')) throw new Error('bridge did not start');
      started = true;
      const open = async (options) => {
        const tab = loginTab(port, options);
        tabs.push(tab);
        return tab.connect();
      };
      const status = async () => (await fetch(`http://127.0.0.1:${port}/api/status`)).json();
      await fn({ port, open, status, getLog: () => log });
      return;
    } catch (err) {
      if (started || attempt === 4) {
        err.message += `\n--- bridge log ---\n${log}`;
        throw err;
      }
    } finally {
      for (const tab of tabs) if (tab.ws) tab.ws.close();
      proc.kill();
      await Promise.race([new Promise((r) => proc.once('exit', r)), sleep(2000)]);
    }
  }
}

const ONE = { name: 'one', account: 'Test User One', app: 'app-one' };
const TWO = { name: 'two', account: 'Test User Two', app: 'app-two' };

test('a conversation stays with its account when the other window comes to the front', { timeout: 60000 }, async () => {
  await withBridge(async ({ port, open, getLog }) => {
    const one = await open({ ...ONE, tabId: 11, front: true });
    const first = await ask(port, [user('first question')]);
    assert.equal(first.status, 200, JSON.stringify(first.json));
    // The tab has moved on, so no tab shows the first conversation any more.
    await ask(port, [user('unrelated question')]);
    const two = await open({ ...TWO, tabId: 21, front: true });
    await one.setFront(false);
    const history = [user('first question'), assistant(first.text)];
    for (let turn = 2; turn <= 3; turn++) {
      history.push(user(`question ${turn}`));
      const next = await ask(port, history);
      assert.equal(next.status, 200, JSON.stringify(next.json));
      history.push(assistant(next.text));
    }
    assert.deepEqual(one.prompts.map((p) => p.mode), ['new', 'new', 'continue', 'continue']);
    assert.ok(!one.prompts[2].text.includes('first question'), 'only the new part was sent');
    assert.equal(two.prompts.length, 0, 'the other account was never touched');
    assert.match(getLog(), /Test User One/, 'the log names the account in use');
  });
});

test('a busy account is waited for, never swapped for the other one', { timeout: 60000 }, async () => {
  await withBridge(async ({ port, open }) => {
    const one = await open({ ...ONE, tabId: 11, front: true });
    const first = await ask(port, [user('first question')]);
    const two = await open({ ...TWO, tabId: 21, front: false });
    one.delayMs = 700;
    const slow = ask(port, [user('a different, slow question')]);
    await sleep(150);
    const next = await ask(port, [user('first question'), assistant(first.text), user('second question')]);
    await slow;
    assert.equal(next.status, 200, JSON.stringify(next.json));
    assert.equal(two.prompts.length, 0);
    assert.equal(one.prompts.length, 3);
    assert.ok(one.prompts[2].start >= one.prompts[1].end, 'it waited for the tab');
  });
});

test('a tab that says it is busy is not replaced by a tab of the other account', { timeout: 60000 }, async () => {
  await withBridge(async ({ port, open }) => {
    const one = await open({ ...ONE, tabId: 11, front: true });
    const first = await ask(port, [user('first question')]);
    const two = await open({ ...TWO, tabId: 21, front: false });
    let refused = 0;
    one.reply = () => (refused++ ? null : { type: 'ERROR', message: 'busy', errorType: 'tab_busy', code: 'tab_busy' });
    const next = await ask(port, [user('first question'), assistant(first.text), user('second question')]);
    assert.equal(next.status, 200, JSON.stringify(next.json));
    assert.deepEqual(one.prompts.map((p) => p.mode), ['new', 'continue', 'continue']);
    assert.equal(two.prompts.length, 0);
  });
});

test('new conversations all go to one account, whatever its window or tab does, until its quota is used up', { timeout: 60000 }, async () => {
  await withBridge(async ({ port, open }) => {
    const one = await open({ ...ONE, tabId: 11, front: true });
    const two = await open({ ...TWO, tabId: 21, front: false });
    await ask(port, [user('alpha question')], { model: 'gemini-enterprise-neon' });
    await two.setFront(true);
    await one.setFront(false);
    await ask(port, [user('beta question')], { model: 'gemini-enterprise-hydrogen' });
    assert.deepEqual([one.prompts.length, two.prompts.length], [2, 0], 'the window in front does not matter any more');

    one.delayMs = 500;
    const slow = ask(port, [user('gamma question')]);
    await sleep(100);
    await ask(port, [user('delta question')]);
    await slow;
    assert.deepEqual([one.prompts.length, two.prompts.length], [4, 0]);
    assert.ok(one.prompts[3].start >= one.prompts[2].end, 'its busy tab was waited for');
    one.delayMs = 30;

    one.ws.close();
    await sleep(50);
    const reloading = ask(port, [user('epsilon question')]);
    await sleep(200);
    await one.connect();
    await reloading;
    assert.deepEqual([one.prompts.length, two.prompts.length], [5, 0], 'its reloading tab was waited for');

    one.reply = () => QUOTA;
    assert.match((await ask(port, [user('zeta question')])).text, /from two/);
    one.reply = null;
    await one.setFront(true);
    await two.setFront(false);
    await sleep(1500);
    assert.match((await ask(port, [user('eta question')])).text, /from two/, 'the next account is used up too before the first gets work again');
  }, { BRIDGE_QUOTA_COOLDOWN_MS: '1500' });
});

test('new conversations go to the other account once the one in use is closed', { timeout: 60000 }, async () => {
  await withBridge(async ({ port, open }) => {
    const one = await open({ ...ONE, tabId: 11, front: true });
    const two = await open({ ...TWO, tabId: 21, front: false });
    await ask(port, [user('first question')]);
    one.ws.close();
    await sleep(50);
    const next = await ask(port, [user('second question')]);
    assert.equal(next.status, 200, JSON.stringify(next.json));
    assert.equal(two.prompts.length, 1);
  }, { BRIDGE_TAB_WAIT_MS: '500' });
});

test('the account in use is still known after a restart', { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-accounts-'));
  const env = { BRIDGE_THREADS_FILE: path.join(dir, 'threads.json') };
  await withBridge(async ({ port, open }) => {
    await open({ ...ONE, tabId: 11, front: true });
    await ask(port, [user('first question')]);
  }, env);
  await withBridge(async ({ port, open }) => {
    await open({ ...TWO, tabId: 21, front: true });
    await open({ ...ONE, tabId: 11, front: false });
    assert.match((await ask(port, [user('second question')])).text, /from one/);
  }, env);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a new conversation stays with the window in front while its tab loads a page', { timeout: 60000 }, async () => {
  await withBridge(async ({ port, open }) => {
    const two = await open({ ...TWO, tabId: 21, front: true });
    const one = await open({ ...ONE, tabId: 11, front: true });
    const spare = await open({ ...ONE, name: 'spare', tabId: 12, front: false });
    await one.report({ ready: false });
    assert.match((await ask(port, [user('while the page is still loading')])).text, /from spare/);
    // A reload in Chrome: the page says it is hidden, then its socket closes.
    await one.report({ visibilityState: 'hidden' });
    one.ws.close();
    await sleep(50);
    assert.match((await ask(port, [user('while the tab has no page')])).text, /from spare/);
    assert.deepEqual([one.prompts.length, spare.prompts.length, two.prompts.length], [0, 2, 0]);
  });
});

test('a conversation waits while the only tab of its account shows an error page for a moment', { timeout: 60000 }, async () => {
  await withBridge(async ({ port, open }) => {
    const one = await open({ ...ONE, tabId: 11, front: true });
    const two = await open({ ...TWO, tabId: 21, front: false });
    const history = [user('first question')];
    history.push(assistant((await ask(port, history)).text));
    for (const page of [{ pageError: 'http_error' }, { pageError: 'no_access', url: `${HOST}/app-two` }]) {
      await one.report({ ready: false, account: null, ...page });
      history.push(user(`question during ${page.pageError}`));
      const pending = ask(port, history);
      await sleep(300);
      await one.report({ pageError: null });
      const next = await pending;
      assert.equal(next.status, 200, JSON.stringify(next.json));
      history.push(assistant(next.text));
    }
    assert.deepEqual(one.prompts.map((p) => p.mode), ['new', 'continue', 'continue']);
    assert.equal(two.prompts.length, 0);
  });
});

test('a tab left on an error page is not used again, neither for the same conversation nor for a new one', { timeout: 60000 }, async () => {
  await withBridge(async ({ port, open }) => {
    const one = await open({ ...ONE, tabId: 11, front: false });
    const first = await ask(port, [user('first question')]);
    const broken = loginTab(port, { ...TWO, name: 'broken', account: null, tabId: 22, front: true });
    broken.url = one.url;
    broken.ready = false;
    await broken.connect();
    const next = await ask(port, [user('first question'), assistant(first.text), user('second question')]);
    assert.equal(next.status, 200, JSON.stringify(next.json));
    await ask(port, [user('something new')]);
    broken.ws.close();
    assert.equal(broken.prompts.length, 0);
    assert.equal(one.prompts.length, 3);
  });
});

test('when the account of a conversation is gone, it starts over on the other one with everything', { timeout: 60000 }, async () => {
  await withBridge(async ({ port, open, getLog }) => {
    const one = await open({ ...ONE, tabId: 11, front: true });
    const first = await ask(port, [user('first question')]);
    const two = await open({ ...TWO, tabId: 21, front: false });
    one.ws.close();
    await sleep(100);
    const next = await ask(port, [user('first question'), assistant(first.text), user('second question')]);
    assert.equal(next.status, 200, JSON.stringify(next.json));
    assert.deepEqual(two.prompts.map((p) => p.mode), ['new']);
    assert.ok(two.prompts[0].text.includes('first question') && two.prompts[0].text.includes('second question'));
    assert.match(getLog(), /Test User One.*no open tab|no open tab.*Test User One/i);
  }, { BRIDGE_TAB_WAIT_MS: '500' });
});

test('after a restart a conversation waits for its own account, also one saved without an account', { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-accounts-'));
  const file = path.join(dir, 'threads.json');
  const env = { BRIDGE_THREADS_FILE: file, NODE_OPTIONS: '' };
  let history;
  await withBridge(async ({ port, open }) => {
    await open({ ...ONE, tabId: 11, front: true });
    const first = await ask(port, [user('first question')]);
    history = [user('first question'), assistant(first.text), user('second question')];
  }, env);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  const threads = Object.values(saved.stores)[0].threads;
  assert.equal(threads[0].account, 'Test User One');
  for (const legacy of [false, true]) {
    if (legacy) for (const t of threads) delete t.account;
    fs.writeFileSync(file, JSON.stringify(saved));
    await withBridge(async ({ port, open }) => {
      const two = await open({ ...TWO, tabId: 21, front: true });
      const pending = ask(port, history);
      await sleep(250);
      const one = await open({ ...ONE, tabId: 11, front: false });
      const next = await pending;
      assert.equal(next.status, 200, JSON.stringify(next.json));
      assert.deepEqual(one.prompts.map((p) => p.mode), ['continue'], legacy ? 'saved without an account' : 'saved with it');
      assert.equal(two.prompts.length, 0);
    }, env);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a page without access makes the bridge start over once, in the same request', { timeout: 60000 }, async () => {
  await withBridge(async ({ port, open }) => {
    const one = await open({ ...ONE, tabId: 11, front: true });
    const first = await ask(port, [user('first question')]);
    one.reply = (msg) =>
      msg.thread && msg.thread.mode === 'continue'
        ? { type: 'ERROR', message: 'This account cannot open the conversation.', errorType: 'no_access', code: 'no_access' }
        : null;
    const next = await ask(port, [user('first question'), assistant(first.text), user('second question')]);
    assert.equal(next.status, 200, JSON.stringify(next.json));
    assert.deepEqual(one.prompts.map((p) => p.mode), ['new', 'continue', 'new']);
    assert.ok(one.prompts[2].text.includes('first question') && one.prompts[2].text.includes('second question'));
  });
});

const QUOTA = { type: 'ERROR', message: 'You have reached your daily usage limit', errorType: 'quota_exceeded', code: 'quota_exceeded' };

test('a used-up quota pauses one account: new work goes to the other, the conversation asks first', { timeout: 60000 }, async () => {
  await withBridge(async ({ port, open, status }) => {
    const one = await open({ ...ONE, tabId: 11, front: true });
    const two = await open({ ...TWO, tabId: 21, front: false });
    const first = await ask(port, [user('first question')]);
    const history = [user('first question'), assistant(first.text), user('second question')];
    one.reply = () => QUOTA;
    assert.equal((await ask(port, history)).status, 429);
    const sentToOne = one.prompts.length;

    const quota = (await status()).quota['Gemini Enterprise'];
    assert.ok(!quota.blockedUntil, 'the platform as a whole still works');
    assert.deepEqual(Object.keys(quota.accounts), ['Test User One']);

    // Window one is in front, but it has nothing left today.
    const fresh = await ask(port, [user('unrelated question')]);
    assert.equal(fresh.status, 200, JSON.stringify(fresh.json));
    assert.deepEqual(two.prompts.map((p) => p.mode), ['new']);

    // Without a question tool: an error that names both accounts.
    const plain = await ask(port, history);
    assert.equal(plain.status, 429);
    assert.match(plain.json.error.message, /Test User One/);
    assert.match(plain.json.error.message, /Test User Two/);

    // With one: a question. Nothing moves until it is answered.
    const asked = await ask(port, history, { tools: [QUESTION_TOOL] });
    assert.equal(asked.status, 200);
    const call = asked.message.tool_calls[0];
    const question = JSON.parse(call.function.arguments).questions[0];
    assert.equal(question.options[0].label, suggestions.QUOTA_SWITCH_LABEL);
    assert.match(question.question, /Test User One/);
    assert.equal(one.prompts.length, sentToOne);
    assert.equal(two.prompts.length, 1);

    const answered = [...history, asked.message, { role: 'tool', tool_call_id: call.id, content: suggestions.QUOTA_SWITCH_LABEL }];
    const moved = await ask(port, answered, { tools: [QUESTION_TOOL] });
    assert.equal(moved.status, 200, JSON.stringify(moved.json));
    assert.equal(two.prompts.length, 2);
    assert.equal(two.prompts[1].mode, 'new');
    assert.ok(two.prompts[1].text.includes('first question') && two.prompts[1].text.includes('second question'));

    // From here on the conversation belongs to the second account.
    const later = await ask(port, [...answered, assistant(moved.text), user('third question')], { tools: [QUESTION_TOOL] });
    assert.equal(later.status, 200, JSON.stringify(later.json));
    assert.equal(two.prompts[2].mode, 'continue');
    assert.equal(one.prompts.length, sentToOne);
  });
});

test('a new conversation that meets a used-up quota goes on in the other account, in the same request', { timeout: 60000 }, async () => {
  await withBridge(async ({ port, open, getLog }) => {
    const one = await open({ ...ONE, tabId: 11, front: true });
    const two = await open({ ...TWO, tabId: 21, front: false });
    one.reply = () => QUOTA;
    const answer = await ask(port, [user('first question')]);
    assert.equal(answer.status, 200, JSON.stringify(answer.json));
    assert.match(answer.text, /from two/);
    assert.deepEqual([one.prompts.length, two.prompts.length], [1, 1]);
    assert.match(getLog(), /quota reached for Test User One; not sending there until/);
    assert.match(getLog(), /account: Test User Two \(new conversation\); Test User One is out of quota until/);
  });
});

test('a conversation that waited for its tab is not sent once its account is out of quota', { timeout: 60000 }, async () => {
  await withBridge(async ({ port, open }) => {
    const one = await open({ ...ONE, tabId: 11, front: true, delayMs: 300 });
    const first = await ask(port, [user('first question')]);
    const history = [user('first question'), assistant(first.text), user('second question')];
    one.reply = () => QUOTA;
    const refused = ask(port, [user('something new')]);
    await sleep(100);
    const waiting = ask(port, history);
    assert.deepEqual([(await refused).status, (await waiting).status], [429, 429]);
    assert.equal(one.prompts.length, 2, 'the waiting one was not typed');
    // Its tab was given back: the conversation goes on when the pause is over.
    one.reply = null;
    await sleep(1000);
    assert.equal((await ask(port, history)).status, 200);
    assert.equal(one.prompts[2].mode, 'continue');
  }, { BRIDGE_QUOTA_COOLDOWN_MS: '1000' });
});

test('the same for a conversation that moves on from a tab that says it is busy', { timeout: 60000 }, async () => {
  await withBridge(async ({ port, open }) => {
    const one = await open({ ...ONE, tabId: 11, front: true });
    const first = await ask(port, [user('first question')]);
    const spare = await open({ ...ONE, name: 'spare', tabId: 12, front: false, delayMs: 400 });
    one.reply = () => ({ type: 'ERROR', message: 'Busy with another turn.', errorType: 'tab_busy', code: 'tab_busy' });
    spare.reply = () => QUOTA;
    const refused = ask(port, [user('something new')]);
    await sleep(100);
    const waiting = ask(port, [user('first question'), assistant(first.text), user('second question')]);
    assert.deepEqual([(await refused).status, (await waiting).status], [429, 429]);
    assert.deepEqual([one.prompts.length, spare.prompts.length], [2, 1], 'nothing typed after the refusal');
  });
});

test('a harness on the Anthropic route can move a conversation to the other account too', { timeout: 60000 }, async () => {
  await withBridge(async ({ port, open }) => {
    const one = await open({ ...ONE, tabId: 11, front: true });
    const two = await open({ ...TWO, tabId: 21, front: false });
    const tools = [{ name: 'question', description: 'ask', input_schema: QUESTION_TOOL.function.parameters }];
    const send = async (messages) => {
      const body = JSON.stringify({ model: 'gemini-enterprise', max_tokens: 500, tools, messages });
      const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
      return { status: res.status, content: (await res.json()).content };
    };
    const history = [user('first question')];
    history.push(assistant((await send(history)).content), user('second question'));
    one.reply = () => QUOTA;
    assert.equal((await send(history)).status, 429);
    const asked = await send(history);
    const call = asked.content.find((part) => part.type === 'tool_use');
    const answer = { type: 'tool_result', tool_use_id: call.id, content: suggestions.QUOTA_SWITCH_LABEL };
    const moved = await send([...history, assistant(asked.content), user([answer])]);
    assert.equal(moved.status, 200);
    assert.match(moved.content.find((part) => part.type === 'text').text, /from two/);
    assert.ok(two.prompts[0].text.includes('first question') && two.prompts[0].text.includes('second question'));
  });
});

test('a used-up quota is still known after a restart', { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-accounts-'));
  const env = { BRIDGE_USAGE_LOG: path.join(dir, 'usage.jsonl') };
  await withBridge(async ({ port, open }) => {
    const one = await open({ ...ONE, tabId: 11, front: true });
    one.reply = () => QUOTA;
    assert.equal((await ask(port, [user('first question')])).status, 429);
  }, env);
  await withBridge(async ({ port, open, status, getLog }) => {
    assert.match(getLog(), /quota of Test User One is used up; not sending there until/);
    const one = await open({ ...ONE, tabId: 11, front: true });
    const refused = await ask(port, [user('second question')]);
    assert.equal(refused.status, 429);
    assert.equal(one.prompts.length, 0, 'nothing was typed');
    const { blockedUntil } = (await status()).quota['Gemini Enterprise'].accounts['Test User One'];
    assert.ok(Date.parse(blockedUntil) > Date.now());
    const two = await open({ ...TWO, tabId: 21, front: false });
    assert.equal((await ask(port, [user('second question')])).status, 200);
    assert.deepEqual([one.prompts.length, two.prompts.length], [0, 1]);
  }, env);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('when every account is out of quota nothing is sent, and a retry clears the pause', { timeout: 60000 }, async () => {
  await withBridge(async ({ port, open, status }) => {
    const one = await open({ ...ONE, tabId: 11, front: true });
    const two = await open({ ...TWO, tabId: 21, front: false });
    one.reply = two.reply = () => QUOTA;
    assert.equal((await ask(port, [user('question a')])).status, 429);
    assert.deepEqual([one.prompts.length, two.prompts.length], [1, 1], 'both accounts were tried once');
    assert.equal((await ask(port, [user('question c')])).status, 429);
    assert.deepEqual([one.prompts.length, two.prompts.length], [1, 1], 'refused without typing anything');
    const quota = (await status()).quota['Gemini Enterprise'];
    assert.ok(quota.blockedUntil);
    assert.deepEqual(Object.keys(quota.accounts).sort(), ['Test User One', 'Test User Two']);

    const asked = await ask(port, [user('question c')], { tools: [QUESTION_TOOL] });
    const call = asked.message.tool_calls[0];
    const labels = JSON.parse(call.function.arguments).questions[0].options.map((o) => o.label);
    assert.deepEqual(labels, [suggestions.QUOTA_RESET_LABEL, suggestions.QUOTA_WAIT_LABEL], 'there is no account left to move to');
    one.reply = null;
    const retried = await ask(
      port,
      [user('question c'), asked.message, { role: 'tool', tool_call_id: call.id, content: suggestions.QUOTA_RESET_LABEL }],
      { tools: [QUESTION_TOOL] }
    );
    assert.equal(retried.status, 200, JSON.stringify(retried.json));
    assert.equal(one.prompts.length, 2);
  });
});

test('a browser with other extension files reloads them by itself, but only where that is known to work', { timeout: 60000 }, async () => {
  await withBridge(async ({ port }) => {
    const background = async (hello) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`);
      const got = [];
      ws.on('message', (raw) => got.push(JSON.parse(raw)));
      await new Promise((r, j) => (ws.on('open', r), ws.on('error', j)));
      ws.send(JSON.stringify({ type: 'EXTENSION_BG', version: 'test', ...hello }));
      await sleep(80);
      return { ws, reloads: () => got.filter((m) => m.type === 'RELOAD_EXTENSION') };
    };
    const changed = await background({ build: 'old', reloadWorks: true });
    const [asked] = changed.reloads();
    assert.equal(asked.whenIdle, true);
    changed.ws.send(JSON.stringify({ type: 'BG_PING' }));
    await sleep(80);
    assert.equal(changed.reloads().length, 2, 'asked again as long as it runs the old files');

    for (const hello of [{ build: asked.build, reloadWorks: true }, { build: 'old', reloadWorks: false }, {}]) {
      const other = await background(hello);
      assert.deepEqual(other.reloads(), [], JSON.stringify(hello));
      other.ws.close();
    }
    changed.ws.close();
  });
});

test('the extension is reloaded in every browser, and one browser closing leaves the other reachable', { timeout: 60000 }, async () => {
  await withBridge(async ({ port, status }) => {
    const background = async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`);
      const got = [];
      ws.on('message', (raw) => got.push(JSON.parse(raw).type));
      await new Promise((r, j) => (ws.on('open', r), ws.on('error', j)));
      ws.send(JSON.stringify({ type: 'EXTENSION_BG', version: 'test' }));
      return { ws, got };
    };
    const post = (route) =>
      fetch(`http://127.0.0.1:${port}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const one = await background();
    const two = await background();
    await sleep(60);
    assert.equal((await post('/api/reload-extension')).status, 200);
    await sleep(60);
    assert.ok(one.got.includes('RELOAD_EXTENSION') && two.got.includes('RELOAD_EXTENSION'), JSON.stringify([one.got, two.got]));
    two.ws.close();
    await sleep(60);
    assert.equal((await status()).extensionBackground, true);
    assert.equal((await post('/api/open-tab')).status, 200);
    await sleep(60);
    assert.ok(one.got.includes('OPEN_TAB'), JSON.stringify(one.got));
    one.ws.close();
    await sleep(60);
    assert.equal((await post('/api/reload-extension')).status, 409);
  });
});
