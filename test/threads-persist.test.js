'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ThreadStore, saveThreadStores, loadThreadStores } = require('../lib/threads');

const TOOLS = [
  {
    type: 'function',
    function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }
  }
];

const sys = { role: 'system', content: 'You are OpenBot.' };
const user = { role: 'user', content: 'What is in notes.txt?' };
const call1 = { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"notes.txt"}' } };
const assistant1 = { role: 'assistant', content: null, tool_calls: [call1] };
const result1 = { role: 'tool', tool_call_id: 'call_1', content: 'hello' };
const call2 = { id: 'call_2', type: 'function', function: { name: 'read_file', arguments: '{"path":"notes.txt"}' } };
const assistant2 = { role: 'assistant', content: null, tool_calls: [call2] };
const user2 = { role: 'user', content: 'And the other one?' };
const URL = 'https://gemini.google.com/app/abc';

/** A store that has recorded two turns of one conversation. */
function recordedStore() {
  const store = new ThreadStore({ platform: 'Gemini' });
  const p1 = store.plan([sys, user], TOOLS, 'Gemini');
  store.record(p1, { url: URL, reply: { ids: ['call_1'], text: '' } });
  const p2 = store.plan([sys, user, assistant1, result1], TOOLS, 'Gemini');
  assert.equal(p2.mode, 'continue');
  store.record(p2, { url: URL, reply: { ids: ['call_2'], text: '' } });
  return store;
}

test('threads survive a save/load round trip and the next turn continues by delta', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-persist-'));
  try {
    const file = path.join(dir, 'sub', 'threads.json');
    const store = recordedStore();
    const threadId = store.threads[0].id;
    assert.equal(saveThreadStores(new Map([['Gemini', store]]), file), null);
    assert.ok(fs.existsSync(file), 'save created the directory and file');

    const loaded = loadThreadStores(file);
    const restored = loaded.get('Gemini');
    assert.ok(restored, 'platform store restored');
    assert.equal(restored.threads.length, 1);

    const plan = restored.plan([sys, user, assistant1, result1, assistant2, user2], TOOLS, 'Gemini');
    assert.equal(plan.mode, 'continue');
    assert.equal(plan.thread.id, threadId);
    assert.equal(plan.thread.url, URL);
    assert.deepEqual(plan.newMessages, [user2]);

    // A fresh conversation recorded after loading must not reuse a restored id.
    const side = restored.plan([{ role: 'user', content: 'Generate a title' }], [], 'Gemini');
    assert.equal(side.mode, 'new');
    const fresh = restored.record(side, { url: 'https://x/app/2', reply: { ids: [], text: 'A title' } });
    assert.notEqual(fresh.id, threadId);
    assert.ok(!restored.threads.slice(0, -1).some((t) => t.id === fresh.id), 'no id collision');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the ids of left-out tool outputs survive a save/load round trip and later turns', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-persist-'));
  try {
    const file = path.join(dir, 'threads.json');
    const store = new ThreadStore({ platform: 'Gemini' });
    const p1 = store.plan([sys, user], TOOLS, 'Gemini');
    store.record(p1, { url: URL, leftOut: [], reply: { ids: ['call_1'], text: '' } });
    assert.equal('leftOut' in store.threads[0], false, 'nothing left out, nothing stored');
    const p2 = store.plan([sys, user, assistant1, result1], TOOLS, 'Gemini');
    store.record(p2, { url: URL, leftOut: ['call_1'], reply: { ids: ['call_2'], text: '' } });
    assert.equal(saveThreadStores(new Map([['Gemini', store]]), file), null);

    const restored = loadThreadStores(file).get('Gemini');
    const plan = restored.plan([sys, user, assistant1, result1, assistant2, user2], TOOLS, 'Gemini');
    assert.equal(plan.mode, 'continue');
    assert.deepEqual(plan.thread.leftOut, ['call_1']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fromJSON skips threads without an id, a prefix array or a reply object', () => {
  const store = ThreadStore.fromJSON({
    platform: 'Gemini',
    seq: 0,
    threads: [
      { prefix: ['a'], reply: { ids: [], text: 'x' } },
      { id: 'thread-3', reply: { ids: [], text: 'x' } },
      { id: 'thread-4', prefix: ['a'] },
      { id: 'thread-9', prefix: ['a'], reply: { ids: ['c1'], text: 'hi' }, updatedAt: 123 }
    ]
  });
  assert.equal(store.threads.length, 1);
  assert.equal(store.threads[0].id, 'thread-9');
  assert.equal(store.seq, 9, 'seq is at least the highest restored thread-N suffix');
});

test('corrupt JSON loads as an empty Map and warns', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-persist-'));
  try {
    const file = path.join(dir, 'threads.json');
    fs.writeFileSync(file, '{not json');
    const warnings = [];
    const loaded = loadThreadStores(file, { warn: (m) => warnings.push(m) });
    assert.equal(loaded.size, 0);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /corrupt/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a wrong file version loads as an empty Map and warns', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-persist-'));
  try {
    const file = path.join(dir, 'threads.json');
    fs.writeFileSync(file, JSON.stringify({ version: 1, stores: {} }));
    const warnings = [];
    const loaded = loadThreadStores(file, { warn: (m) => warnings.push(m) });
    assert.equal(loaded.size, 0);
    assert.equal(warnings.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing file loads as an empty Map without warning', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-persist-'));
  try {
    const warnings = [];
    const loaded = loadThreadStores(path.join(dir, 'nope.json'), { warn: (m) => warnings.push(m) });
    assert.equal(loaded.size, 0);
    assert.deepEqual(warnings, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('threads older than maxAgeMs are dropped when loading', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-persist-'));
  try {
    const file = path.join(dir, 'threads.json');
    const store = recordedStore();
    assert.equal(saveThreadStores(new Map([['Gemini', store]]), file), null);

    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    data.stores.Gemini.threads[0].updatedAt = Date.now() - 25 * 60 * 60 * 1000;
    fs.writeFileSync(file, JSON.stringify(data));

    const dropped = loadThreadStores(file);
    assert.equal(dropped.get('Gemini').threads.length, 0, 'stale thread dropped by the default 24h max age');

    const kept = loadThreadStores(file, { maxAgeMs: 7 * 24 * 60 * 60 * 1000 });
    assert.equal(kept.get('Gemini').threads.length, 1, 'a larger maxAgeMs keeps it');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('saving to an unwritable path returns the error instead of throwing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-persist-'));
  try {
    const blocker = path.join(dir, 'blocker');
    fs.writeFileSync(blocker, 'a file, not a directory');
    const err = saveThreadStores(
      new Map([['Gemini', recordedStore()]]),
      path.join(blocker, 'threads.json')
    );
    assert.ok(err instanceof Error);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
