'use strict';

/**
 * Parallel prompts across several webchat tabs of one platform: one tab per
 * request, conversations never mixed, busy tabs retried elsewhere, and a tab
 * keeps its lease across a page reload (same Chrome tab id).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const { TabPool, ThreadLocks } = require('../lib/tabpool');

const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- unit: TabPool / ThreadLocks ---------------- */

test('TabPool leases one tab per request and queues the rest in order', async () => {
  const tabs = [{ name: 'a' }, { name: 'b' }];
  const pool = new TabPool({ liveTabs: () => tabs });
  const l1 = await pool.acquire({ platform: 'G' });
  const l2 = await pool.acquire({ platform: 'G' });
  assert.notEqual(l1.tab, l2.tab);
  const order = [];
  const p3 = pool.acquire({ platform: 'G' }).then((l) => (order.push('3'), l));
  const p4 = pool.acquire({ platform: 'G' }).then((l) => (order.push('4'), l));
  await sleep(20);
  assert.deepEqual(order, []);
  l2.release();
  const l3 = await p3;
  assert.equal(l3.tab, l2.tab);
  l1.release();
  await p4;
  assert.deepEqual(order, ['3', '4']);
});

test('TabPool honours the cap, only/prefer/exclude, and rejects when no tab exists', async () => {
  const a = { name: 'a', held: 'T1' };
  const b = { name: 'b' };
  const pool = new TabPool({ liveTabs: () => [a, b], capFor: () => 1 });
  const l1 = await pool.acquire({ platform: 'G', prefer: (t) => t.held === 'T1' });
  assert.equal(l1.tab, a);
  let second = null;
  pool.acquire({ platform: 'G' }).then((l) => (second = l));
  await sleep(150);
  assert.equal(second, null, 'cap 1 keeps the second request waiting');
  l1.release();
  await sleep(150);
  assert.ok(second);
  second.release();

  const onlyB = await pool.acquire({ platform: 'G', only: (t) => t === b });
  assert.equal(onlyB.tab, b);
  onlyB.release();
  const notA = await pool.acquire({ platform: 'G', exclude: new Set([a]) });
  assert.equal(notA.tab, b);
  notA.release();

  const empty = new TabPool({ liveTabs: () => [] });
  await assert.rejects(empty.acquire({ platform: 'G', missingMs: 150 }), (err) => err.code === 'NO_TAB');
});

test('ThreadLocks: waiters resume when the holder releases', async () => {
  const locks = new ThreadLocks();
  const release = locks.take('t1');
  assert.ok(locks.isLocked('t1'));
  let resumed = false;
  locks.wait('t1').then(() => (resumed = true));
  await sleep(10);
  assert.equal(resumed, false);
  release();
  await sleep(10);
  assert.equal(resumed, true);
  assert.equal(locks.isLocked('t1'), false);
});

/* ---------------- end to end against mock tabs ---------------- */

function freePort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function post(port, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST', headers: { 'Content-Type': 'application/json' } },
      (res) => {
        let buf = '';
        res.on('data', (c) => (buf += c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, json: buf ? JSON.parse(buf) : null }));
      }
    );
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

/**
 * Mock webchat tab. `answer(text)` returns the reply (or { error, errorType }).
 * Every prompt is logged in the shared `events` list with start/end times.
 */
function mockTab(port, events, { name, tabId = null, delayMs = 300, answer, capabilities = ['threads', 'prompt-ids'], platform = 'Gemini' }) {
  const base = platform === 'ChatGPT' ? 'https://chatgpt.com/c' : 'https://gemini.google.com/app';
  const tab = { name, url: base, seq: 0, prompts: [], ws: null, onPrompt: null };
  tab.connect = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise((r) => ws.on('open', r));
    ws.send(
      JSON.stringify({
        type: 'HELLO',
        platform,
        model: `${platform} Test`,
        url: tab.url,
        capabilities: tabId === null ? capabilities : [...capabilities, 'tab-id'],
        ...(tabId === null ? {} : { tabId })
      })
    );
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw);
      if (msg.type !== 'PROMPT') return;
      const thread = msg.thread || { mode: 'current' };
      if (thread.mode === 'new') tab.url = `${base}/${name}-c${++tab.seq}`;
      else if (thread.mode === 'continue' && thread.url) tab.url = thread.url;
      const event = { tab: name, text: msg.text, thread, url: tab.url, start: Date.now(), end: null };
      events.push(event);
      tab.prompts.push(event);
      if (tab.onPrompt && tab.onPrompt(msg, ws) === 'handled') return;
      setTimeout(() => {
        event.end = Date.now();
        const out = answer(msg.text, tab);
        if (out && typeof out === 'object') {
          ws.send(JSON.stringify({ type: 'ERROR', id: msg.id, message: out.error, errorType: out.errorType }));
        } else {
          ws.send(JSON.stringify({ type: 'RESPONSE', id: msg.id, text: out, url: tab.url }));
        }
      }, delayMs);
    });
    tab.ws = ws;
  };
  return tab;
}

