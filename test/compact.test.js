'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const { contextLimits, compactMessages, isPromptTooLargeMessage, PROMPT_TOO_LARGE_MESSAGE } = require('../lib/compact');

const ROOT = path.join(__dirname, '..');

/* ---------------- unit: contextLimits ---------------- */

test('contextLimits defaults', () => {
  assert.deepEqual(contextLimits({}), { maxChars: 480000, compactChars: 240000, toolResultChars: 20000 });
});

test('contextLimits env overrides, and 0 disables maxChars', () => {
  assert.deepEqual(
    contextLimits({ BRIDGE_MAX_CONTEXT_CHARS: '5000', BRIDGE_COMPACT_CHARS: '3000', BRIDGE_COMPACT_TOOL_RESULT_CHARS: '111' }),
    { maxChars: 5000, compactChars: 3000, toolResultChars: 111 }
  );
  assert.equal(contextLimits({ BRIDGE_MAX_CONTEXT_CHARS: '0' }).maxChars, 0);
});

test('contextLimits junk and negative values fall back to defaults, read fresh each call', () => {
  assert.deepEqual(
    contextLimits({ BRIDGE_MAX_CONTEXT_CHARS: 'nope', BRIDGE_COMPACT_CHARS: '-1', BRIDGE_COMPACT_TOOL_RESULT_CHARS: '' }),
    { maxChars: 480000, compactChars: 240000, toolResultChars: 20000 }
  );

  const prev = process.env.BRIDGE_MAX_CONTEXT_CHARS;
  try {
    process.env.BRIDGE_MAX_CONTEXT_CHARS = '1234';
    assert.equal(contextLimits().maxChars, 1234);
    process.env.BRIDGE_MAX_CONTEXT_CHARS = 'junk';
    assert.equal(contextLimits().maxChars, 480000);
  } finally {
    if (prev === undefined) delete process.env.BRIDGE_MAX_CONTEXT_CHARS;
    else process.env.BRIDGE_MAX_CONTEXT_CHARS = prev;
  }
});

/* ---------------- unit: compactMessages ---------------- */

test('compactMessages under budget returns the same messages (shallow copy)', () => {
  const toolCalls = [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"x"}' } }];
  const messages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: '', tool_calls: toolCalls }
  ];
  const r = compactMessages(messages, { budgetChars: 10000, toolResultChars: 20000 });
  assert.deepEqual(r.messages, messages);
  assert.notEqual(r.messages, messages, 'array is a copy');
  assert.equal(r.messages[0], messages[0], 'message objects are shared when unchanged');
  assert.equal(r.dropped, 0);
  assert.equal(r.trimmed, 0);
  const expected = 3 + 40 + (5 + 40) + (0 + 40 + JSON.stringify(toolCalls).length);
  assert.equal(r.chars, expected);
});

test('compactMessages trims an old tool result with the marker, without mutating the input', () => {
  const toolText = 'H'.repeat(600) + 'x'.repeat(5000) + 'T'.repeat(300);
  const messages = [
    { role: 'user', content: 'go' },
    { role: 'assistant', content: 'calling' },
    { role: 'tool', tool_call_id: 'call_1', content: toolText },
    { role: 'assistant', content: 'done' },
    { role: 'user', content: 'next a bit' }
  ];
  const r = compactMessages(messages, { budgetChars: 2000, toolResultChars: 900 });
  assert.equal(r.dropped, 0);
  assert.equal(r.trimmed, 1);
  const content = r.messages[2].content;
  assert.ok(content.startsWith('H'.repeat(600)), 'keeps the first 2/3 of the allowance');
  assert.ok(content.endsWith('T'.repeat(300)), 'keeps the last 1/3 of the allowance');
  assert.match(content, /…\[gemini-bridge trimmed 5000 chars to fit the webchat size limit\]…/);
  assert.ok(r.chars <= 2000, `chars ${r.chars} within budget`);
  // Input untouched.
  assert.equal(messages[2].content, toolText);
  assert.notEqual(r.messages[2], messages[2], 'changed message is a copy');
});