async function withBridge(fn, env = {}) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const port = await freePort();
    const proc = spawn(process.execPath, [path.join(ROOT, 'cli.js'), '-p', String(port), '--fast'], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, BRIDGE_USAGE_LOG: 'off', BRIDGE_BLOCKED_DIR: 'off', BRIDGE_THREADS_FILE: 'off', BRIDGE_TOOL_STYLE: '', ...env }
    });
    let log = '';
    proc.stdout.on('data', (d) => (log += d));
    proc.stderr.on('data', (d) => (log += d));
    let started = false;
    const sockets = [];
    try {
      for (let i = 0; i < 200 && !log.includes('Waiting for browser') && proc.exitCode === null; i++) await sleep(50);
      if (!log.includes('Waiting for browser')) throw new Error('bridge did not start');
      started = true;
      await fn({ port, track: (tab) => sockets.push(tab), getLog: () => log });
      return;
    } catch (err) {
      if (started || attempt === 4) {
        err.message += `\n--- bridge log ---\n${log}`;
        throw err;
      }
    } finally {
      for (const tab of sockets) if (tab.ws) tab.ws.close();
      proc.kill();
    }
  }
}

const echo = (text) => `ok: ${text.slice(-12)}`;
const overlaps = (a, b) => a.start < b.end && b.start < a.end;

test('two tabs with tab ids answer two requests at the same time, one tab each', async () => {
  await withBridge(async ({ port, track }) => {
    const events = [];
    const t1 = mockTab(port, events, { name: 't1', tabId: 11, answer: echo });
    const t2 = mockTab(port, events, { name: 't2', tabId: 12, answer: echo });
    for (const t of [t1, t2]) track(t), await t.connect();
    await sleep(100);
    const [a, b] = await Promise.all([
      post(port, { model: 'gemini-web', messages: [{ role: 'user', content: 'question A' }] }),
      post(port, { model: 'gemini-web', messages: [{ role: 'user', content: 'question B' }] })
    ]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(events.length, 2);
    assert.notEqual(events[0].tab, events[1].tab, 'each request had its own tab');
    assert.ok(overlaps(events[0], events[1]), 'the two prompts ran at the same time');
  });
});

test('tabs without a Chrome tab id still take turns', async () => {
  await withBridge(async ({ port, track }) => {
    const events = [];
    const t1 = mockTab(port, events, { name: 't1', answer: echo });
    const t2 = mockTab(port, events, { name: 't2', answer: echo });
    for (const t of [t1, t2]) track(t), await t.connect();
    await sleep(100);
    await Promise.all([
      post(port, { model: 'gemini-web', messages: [{ role: 'user', content: 'question A' }] }),
      post(port, { model: 'gemini-web', messages: [{ role: 'user', content: 'question B' }] })
    ]);
    assert.equal(events.length, 2);
    assert.ok(!overlaps(events[0], events[1]), 'serialised');
  });
});

test('BRIDGE_MAX_PARALLEL=1 serialises even with tab ids', async () => {
  await withBridge(
    async ({ port, track }) => {
      const events = [];
      const t1 = mockTab(port, events, { name: 't1', tabId: 21, answer: echo });
      const t2 = mockTab(port, events, { name: 't2', tabId: 22, answer: echo });
      for (const t of [t1, t2]) track(t), await t.connect();
      await sleep(100);
      await Promise.all([
        post(port, { model: 'gemini-web', messages: [{ role: 'user', content: 'question A' }] }),
        post(port, { model: 'gemini-web', messages: [{ role: 'user', content: 'question B' }] })
      ]);
      assert.ok(!overlaps(events[0], events[1]));
    },
    { BRIDGE_MAX_PARALLEL: '1' }
  );
});

test('two parallel sessions never write into each other\'s conversation', async () => {
  await withBridge(async ({ port, track }) => {
    const events = [];
    const t1 = mockTab(port, events, { name: 't1', tabId: 31, answer: echo, delayMs: 150 });
    const t2 = mockTab(port, events, { name: 't2', tabId: 32, answer: echo, delayMs: 150 });
    for (const t of [t1, t2]) track(t), await t.connect();
    await sleep(100);

    const session = async (label) => {
      const history = [{ role: 'user', content: `session ${label} turn 1` }];
      for (let turn = 2; turn <= 3; turn++) {
        const r = await post(port, { model: 'gemini-web', messages: history });
        assert.equal(r.status, 200);
        history.push(r.json.choices[0].message, { role: 'user', content: `session ${label} turn ${turn}` });
      }
      const r = await post(port, { model: 'gemini-web', messages: history });
      assert.equal(r.headers['x-bridge-thread'], 'continue');
    };
    await Promise.all([session('A'), session('B')]);

    for (const label of ['A', 'B']) {
      const mine = events.filter((e) => e.text.includes(`session ${label}`));
      const others = events.filter((e) => !e.text.includes(`session ${label}`));
      assert.equal(mine.length, 3);
      const url = mine[0].url;
      for (const e of mine) assert.equal(e.url, url, `session ${label} stays in its conversation`);
      for (const e of others) assert.notEqual(e.url, url, `no other session writes into ${label}'s conversation`);
      assert.deepEqual(
        mine.map((e) => e.thread.mode),
        ['new', 'continue', 'continue']
      );
    }
  });
});

test('a tab that reports busy is skipped and the request runs on another tab', async () => {
  await withBridge(async ({ port, track }) => {
    const events = [];
    const busy = mockTab(port, events, {
      name: 'busy',
      tabId: 41,
      delayMs: 10,
      answer: () => ({ error: 'Gemini is currently busy processing another turn.', errorType: 'tab_busy' })
    });
    const free = mockTab(port, events, { name: 'free', tabId: 42, answer: echo, delayMs: 10 });
    for (const t of [busy, free]) track(t), await t.connect();
    // Make the busy tab the preferred pick: it was used most recently.
    busy.ws.send(JSON.stringify({ type: 'FOCUS', platform: 'Gemini' }));
    await sleep(100);
    const r = await post(port, { model: 'gemini-web', messages: [{ role: 'user', content: 'hello there' }] });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(
      events.map((e) => e.tab),
      ['busy', 'free'],
      'tried the busy tab first, then retried on the free one'
    );
  });
});

test('conversations of two platforms do not wait for each other', async () => {
  await withBridge(async ({ port, track }) => {
    const events = [];
    const history = {};
    for (const [platform, model] of [['Gemini Enterprise', 'gemini-enterprise'], ['ChatGPT', 'chatgpt-web']]) {
      const tab = mockTab(port, events, { name: platform, platform, tabId: 60 + events.length, answer: echo, delayMs: 400 });
      track(tab);
      await tab.connect();
      const first = [{ role: 'user', content: `${platform} turn 1` }];
      const r = await post(port, { model, messages: first });
      history[model] = [...first, r.json.choices[0].message, { role: 'user', content: `${platform} turn 2` }];
    }
    const results = await Promise.all(Object.entries(history).map(([model, messages]) => post(port, { model, messages })));
    // The first conversation of each platform has the same number.
    assert.deepEqual(results.map((r) => r.headers['x-bridge-thread']), ['continue', 'continue']);
    assert.ok(overlaps(events[2], events[3]), 'both second turns ran at the same time');
  });
});

test('a tab keeps its lease and its record across a page reload (same tab id)', async () => {
  await withBridge(async ({ port, track, getLog }) => {
    const events = [];
    const t1 = mockTab(port, events, { name: 't1', tabId: 51, answer: echo, delayMs: 50 });
    track(t1);
    await t1.connect();
    await sleep(100);
    // t1 "navigates" on the first prompt: drops its socket, reconnects with
    // the same tab id, and answers on the new socket a while later.
    let firstAnsweredAt = null;
    t1.onPrompt = (msg, ws) => {
      if (!msg.text.includes('first')) return null;
      ws.close();
      setTimeout(async () => {
        await t1.connect();
        setTimeout(() => {
          firstAnsweredAt = Date.now();
          t1.ws.send(JSON.stringify({ type: 'RESPONSE', id: msg.id, text: 'answer one', url: t1.url }));
        }, 400);
      }, 50);
      return 'handled';
    };
    const first = post(port, { model: 'gemini-web', messages: [{ role: 'user', content: 'first question' }] });
    await sleep(250); // reloaded and reconnected, answer still pending
    const second = post(port, { model: 'gemini-web', messages: [{ role: 'user', content: 'second question' }] });
    const [r1, r2] = await Promise.all([first, second]);
    assert.equal(r1.json.choices[0].message.content, 'answer one');
    assert.equal(r2.status, 200);
    const secondEvent = events.find((e) => e.text.includes('second'));
    assert.ok(secondEvent.start >= firstAnsweredAt, 'the second prompt waited for the reloaded tab to finish');
    const connects = getLog().split('[Bridge Connected]').length - 1;
    assert.equal(connects, 1, 'the reloaded page reattached to the same tab record');
  });
});