test('compactMessages drops middle messages oldest-first with one note after the first user message', () => {
  const messages = [
    { role: 'system', content: 'SYS-PROMPT' },
    { role: 'user', content: 'FIRST-USER' },
    { role: 'assistant', content: 'MIDDLE-1 ' + 'a'.repeat(1000) },
    { role: 'tool', tool_call_id: 'call_1', content: 'TOOL-1 ' + 'b'.repeat(1000) },
    { role: 'assistant', content: 'MIDDLE-2 ' + 'c'.repeat(1000) },
    { role: 'user', content: 'MIDDLE-3 ' + 'd'.repeat(1000) },
    { role: 'assistant', content: 'LAST2-ASSISTANT ' + 'e'.repeat(500) },
    { role: 'user', content: 'FINAL-QUESTION' }
  ];
  const snapshot = messages.map((m) => m.content);
  const r = compactMessages(messages, { budgetChars: 2500, toolResultChars: 20000 });

  assert.equal(r.dropped, 3);
  assert.equal(r.trimmed, 0);
  assert.ok(r.chars <= 2500, `chars ${r.chars} within budget`);
  const texts = r.messages.map((m) => String(m.content));
  assert.equal(r.messages[0].role, 'system');
  assert.ok(texts[0].includes('SYS-PROMPT'), 'system message kept');
  assert.equal(texts[1], 'FIRST-USER', 'first user message kept');
  const notes = r.messages.filter((m) => typeof m.content === 'string' && m.content.startsWith('[gemini-bridge: '));
  assert.equal(notes.length, 1, 'exactly one note');
  assert.equal(r.messages.indexOf(notes[0]), 2, 'note right after the first user message');
  assert.match(notes[0].content, /^\[gemini-bridge: 3 earlier messages were left out to fit the webchat size limit\./);
  assert.ok(texts.slice(-2)[0].includes('LAST2-ASSISTANT'), 'second-to-last non-system message kept');
  assert.equal(texts[texts.length - 1], 'FINAL-QUESTION', 'last message kept');
  assert.ok(!texts.some((t) => t.includes('MIDDLE-1') || t.includes('TOOL-1') || t.includes('MIDDLE-2')), 'oldest dropped first');
  // Input untouched.
  assert.equal(messages.length, 8);
  assert.deepEqual(
    messages.map((m) => m.content),
    snapshot
  );
});

test('compactMessages drops a leading tool result orphaned by dropping its assistant call', () => {
  const messages = [
    { role: 'system', content: 'SYS' },
    { role: 'user', content: 'FIRST' },
    { role: 'assistant', content: 'CALL ' + 'x'.repeat(2000) },
    { role: 'tool', tool_call_id: 'call_1', content: 'RESULT-' + 'y'.repeat(500) },
    { role: 'user', content: 'NEXT-' + 'z'.repeat(2000) },
    { role: 'assistant', content: 'LAST2 ' + 'a'.repeat(2000) },
    { role: 'user', content: 'FINAL' }
  ];
  const r = compactMessages(messages, { budgetChars: 5000, toolResultChars: 20000 });
  const texts = r.messages.map((m) => String(m.content));
  assert.equal(r.dropped, 2, 'the assistant call and its orphaned tool result');
  assert.ok(!texts.some((t) => t.includes('RESULT-')), 'orphan tool result left out');
  assert.ok(!texts.some((t) => t.includes('CALL ')), 'assistant call left out');
  assert.match(texts[2], /^\[gemini-bridge: 2 earlier messages were left out/);
  assert.ok(r.chars <= 5000, `chars ${r.chars} within budget`);
});

test('compactMessages keeps a leading tool result that is within the last 2 messages', () => {
  const messages = [
    { role: 'user', content: 'FIRST' },
    { role: 'assistant', content: 'CALL ' + 'x'.repeat(3000) },
    { role: 'tool', tool_call_id: 'call_1', content: 'TOOL-KEEP ' + 'y'.repeat(1000) },
    { role: 'user', content: 'FINAL' }
  ];
  const r = compactMessages(messages, { budgetChars: 1200, toolResultChars: 20000 });
  const texts = r.messages.map((m) => String(m.content));
  assert.equal(r.dropped, 1, 'only the assistant call could be dropped');
  assert.ok(texts.some((t) => t.includes('TOOL-KEEP')), 'protected tool result kept');
  assert.equal(r.trimmed, 0);
});

test('compactMessages step c trims the last huge tool result when it alone exceeds the budget', () => {
  const toolText = 'A'.repeat(5000) + 'B'.repeat(5000);
  const messages = [
    { role: 'system', content: 'SYS' },
    { role: 'user', content: 'FIRST' },
    { role: 'assistant', content: 'CALL' },
    { role: 'tool', tool_call_id: 'call_1', content: toolText }
  ];
  const r = compactMessages(messages, { budgetChars: 3000, toolResultChars: 20000 });
  assert.equal(r.dropped, 0, 'last-2 messages cannot be dropped');
  assert.equal(r.trimmed, 1);
  const content = r.messages[r.messages.length - 1].content;
  assert.ok(content.length < toolText.length, 'tool result shrunk');
  assert.ok(content.startsWith('A'.repeat(1000)), 'head kept');
  assert.ok(content.endsWith('B'.repeat(500)), 'tail kept');
  assert.match(content, /…\[gemini-bridge trimmed \d+ chars to fit the webchat size limit\]…/);
  // Allowance is the remaining budget; the marker sits on top of it.
  assert.ok(content.length <= 2868 + 100, `content ${content.length} around the allowance`);
  assert.equal(messages[3].content, toolText, 'input not mutated');
});

/* ---------------- unit: isPromptTooLargeMessage ---------------- */

test('isPromptTooLargeMessage recognizes the Enterprise too-large texts', () => {
  assert.equal(
    isPromptTooLargeMessage('Gemini ตอบกลับไม่ได้ / คำขอนี้มีขนาดเกินขีดจำกัด ... 400 FAILED_PRECONDITION (PROMPT_TOO_LARGE)'),
    true
  );
  assert.equal(isPromptTooLargeMessage('400 FAILED_PRECONDITION (PROMPT_TOO_LARGE)'), true);
  assert.equal(isPromptTooLargeMessage('Prompt is too long'), true);
  assert.equal(isPromptTooLargeMessage('prompt too large'), true);
  assert.equal(isPromptTooLargeMessage('request is too large'), true);
  assert.equal(isPromptTooLargeMessage('context length exceeded'), true);
  assert.ok(PROMPT_TOO_LARGE_MESSAGE.startsWith('Prompt is too long'));
});

test('isPromptTooLargeMessage is false for quota texts', () => {
  assert.equal(isPromptTooLargeMessage('ขีดจำกัดการใช้งาน'), false);
  assert.equal(isPromptTooLargeMessage('daily limit reached'), false);
  assert.equal(isPromptTooLargeMessage('quota exceeded'), false);
  assert.equal(isPromptTooLargeMessage('hello'), false);
  assert.equal(isPromptTooLargeMessage(''), false);
  assert.equal(isPromptTooLargeMessage(undefined), false);
});

/* ---------------- integration helpers (as in test/policy-block.test.js) ---------------- */

function freePort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

async function startBridge(extraEnv = {}) {
  const env = {
    ...process.env,
    BRIDGE_THREADS_FILE: 'off',
    BRIDGE_USAGE_LOG: 'off',
    BRIDGE_BLOCKED_DIR: 'off',
    BRIDGE_TAB_WAIT_MS: '800'
  };
  delete env.BRIDGE_DEFAULT_PLATFORM;
  delete env.BRIDGE_REDACT_SECRETS;
  delete env.BRIDGE_POLICY_BLOCK;
  delete env.BRIDGE_MAX_CONTEXT_CHARS;
  delete env.BRIDGE_COMPACT_CHARS;
  delete env.BRIDGE_COMPACT_TOOL_RESULT_CHARS;
  for (const [key, value] of Object.entries(extraEnv)) env[key] = value;
  let lastOutput = '';
  for (let attempt = 0; attempt < 5; attempt++) {
    const port = await freePort();
    const child = spawn(process.execPath, ['cli.js', '-p', String(port)], {
      cwd: ROOT,
      env,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    let output = '';
    child.stdout.on('data', (d) => {
      output += d;
    });
    child.stderr.on('data', (d) => {
      output += d;
    });
    const base = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 10000;
    for (;;) {
      if (child.exitCode !== null) break;
      try {
        const res = await fetch(`${base}/api/status`);
        if (res.ok && child.exitCode === null) return { child, port, base, output: () => output };
      } catch {}
      if (Date.now() > deadline) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    lastOutput = output;
    if (child.exitCode === null) child.kill('SIGKILL');
    await Promise.race([new Promise((r) => child.once('exit', r)), new Promise((r) => setTimeout(r, 1000))]);
  }
  throw new Error(`bridge did not start.\n${lastOutput}`);
}

async function stopBridge(bridge) {
  const { child } = bridge;
  if (child.exitCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([
    new Promise((r) => child.once('exit', r)),
    new Promise((r) => setTimeout(r, 3000)).then(() => child.kill('SIGKILL'))
  ]);
}

async function getStatus(base) {
  const res = await fetch(`${base}/api/status`);
  assert.equal(res.ok, true);
  return res.json();
}

async function waitFor(base, predicate, label) {
  const deadline = Date.now() + 8000;
  for (;;) {
    let ok = false;
    try {
      ok = await predicate();
    } catch {}
    if (ok) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** A fake Enterprise tab answering each PROMPT from a script of { tooLarge } / { text }. */
function connectScriptedTab(port, url, script) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const prompts = [];
    ws.on('message', (data) => {
      let msg;
      try {
        msg = JSON.parse(data);
      } catch {
        return;
      }
      if (msg.type !== 'PROMPT') return;
      prompts.push(msg);
      const step = script[Math.min(prompts.length - 1, script.length - 1)];
      if (step.tooLarge) {
        ws.send(
          JSON.stringify({
            type: 'ERROR',
            id: msg.id,
            url,
            message: step.message || '400 FAILED_PRECONDITION (PROMPT_TOO_LARGE): the request is too large',
            errorType: 'prompt_too_large',
            code: 'prompt_too_large'
          })
        );
      } else {
        ws.send(JSON.stringify({ type: 'RESPONSE', id: msg.id, text: step.text || 'reply from tab', url }));
      }
    });
    ws.on('error', reject);
    ws.on('open', () => {
      ws.send(
        JSON.stringify({
          type: 'HELLO',
          platform: 'Gemini Enterprise',
          model: 'Gemini Enterprise (Auto)',
          url,
          ready: true,
          focused: true,
          capabilities: ['threads', 'prompt-ids'],
          version: 'test',
          signedIn: true,
          account: 'te***@example.com'
        })
      );
      setTimeout(() => resolve({ ws, prompts }), 100);
    });
  });
}

async function postJson(base, pathname, body, headers = {}) {
  const res = await fetch(`${base}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body)
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, text, headers: res.headers };
}

const ANTHROPIC_HEADERS = { 'x-api-key': 'anything', 'anthropic-version': '2023-06-01' };

/* ---------------- integration: reactive retry ---------------- */

test('reactive: a prompt_too_large reply is retried once as a new thread and can succeed', { timeout: 60000 }, async (t) => {
  const bridge = await startBridge();
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  const tab = await connectScriptedTab(
    port,
    'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s-compact-a',
    [{ tooLarge: true }, { text: 'recovered reply' }]
  );
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'enterprise tab connected');

  const r = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-enterprise',
    messages: [{ role: 'user', content: 'a fairly long conversation turn' }]
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.choices[0].message.content, 'recovered reply');
  assert.equal(tab.prompts.length, 2, 'one retry');
  assert.equal(tab.prompts[1].thread.mode, 'new', 'retry sent as a new thread');
  await waitFor(
    base,
    async () => bridge.output().includes('said the prompt is too large; retrying once in a new thread with a compacted transcript'),
    'compact retry log line'
  );
});

test('reactive: persistent prompt_too_large fails once-retried as 400 context_length_exceeded on both APIs', { timeout: 60000 }, async (t) => {
  const bridge = await startBridge();
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  const tab = await connectScriptedTab(port, 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s-compact-b', [
    { tooLarge: true }
  ]);
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'enterprise tab connected');

  let promptsBefore = tab.prompts.length;
  let r = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-enterprise',
    messages: [{ role: 'user', content: 'hello' }]
  });
  assert.equal(r.status, 400, r.text);
  assert.equal(r.json.error.type, 'invalid_request_error', r.text);
  assert.equal(r.json.error.code, 'context_length_exceeded', r.text);
  assert.ok(r.json.error.message.startsWith('Prompt is too long'), r.json.error.message);
  assert.equal(tab.prompts.length - promptsBefore, 2, 'exactly one retry typed for the OpenAI call');

  promptsBefore = tab.prompts.length;
  r = await postJson(
    base,
    '/v1/messages',
    { model: 'gemini-enterprise', max_tokens: 512, messages: [{ role: 'user', content: 'hello' }] },
    ANTHROPIC_HEADERS
  );
  assert.equal(r.status, 400, r.text);
  assert.equal(r.json.type, 'error', r.text);
  assert.equal(r.json.error.type, 'invalid_request_error', r.text);
  assert.ok(r.json.error.message.startsWith('Prompt is too long'), r.json.error.message);
  assert.equal(tab.prompts.length - promptsBefore, 2, 'exactly one retry typed for the Anthropic call');
});

/* ---------------- integration: proactive cap ---------------- */

test('proactive: an over-limit transcript is sent compacted as a new thread', { timeout: 60000 }, async (t) => {
  const bridge = await startBridge({ BRIDGE_MAX_CONTEXT_CHARS: '5000', BRIDGE_COMPACT_CHARS: '3000' });
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  const tab = await connectScriptedTab(port, 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s-compact-c', [
    { text: 'compacted reply' }
  ]);
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'enterprise tab connected');

  const messages = [
    { role: 'system', content: 'Be concise.' },
    { role: 'user', content: 'initial request ' + 'a'.repeat(100) }
  ];
  for (let i = 0; i < 9; i++) {
    messages.push({ role: 'assistant', content: `assistant block ${i} ` + 'b'.repeat(900) });
    messages.push({ role: 'tool', tool_call_id: `call_${i}`, content: `tool output ${i} ` + 'c'.repeat(900) });
  }
  messages.push({ role: 'assistant', content: 'summary so far ' + 'd'.repeat(500) });
  messages.push({ role: 'user', content: 'what next?' });

  const r = await postJson(base, '/v1/chat/completions', { model: 'gemini-enterprise', messages });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.choices[0].message.content, 'compacted reply');
  assert.equal(tab.prompts.length, 1, 'compacted before sending, no retry needed');
  assert.equal(tab.prompts[0].thread.mode, 'new', 'sent as a new thread');
  assert.ok(tab.prompts[0].text.length < 5000, `prompt is ${tab.prompts[0].text.length} chars`);
  assert.ok(tab.prompts[0].text.includes('[gemini-bridge: '), 'prompt carries the left-out note');
  assert.ok(tab.prompts[0].text.includes('earlier messages were left out'));
  await waitFor(
    base,
    async () => bridge.output().includes('starting a new thread with a compacted transcript'),
    'proactive compaction log line'
  );
});

/** Sends one more user turn and returns the bridge's answer appended to `messages`. */
async function nextTurn(base, messages, text) {
  messages.push({ role: 'user', content: text });
  const r = await postJson(base, '/v1/chat/completions', { model: 'gemini-enterprise', messages });
  assert.equal(r.status, 200, r.text);
  messages.push({ role: 'assistant', content: r.json.choices[0].message.content });
}

test('proactive: a prompt compaction cannot shrink stays in its thread instead of being resent every step', { timeout: 60000 }, async (t) => {
  const bridge = await startBridge({ BRIDGE_MAX_CONTEXT_CHARS: '5000', BRIDGE_COMPACT_CHARS: '3000' });
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  const tab = await connectScriptedTab(port, 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s-compact-d', [
    { text: 'first reply' },
    { text: 'second reply' },
    { text: 'third reply' }
  ]);
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'enterprise tab connected');

  // Compaction never drops or trims the system prompt, so this one alone keeps every rebuild over the limit.
  const messages = [{ role: 'system', content: 'rule '.repeat(1400) }];
  await nextTurn(base, messages, 'step one');
  await nextTurn(base, messages, 'step two');
  await nextTurn(base, messages, 'step three');

  assert.deepEqual(tab.prompts.map((p) => p.thread.mode), ['new', 'continue', 'continue']);
  assert.ok(tab.prompts[0].text.length > 5000, 'the first prompt has to carry everything');
  for (const p of tab.prompts.slice(1)) assert.ok(p.text.length < 1000, `resent ${p.text.length} chars`);
  assert.match(bridge.output(), /staying in the same thread/);
});

test('proactive: a grown conversation restarts once, then goes on with deltas', { timeout: 60000 }, async (t) => {
  const bridge = await startBridge({ BRIDGE_MAX_CONTEXT_CHARS: '5000', BRIDGE_COMPACT_CHARS: '3000' });
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  const tab = await connectScriptedTab(port, 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s-compact-e', [
    { text: 'ok' }
  ]);
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'enterprise tab connected');

  const messages = [{ role: 'system', content: 'Be concise.' }];
  for (let i = 0; i < 7; i++) await nextTurn(base, messages, `step ${i} ` + 'x'.repeat(900));

  const modes = tab.prompts.map((p) => p.thread.mode);
  assert.equal(modes.filter((m) => m === 'new').length, 2, modes.join(' '));
  assert.equal(modes[modes.length - 1], 'continue', modes.join(' '));
  const restart = tab.prompts[modes.lastIndexOf('new')];
  assert.ok(restart.text.length < 5000, `restarted with ${restart.text.length} chars`);
});
