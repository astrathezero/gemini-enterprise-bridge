'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const anthropic = require('../lib/anthropic');
const { policyBlockMode, policyBlockNotice } = require('../lib/redact');
const { REPLY_BLOCKED_HINT } = require('../lib/prompt');
const { maskPii } = require('../lib/pii');

const ROOT = path.join(__dirname, '..');

/* ---------------- unit: policyBlockNotice / policyBlockMode ---------------- */

test('policyBlockNotice without reasons is the plain content_policy notice', () => {
  const notice = policyBlockNotice(new Error('blocked'));
  assert.ok(
    notice.startsWith('[gemini-bridge] BLOCKED BY GEMINI ENTERPRISE POLICY (content_policy). '),
    notice
  );
  assert.ok(!notice.includes('content_policy:'), notice);
  assert.match(notice, /This message comes from the bridge, not the model/);
  assert.match(notice, /Gemini did not say what triggered the block/);
  assert.match(notice, /contains personal data \(national\/tax ID or bank numbers, names with salaries\) or credentials/);
  assert.match(notice, /Do not repeat the same request or re-read the same content/);
  assert.ok(!notice.includes('\n'), 'notice is one paragraph');
});

test('policyBlockNotice includes answerSkippedReasons when present', () => {
  const err = new Error('blocked');
  err.answerSkippedReasons = ['CUSTOMER_POLICY_VIOLATION'];
  const notice = policyBlockNotice(err);
  assert.ok(
    notice.startsWith('[gemini-bridge] BLOCKED BY GEMINI ENTERPRISE POLICY (content_policy: CUSTOMER_POLICY_VIOLATION). '),
    notice
  );

  const multi = policyBlockNotice({ answerSkippedReasons: ['CUSTOMER_POLICY_VIOLATION', 'OTHER_REASON'] });
  assert.ok(multi.includes('(content_policy: CUSTOMER_POLICY_VIOLATION, OTHER_REASON)'), multi);

  const fallback = policyBlockNotice({ reasons: ['CUSTOMER_POLICY_VIOLATION'] });
  assert.ok(fallback.includes('(content_policy: CUSTOMER_POLICY_VIOLATION)'), fallback);

  assert.ok(policyBlockNotice(null).includes('(content_policy).'));
  assert.ok(policyBlockNotice(undefined).includes('(content_policy).'));
  assert.ok(policyBlockNotice({ answerSkippedReasons: [] }).includes('(content_policy).'));
});

test('policyBlockNotice after a retry without the tool outputs points away from them', () => {
  const notice = policyBlockNotice({ answerSkippedReasons: ['CUSTOMER_POLICY_VIOLATION'], policyRetried: true, leftOutRetry: true });
  assert.ok(notice.startsWith('[gemini-bridge] BLOCKED BY GEMINI ENTERPRISE POLICY (content_policy: CUSTOMER_POLICY_VIOLATION). '), notice);
  assert.match(notice, /without the latest command outputs and it was still blocked/);
  assert.match(notice, /start a new session/);
  assert.ok(!notice.includes('\n'), 'notice is one paragraph');
});

test('policyBlockMode is reply unless BRIDGE_POLICY_BLOCK is exactly error (trimmed, case-insensitive)', () => {
  assert.equal(policyBlockMode({}), 'reply');
  assert.equal(policyBlockMode({ BRIDGE_POLICY_BLOCK: undefined }), 'reply');
  assert.equal(policyBlockMode({ BRIDGE_POLICY_BLOCK: '' }), 'reply');
  assert.equal(policyBlockMode({ BRIDGE_POLICY_BLOCK: 'reply' }), 'reply');
  assert.equal(policyBlockMode({ BRIDGE_POLICY_BLOCK: 'nonsense' }), 'reply');
  assert.equal(policyBlockMode({ BRIDGE_POLICY_BLOCK: 'error' }), 'error');
  assert.equal(policyBlockMode({ BRIDGE_POLICY_BLOCK: ' ERROR ' }), 'error');
  assert.equal(policyBlockMode({ BRIDGE_POLICY_BLOCK: 'Error' }), 'error');

  const prev = process.env.BRIDGE_POLICY_BLOCK;
  try {
    delete process.env.BRIDGE_POLICY_BLOCK;
    assert.equal(policyBlockMode(), 'reply');
    process.env.BRIDGE_POLICY_BLOCK = 'error';
    assert.equal(policyBlockMode(), 'error');
  } finally {
    if (prev === undefined) delete process.env.BRIDGE_POLICY_BLOCK;
    else process.env.BRIDGE_POLICY_BLOCK = prev;
  }
});

test('anthropic mapping: content_filter becomes stop_reason refusal (response and stream delta)', () => {
  const res = anthropic.toAnthropicResponse(
    { content: 'notice text', toolCalls: [], finishReason: 'content_filter', usage: { prompt_tokens: 3, completion_tokens: 2 } },
    { model: 'gemini-enterprise', id: 'msg_policy1' }
  );
  assert.equal(res.stop_reason, 'refusal');
  assert.equal(res.stop_sequence, null);
  assert.deepEqual(res.content, [{ type: 'text', text: 'notice text' }]);

  const events = anthropic.buildStreamEvents(res);
  const delta = events.find((e) => e.type === 'message_delta');
  assert.ok(delta, 'stream events include message_delta');
  assert.equal(delta.delta.stop_reason, 'refusal');

  // OpenAI-shaped completion with finish_reason content_filter maps the same way.
  const fromOpenAI = anthropic.toAnthropicResponse(
    {
      id: 'chatcmpl-1',
      choices: [{ message: { role: 'assistant', content: 'notice' }, finish_reason: 'content_filter' }],
      usage: { prompt_tokens: 1, completion_tokens: 1 }
    },
    { model: 'gemini-enterprise', id: 'msg_policy2' }
  );
  assert.equal(fromOpenAI.stop_reason, 'refusal');
});

/* ---------------- integration helpers (as in test/redact.test.js) ---------------- */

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
  const env = { ...process.env, BRIDGE_THREADS_FILE: 'off', BRIDGE_USAGE_LOG: 'off', BRIDGE_BLOCKED_DIR: 'off', BRIDGE_TAB_WAIT_MS: '800', ...extraEnv };
  delete env.BRIDGE_DEFAULT_PLATFORM;
  delete env.BRIDGE_REDACT_SECRETS;
  delete env.BRIDGE_POLICY_BLOCK;
  if (extraEnv.BRIDGE_REDACT_SECRETS) env.BRIDGE_REDACT_SECRETS = extraEnv.BRIDGE_REDACT_SECRETS;
  if (extraEnv.BRIDGE_POLICY_BLOCK) env.BRIDGE_POLICY_BLOCK = extraEnv.BRIDGE_POLICY_BLOCK;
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

function connectTab(port, { platform, model, url }) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const prompts = [];
    let replyText = `reply from ${platform}`;
    let errorReply = null;
    ws.on('message', (data) => {
      let msg;
      try {
        msg = JSON.parse(data);
      } catch {
        return;
      }
      if (msg.type !== 'PROMPT') return;
      prompts.push(msg);
      if (errorReply) {
        ws.send(JSON.stringify({ type: 'ERROR', id: msg.id, url, ...errorReply }));
      } else {
        ws.send(JSON.stringify({ type: 'RESPONSE', id: msg.id, text: replyText, url }));
      }
    });
    ws.on('error', () => {});
    ws.on('open', () => {
      ws.send(
        JSON.stringify({
          type: 'HELLO',
          platform,
          model,
          url,
          ready: true,
          focused: true,
          capabilities: ['threads', 'prompt-ids'],
          version: 'test',
          signedIn: true,
          account: 'te***@example.com'
        })
      );
      setTimeout(
        () => resolve({ ws, prompts, setReply: (text) => (replyText = text), setErrorReply: (err) => (errorReply = err) }),
        100
      );
    });
    ws.on('error', reject);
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

function assertOpenAINotice(r, { reason } = {}) {
  assert.equal(r.status, 200, r.text);
  assert.equal(r.headers.get('x-bridge-policy-block'), 'content_policy');
  assert.ok(r.json && r.json.choices && r.json.choices[0], r.text);
  assert.equal(r.json.choices[0].finish_reason, 'content_filter');
  const message = r.json.choices[0].message;
  assert.equal(message.role, 'assistant');
  assert.ok(message.content.includes('BLOCKED BY GEMINI ENTERPRISE POLICY'), message.content);
  if (reason) assert.ok(message.content.includes(reason), message.content);
  assert.equal(message.tool_calls, undefined);
  assert.ok(r.json.usage && typeof r.json.usage === 'object', r.text);
  assert.ok(!r.json.error, r.text);
}

function assertAnthropicNotice(r, { reason } = {}) {
  assert.equal(r.status, 200, r.text);
  assert.equal(r.headers.get('x-bridge-policy-block'), 'content_policy');
  assert.ok(r.json, r.text);
  assert.equal(r.json.type, 'message');
  assert.equal(r.json.stop_reason, 'refusal');
  assert.equal(r.json.content.length, 1);
  assert.equal(r.json.content[0].type, 'text');
  assert.ok(r.json.content[0].text.includes('BLOCKED BY GEMINI ENTERPRISE POLICY'), r.json.content[0].text);
  if (reason) assert.ok(r.json.content[0].text.includes(reason), r.json.content[0].text);
}

async function openAIStream(base) {
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-enterprise', stream: true, messages: [{ role: 'user', content: 'anything' }] })
  });
  const text = await res.text();
  const chunks = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice('data:'.length).trim();
    if (payload === '[DONE]') continue;
    chunks.push(JSON.parse(payload));
  }
  return { status: res.status, text, chunks };
}

function assertOpenAIStreamNotice({ status, text, chunks }, { reason } = {}) {
  assert.equal(status, 200, text);
  assert.ok(text.trimEnd().endsWith('[DONE]'), text);
  assert.doesNotMatch(text, /"error"\s*:/);
  const finish = chunks.find((c) => c.choices && c.choices[0] && c.choices[0].finish_reason === 'content_filter');
  assert.ok(finish, text);
  const content = chunks
    .map((c) => (c.choices && c.choices[0] && c.choices[0].delta ? c.choices[0].delta.content || '' : ''))
    .join('');
  assert.ok(content.includes('BLOCKED BY GEMINI ENTERPRISE POLICY'), content);
  if (reason) assert.ok(content.includes(reason), content);
}

async function anthropicStream(base) {
  const res = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...ANTHROPIC_HEADERS },
    body: JSON.stringify({
      model: 'gemini-enterprise',
      max_tokens: 512,
      stream: true,
      messages: [{ role: 'user', content: 'anything' }]
    })
  });
  const text = await res.text();
  const events = [];
  let currentEvent = null;
  for (const line of text.split('\n')) {
    if (line.startsWith('event:')) currentEvent = line.slice('event:'.length).trim();
    else if (line.startsWith('data:') && currentEvent) {
      events.push({ event: currentEvent, data: JSON.parse(line.slice('data:'.length).trim()) });
      currentEvent = null;
    }
  }
  return { status: res.status, text, events };
}

function assertAnthropicStreamNotice({ status, text, events }, { reason } = {}) {
  assert.equal(status, 200, text);
  assert.doesNotMatch(text, /event: error/);
  const delta = events.find((e) => e.data.type === 'message_delta');
  assert.ok(delta, text);
  assert.equal(delta.data.delta.stop_reason, 'refusal');
  const content = events
    .filter((e) => e.data.type === 'content_block_delta' && e.data.delta.type === 'text_delta')
    .map((e) => e.data.delta.text)
    .join('');
  assert.ok(content.includes('BLOCKED BY GEMINI ENTERPRISE POLICY'), content);
  if (reason) assert.ok(content.includes(reason), content);
}

const POLICY_REFUSAL_REPLY = 'Gemini Enterprise cannot reply as the input prompt is a security policy violation.';
const THAI_POLICY_REFUSAL_REPLY = 'ละเมิดนโยบายความปลอดภัย';

test('default reply mode: refusal text and extension ERROR become content_filter/refusal replies on both APIs', { timeout: 90000 }, async (t) => {
  // No BRIDGE_POLICY_BLOCK in env: reply is the default.
  const bridge = await startBridge();
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  const tab = await connectTab(port, {
    platform: 'Gemini Enterprise',
    model: 'Gemini Enterprise (Auto)',
    url: 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s9'
  });
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'enterprise tab connected');

  // --- refusal-text path (English) ---
  tab.setReply(POLICY_REFUSAL_REPLY);

  let r = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-enterprise',
    messages: [{ role: 'user', content: 'anything at all' }]
  });
  assertOpenAINotice(r);

  await waitFor(
    base,
    async () => bridge.output().includes('[Bridge] Gemini Enterprise blocked the prompt; told the agent (content_filter)'),
    'policy block told-agent log line'
  );
  await waitFor(
    base,
    async () => {
      const res = await fetch(`${base}/api/activity`);
      const data = await res.json();
      return (
        Array.isArray(data.entries) &&
        data.entries.some((e) => e.type === 'error' && /security policy/.test(e.message || ''))
      );
    },
    'policy block error activity logged'
  );

  assertOpenAIStreamNotice(await openAIStream(base));

  r = await postJson(
    base,
    '/v1/messages',
    { model: 'gemini-enterprise', max_tokens: 512, messages: [{ role: 'user', content: 'anything at all' }] },
    ANTHROPIC_HEADERS
  );
  assertAnthropicNotice(r);

  assertAnthropicStreamNotice(await anthropicStream(base));

  // --- refusal-text path (Thai) ---
  tab.setReply(THAI_POLICY_REFUSAL_REPLY);
  r = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-enterprise',
    messages: [{ role: 'user', content: 'anything at all' }]
  });
  assertOpenAINotice(r);

  // --- extension ERROR frame path (errorType content_policy) ---
  tab.setErrorReply({
    message:
      "Gemini Enterprise blocked the prompt (CUSTOMER_POLICY_VIOLATION): the organization's security policy rejected it, likely because tool output contained credentials or personal data.",
    errorType: 'content_policy',
    code: 'content_policy',
    answerSkippedReasons: ['CUSTOMER_POLICY_VIOLATION'],
    reasons: ['CUSTOMER_POLICY_VIOLATION']
  });

  r = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-enterprise',
    messages: [{ role: 'user', content: 'anything at all' }]
  });
  assertOpenAINotice(r, { reason: 'CUSTOMER_POLICY_VIOLATION' });

  assertOpenAIStreamNotice(await openAIStream(base), { reason: 'CUSTOMER_POLICY_VIOLATION' });

  r = await postJson(
    base,
    '/v1/messages',
    { model: 'gemini-enterprise', max_tokens: 512, messages: [{ role: 'user', content: 'anything at all' }] },
    ANTHROPIC_HEADERS
  );
  assertAnthropicNotice(r, { reason: 'CUSTOMER_POLICY_VIOLATION' });

  assertAnthropicStreamNotice(await anthropicStream(base), { reason: 'CUSTOMER_POLICY_VIOLATION' });
});

test('a policy block saves the prompt as sent (masked) to BRIDGE_BLOCKED_DIR', { timeout: 60000 }, async (t) => {
  const fs = require('fs');
  const os = require('os');
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-blocked-it-')), 'blocked');
  const bridge = await startBridge({ BRIDGE_BLOCKED_DIR: dir });
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  const tab = await connectTab(port, {
    platform: 'Gemini Enterprise',
    model: 'Gemini Enterprise (Auto)',
    url: 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s10'
  });
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'enterprise tab connected');

  // A normal reply saves nothing.
  let r = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-enterprise',
    messages: [{ role: 'user', content: 'hello' }]
  });
  assert.equal(r.status, 200);
  assert.equal(fs.existsSync(dir), false);

  tab.setErrorReply({
    message: 'Gemini Enterprise blocked the prompt (CUSTOMER_POLICY_VIOLATION).',
    errorType: 'content_policy',
    code: 'content_policy',
    answerSkippedReasons: ['CUSTOMER_POLICY_VIOLATION'],
    reasons: ['CUSTOMER_POLICY_VIOLATION']
  });
  r = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-enterprise',
    messages: [{ role: 'user', content: 'customer tax id 1100500123456, card 4111111111111111' }]
  });
  assertOpenAINotice(r, { reason: 'CUSTOMER_POLICY_VIOLATION' });

  await waitFor(base, async () => fs.existsSync(dir) && fs.readdirSync(dir).length === 1, 'blocked prompt file');
  const body = fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8');
  assert.match(body, /^platform: Gemini Enterprise$/m);
  assert.match(body, /^reasons: {2}CUSTOMER_POLICY_VIOLATION$/m);
  assert.match(body, /customer tax id PII_ID_[0-9a-f]{8}, card PII_CARD_[0-9a-f]{8}/);
  assert.ok(!body.includes('1100500123456') && !body.includes('4111111111111111'), 'the saved prompt is the masked one');
  // The prompt the tab received is the one on disk.
  assert.ok(body.includes(tab.prompts[tab.prompts.length - 1].text || tab.prompts[tab.prompts.length - 1].prompt));
  await waitFor(base, async () => bridge.output().includes('[Bridge] blocked prompt saved:'), 'saved log line');
});

/* ---------------- reply blocks: one automatic retry ---------------- */

test('policyRetrySettings / isLikelyReplyBlock: on by default with a 10 s floor', () => {
  const { policyRetrySettings, isLikelyReplyBlock } = require('../lib/redact');
  assert.deepEqual(policyRetrySettings({}), { enabled: true, minMs: 10000 });
  assert.deepEqual(policyRetrySettings({ BRIDGE_POLICY_RETRY: 'off', BRIDGE_POLICY_RETRY_MIN_MS: '2500' }), { enabled: false, minMs: 2500 });
  assert.deepEqual(policyRetrySettings({ BRIDGE_POLICY_RETRY_MIN_MS: 'x' }), { enabled: true, minMs: 10000 });
  assert.equal(isLikelyReplyBlock(19000, { enabled: true, minMs: 10000 }), true);
  assert.equal(isLikelyReplyBlock(6000, { enabled: true, minMs: 10000 }), false);
  assert.equal(isLikelyReplyBlock(undefined, { enabled: true, minMs: 10000 }), false);
});

test('policyBlockNotice for a reply block tells the agent its tool results were fine', () => {
  const notice = policyBlockNotice({ reasons: ['CUSTOMER_POLICY_VIOLATION'], likelyReplyBlock: true, policyRetried: true });
  assert.match(notice, /^\[gemini-bridge\] BLOCKED BY GEMINI ENTERPRISE POLICY \(content_policy: CUSTOMER_POLICY_VIOLATION\)\. /);
  assert.match(notice, /about the model's own reply rather than your prompt/);
  assert.match(notice, /it came again when the bridge retried/);
  assert.match(notice, /Your tool results were probably fine/);
  assert.ok(!/Do not repeat the same request/.test(notice), notice);
  assert.ok(!notice.includes('\n'));
});

/** A fake Enterprise tab that answers each PROMPT from a script of { delayMs, block | text }. */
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
      setTimeout(() => {
        if (step.block) {
          ws.send(
            JSON.stringify({
              type: 'ERROR',
              id: msg.id,
              url,
              message: 'Gemini Enterprise blocked the prompt (CUSTOMER_POLICY_VIOLATION).',
              errorType: 'content_policy',
              code: 'content_policy',
              answerSkippedReasons: ['CUSTOMER_POLICY_VIOLATION'],
              reasons: ['CUSTOMER_POLICY_VIOLATION'],
              ...(typeof step.partialReply === 'string' ? { partialReply: step.partialReply } : {}),
              ...(typeof step.elapsedMs === 'number' ? { elapsedMs: step.elapsedMs } : {})
            })
          );
        } else {
          const text = typeof step.text === 'function' ? step.text(msg.text) : step.text;
          ws.send(JSON.stringify({ type: 'RESPONSE', id: msg.id, text, url }));
        }
      }, step.delayMs || 0);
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

test('a late block (likely the reply) is retried once; an early block (the prompt) is not', { timeout: 60000 }, async (t) => {
  const bridge = await startBridge({ BRIDGE_POLICY_RETRY_MIN_MS: '300' });
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  const url = 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s11';
  const ask = (content) => postJson(base, '/v1/chat/completions', { model: 'gemini-enterprise', messages: [{ role: 'user', content }] });

  // Late block, then a clean answer: the agent only ever sees the answer.
  let tab = await connectScriptedTab(port, url, [{ delayMs: 400, block: true }, { text: 'second try passed' }]);
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'tab connected');
  let r = await ask('first question');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.choices[0].message.content, 'second try passed');
  assert.equal(r.headers.get('x-bridge-policy-block'), null);
  assert.equal(tab.prompts.length, 2);
  assert.equal(tab.prompts[1].text, `${tab.prompts[0].text}\n\n${REPLY_BLOCKED_HINT}`, 'the retry resends the prompt with the placeholder-data hint');
  await waitFor(base, async () => bridge.output().includes('blocked the reply after 0s'), 'retry log line');
  tab.ws.close();
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 0, 'tab gone');

  // Late block twice: one retry only, then the reply-block notice.
  tab = await connectScriptedTab(port, url, [{ delayMs: 400, block: true }]);
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'tab connected');
  r = await ask('second question');
  assertOpenAINotice(r, { reason: 'CUSTOMER_POLICY_VIOLATION' });
  assert.match(r.json.choices[0].message.content, /about the model's own reply/);
  assert.equal(tab.prompts.length, 2);
  tab.ws.close();
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 0, 'tab gone');

  // Early block: the prompt itself; resending would only repeat it.
  tab = await connectScriptedTab(port, url, [{ delayMs: 0, block: true }, { text: 'should not be asked' }]);
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'tab connected');
  r = await ask('third question');
  assertOpenAINotice(r, { reason: 'CUSTOMER_POLICY_VIOLATION' });
  assert.match(r.json.choices[0].message.content, /Do not repeat the same request/);
  assert.equal(tab.prompts.length, 1);
});

test('BRIDGE_POLICY_RETRY=0 turns the retry off', { timeout: 60000 }, async (t) => {
  const bridge = await startBridge({ BRIDGE_POLICY_RETRY_MIN_MS: '300', BRIDGE_POLICY_RETRY: '0' });
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  const tab = await connectScriptedTab(port, 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s12', [
    { delayMs: 400, block: true },
    { text: 'should not be asked' }
  ]);
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'tab connected');
  const r = await postJson(base, '/v1/chat/completions', { model: 'gemini-enterprise', messages: [{ role: 'user', content: 'q' }] });
  assertOpenAINotice(r, { reason: 'CUSTOMER_POLICY_VIOLATION' });
  assert.equal(tab.prompts.length, 1);
});

test('reply text seen before a block marks it a reply block (retried even when fast) and is saved per attempt', { timeout: 60000 }, async (t) => {
  const fs = require('fs');
  const os = require('os');
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-blocked-partial-')), 'blocked');
  // A high floor: only the reply text can make these count as reply blocks.
  const bridge = await startBridge({ BRIDGE_POLICY_RETRY_MIN_MS: '60000', BRIDGE_BLOCKED_DIR: dir });
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  const tab = await connectScriptedTab(port, 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s13', [
    { block: true, partialReply: 'Running the upload: lftp -u deploy,hunter2 ftp.example.test' },
    { block: true, partialReply: '' }
  ]);
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'tab connected');
  const r = await postJson(base, '/v1/chat/completions', { model: 'gemini-enterprise', messages: [{ role: 'user', content: 'deploy it' }] });
  assertOpenAINotice(r, { reason: 'CUSTOMER_POLICY_VIOLATION' });
  assert.equal(tab.prompts.length, 2, 'retried once because reply text was seen');
  // The partial reply never reaches the agent.
  assert.ok(!r.json.choices[0].message.content.includes('hunter2'));

  await waitFor(base, async () => fs.existsSync(dir) && fs.readdirSync(dir).length === 1, 'blocked prompt file');
  const body = fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8');
  assert.match(body, /^attempts: \d+s, \d+s to block$/m);
  assert.match(body, /===== blocked attempt 1\/2: reply seen before the block \(59 chars\) =====\nRunning the upload: lftp -u deploy,hunter2 ftp\.example\.test\n/);
  assert.match(body, /===== blocked attempt 2\/2: reply seen before the block: none \(blocked before any reply text appeared\) =====/);
});

/* ---------------- withheld retry: credential-handling lines ---------------- */

test('a reply retry blocked again in a continued thread falls back once to a new thread with the hint', { timeout: 60000 }, async (t) => {
  const bridge = await startBridge({ BRIDGE_POLICY_RETRY_MIN_MS: '300', BRIDGE_POLICY_WITHHOLD: '1' });
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  const tab = await connectScriptedTab(port, 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s19', [
    { text: 'first answer' },
    { delayMs: 400, block: true },
    { delayMs: 400, block: true },
    { text: 'third try passed' }
  ]);
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'tab connected');
  const first = await postJson(base, '/v1/chat/completions', { model: 'gemini-enterprise', messages: [{ role: 'user', content: 'first question' }] });
  assert.equal(first.status, 200, first.text);
  const r = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-enterprise',
    messages: [
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'first answer' },
      { role: 'user', content: 'second question' }
    ]
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.choices[0].message.content, 'third try passed');
  assert.equal(tab.prompts.length, 4);
  assert.notEqual(tab.prompts[1].thread.mode, 'new', 'second request continues the thread');
  assert.deepEqual(tab.prompts[2].thread, tab.prompts[1].thread, 'first retry stays in the thread');
  assert.equal(tab.prompts[3].thread.mode, 'new', 'second retry moves to a new thread');
  assert.ok(tab.prompts[3].text.includes('first question'), 'new thread carries the full transcript');
  assert.ok(tab.prompts[3].text.endsWith(REPLY_BLOCKED_HINT), 'new thread carries the hint');
});

test('a late block with no reply text also skips the withheld retry and resends with the hint', { timeout: 60000 }, async (t) => {
  const { WITHHELD_MARKER } = require('../lib/withhold');
  const bridge = await startBridge({ BRIDGE_POLICY_RETRY_MIN_MS: '300', BRIDGE_POLICY_WITHHOLD: '1' });
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  const tab = await connectScriptedTab(port, 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s18', [
    { delayMs: 400, block: true },
    { text: 'second try passed' }
  ]);
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'tab connected');
  const r = await postJson(base, '/v1/chat/completions', { model: 'gemini-enterprise', messages: RISKY_MESSAGES });
  assert.equal(r.status, 200, r.text);
  assert.equal(tab.prompts.length, 2);
  assert.ok(!tab.prompts[1].text.includes(WITHHELD_MARKER), 'nothing withheld on a late block');
  assert.ok(tab.prompts[1].text.endsWith(REPLY_BLOCKED_HINT), 'retry carries the placeholder-data hint');
});

test('a block after reply text skips the withheld retry and resends into the same thread with the hint', { timeout: 60000 }, async (t) => {
  const { WITHHELD_MARKER } = require('../lib/withhold');
  const bridge = await startBridge({ BRIDGE_POLICY_RETRY_MIN_MS: '60000', BRIDGE_POLICY_WITHHOLD: '1' });
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  const tab = await connectScriptedTab(port, 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s17', [
    { block: true, partialReply: 'national_id => 1101700203451' },
    { text: 'second try passed' }
  ]);
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'tab connected');
  const r = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-enterprise',
    messages: [
      { role: 'user', content: 'summarize the file you read' },
      { role: 'tool', tool_call_id: 'call_1', content: "$clientSecret = getenv('X');\n$other = 1;" }
    ]
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.choices[0].message.content, 'second try passed');
  assert.equal(tab.prompts.length, 2);
  assert.ok(!tab.prompts[1].text.includes(WITHHELD_MARKER), 'nothing withheld: the prompt itself passed');
  assert.ok(tab.prompts[1].text.endsWith(REPLY_BLOCKED_HINT), 'retry carries the placeholder-data hint');
  assert.deepEqual(tab.prompts[1].thread, tab.prompts[0].thread, 'the retry stays in the same thread');
});

const RISKY_MESSAGES = [
  { role: 'user', content: 'summarize the file you read' },
  { role: 'tool', tool_call_id: 'call_1', content: "$clientSecret = getenv('X');\n$other = 1;" }
];

test('an early block whose tool message handles credentials is retried once in a new thread with the lines withheld', { timeout: 60000 }, async (t) => {
  const { WITHHELD_MARKER } = require('../lib/withhold');
  const bridge = await startBridge({ BRIDGE_POLICY_RETRY_MIN_MS: '10000', BRIDGE_POLICY_WITHHOLD: '1' });
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  const tab = await connectScriptedTab(port, 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s14', [
    { delayMs: 0, block: true },
    { text: 'second try passed' }
  ]);
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'tab connected');
  const r = await postJson(base, '/v1/chat/completions', { model: 'gemini-enterprise', messages: RISKY_MESSAGES });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.choices[0].message.content, 'second try passed');
  assert.equal(r.headers.get('x-bridge-policy-block'), null);
  assert.equal(tab.prompts.length, 2, 'retried once despite the early block');
  assert.ok(tab.prompts[0].text.includes('clientSecret'), 'first prompt carries the credential-handling line');
  assert.ok(!tab.prompts[1].text.includes('clientSecret'), 'second prompt has the line withheld');
  assert.ok(tab.prompts[1].text.includes(WITHHELD_MARKER), 'second prompt carries the withheld marker');
  assert.equal(tab.prompts[1].thread.mode, 'new', 'retry is sent as a new thread');
  await waitFor(
    base,
    async () => bridge.output().includes('blocked the prompt; retrying once in a new thread with 1 policy-sensitive span(s) withheld'),
    'withheld retry log line'
  );
});

test('an early block whose tool message names chapter.checkPaidAccess is retried once in a new thread with the line withheld', { timeout: 60000 }, async (t) => {
  const { WITHHELD_MARKER } = require('../lib/withhold');
  const bridge = await startBridge({ BRIDGE_POLICY_RETRY_MIN_MS: '10000', BRIDGE_POLICY_WITHHOLD: '1' });
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  const tab = await connectScriptedTab(port, 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s25', [
    { delayMs: 0, block: true },
    { text: 'second try passed' }
  ]);
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'tab connected');
  const r = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-enterprise',
    messages: [
      { role: 'user', content: 'summarize the file you read' },
      {
        role: 'tool',
        tool_call_id: 'call_1',
        content: 'const allowed = chapter.checkPaidAccess(member);\nconst count = 1;'
      }
    ]
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.choices[0].message.content, 'second try passed');
  assert.equal(r.headers.get('x-bridge-policy-block'), null);
  assert.equal(tab.prompts.length, 2, 'retried once despite the early block');
  assert.ok(tab.prompts[0].text.includes('checkPaidAccess'), 'first prompt carries the access-control line');
  assert.ok(!tab.prompts[1].text.includes('checkPaidAccess'), 'second prompt has the line withheld');
  assert.ok(tab.prompts[1].text.includes(WITHHELD_MARKER), 'second prompt carries the withheld marker');
  assert.equal(tab.prompts[1].thread.mode, 'new', 'retry is sent as a new thread');
  await waitFor(
    base,
    async () => bridge.output().includes('blocked the prompt; retrying once in a new thread with 1 policy-sensitive span(s) withheld'),
    'withheld retry log line'
  );
});

test('BRIDGE_POLICY_WITHHOLD=0 turns the withheld retry off (early block is not retried)', { timeout: 60000 }, async (t) => {
  const bridge = await startBridge({ BRIDGE_POLICY_RETRY_MIN_MS: '10000', BRIDGE_POLICY_WITHHOLD: '0' });
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  const tab = await connectScriptedTab(port, 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s15', [
    { delayMs: 0, block: true },
    { text: 'should not be asked' }
  ]);
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'tab connected');
  const r = await postJson(base, '/v1/chat/completions', { model: 'gemini-enterprise', messages: RISKY_MESSAGES });
  assertOpenAINotice(r, { reason: 'CUSTOMER_POLICY_VIOLATION' });
  assert.match(r.json.choices[0].message.content, /Do not repeat the same request/);
  assert.equal(tab.prompts.length, 1);
});

test('a request with nothing risky behaves as before (late block retried into the same thread)', { timeout: 60000 }, async (t) => {
  const bridge = await startBridge({ BRIDGE_POLICY_RETRY_MIN_MS: '300', BRIDGE_POLICY_WITHHOLD: '1' });
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  const tab = await connectScriptedTab(port, 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s16', [
    { delayMs: 400, block: true },
    { text: 'second try passed' }
  ]);
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'tab connected');
  const r = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-enterprise',
    messages: [{ role: 'user', content: 'first question' }]
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.choices[0].message.content, 'second try passed');
  assert.equal(tab.prompts.length, 2);
  assert.equal(tab.prompts[1].text, `${tab.prompts[0].text}\n\n${REPLY_BLOCKED_HINT}`, 'the retry resends the prompt with the placeholder-data hint');
  assert.deepEqual(tab.prompts[1].thread, tab.prompts[0].thread, 'the retry stays in the same thread');
});

test('a withheld retry blocked again is followed by one retry without the tool outputs, then the notice', { timeout: 60000 }, async (t) => {
  const { WITHHELD_MARKER, LEFT_OUT_NOTE } = require('../lib/withhold');
  const bridge = await startBridge({ BRIDGE_POLICY_RETRY_MIN_MS: '10000', BRIDGE_POLICY_WITHHOLD: '1' });
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  const tab = await connectScriptedTab(port, 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s17', [
    { delayMs: 0, block: true },
    { delayMs: 0, block: true },
    { delayMs: 0, block: true },
    { text: 'should not be asked' }
  ]);
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'tab connected');
  const r = await postJson(base, '/v1/chat/completions', { model: 'gemini-enterprise', messages: RISKY_MESSAGES });
  assertOpenAINotice(r, { reason: 'CUSTOMER_POLICY_VIOLATION' });
  assert.match(r.json.choices[0].message.content, /without the latest command outputs and it was still blocked/);
  assert.equal(tab.prompts.length, 3, 'one retry of each kind');
  assert.ok(!tab.prompts[1].text.includes('clientSecret'));
  assert.ok(tab.prompts[1].text.includes(WITHHELD_MARKER));
  assert.ok(tab.prompts[1].text.includes('$other = 1;'), 'the withheld retry keeps the rest of the output');
  assert.equal(tab.prompts[1].thread.mode, 'new');
  assert.ok(!tab.prompts[2].text.includes('$other = 1;'), 'the last retry carries nothing of the output');
  assert.ok(tab.prompts[2].text.includes(LEFT_OUT_NOTE));
  assert.ok(tab.prompts[2].text.includes('summarize the file you read'));
  assert.equal(tab.prompts[2].thread.mode, 'new');
});

test('a withheld retry blocked after reply text keeps the tool outputs and reports the withheld retry', { timeout: 60000 }, async (t) => {
  const bridge = await startBridge({ BRIDGE_POLICY_RETRY_MIN_MS: '10000', BRIDGE_POLICY_WITHHOLD: '1' });
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  const tab = await connectScriptedTab(port, 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s26', [
    { delayMs: 0, block: true },
    { delayMs: 0, block: true, partialReply: 'The file sets' },
    { text: 'should not be asked' }
  ]);
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'tab connected');
  const r = await postJson(base, '/v1/chat/completions', { model: 'gemini-enterprise', messages: RISKY_MESSAGES });
  assertOpenAINotice(r, { reason: 'CUSTOMER_POLICY_VIOLATION' });
  const content = r.json.choices[0].message.content;
  assert.match(content, /already retried once in a new thread with policy-sensitive lines withheld \(credentials and access-control function names\)/);
  assert.match(content, /still blocked/);
  assert.match(content, /without re-reading files that handle credentials or access-control functions/);
  assert.ok(!content.includes('\n'), 'notice is one paragraph');
  assert.equal(tab.prompts.length, 2, 'the second prompt itself passed');
});

for (const [name, last, status] of [
  ['passes', { text: 'the retry passed' }, 'the retry passed'],
  ['is blocked too', { delayMs: 0, block: true, partialReply: 'The file sets' }, null]
]) {
  test(`a reply blocked after the tool outputs were left out is retried once with the hint, which ${name}`, { timeout: 60000 }, async (t) => {
    const { LEFT_OUT_NOTE } = require('../lib/withhold');
    const bridge = await startBridge({ BRIDGE_POLICY_RETRY_MIN_MS: '10000', BRIDGE_POLICY_WITHHOLD: '1' });
    t.after(() => stopBridge(bridge));
    const { base, port } = bridge;
    const tab = await connectScriptedTab(port, 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s27', [
      { delayMs: 0, block: true },
      { delayMs: 0, block: true, partialReply: 'The file sets' },
      last
    ]);
    t.after(() => tab.ws.close());
    await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'tab connected');
    const messages = [
      { role: 'user', content: 'show the last commit' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'shell', arguments: '{"command":"git log -1"}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'abc1234 a commit' }
    ];
    const r = await postJson(base, '/v1/chat/completions', { model: 'gemini-enterprise', messages });
    if (status) assert.equal(r.json.choices[0].message.content, status);
    else {
      assertOpenAINotice(r, { reason: 'CUSTOMER_POLICY_VIOLATION' });
      assert.match(r.json.choices[0].message.content, /about the model's own reply rather than your prompt/);
    }
    assert.equal(tab.prompts.length, 3);
    assert.ok(tab.prompts[1].text.includes(LEFT_OUT_NOTE));
    assert.ok(tab.prompts[2].text.includes(LEFT_OUT_NOTE) && tab.prompts[2].text.endsWith(REPLY_BLOCKED_HINT));
  });
}

test('tool outputs the policy keeps rejecting are left out for good, and only those', { timeout: 60000 }, async (t) => {
  const fs = require('fs');
  const os = require('os');
  const { LEFT_OUT_NOTE } = require('../lib/withhold');
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-blocked-leftout-')), 'blocked');
  const bridge = await startBridge({ BRIDGE_POLICY_RETRY_MIN_MS: '10000', BRIDGE_POLICY_WITHHOLD: '1', BRIDGE_BLOCKED_DIR: dir });
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  const call = (file) => ({ text: '```tool_call\n' + JSON.stringify({ name: 'read_file', arguments: { path: file } }) + '\n```' });
  const tab = await connectScriptedTab(port, 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s27', [
    call('a.txt'),
    call('b.txt'),
    { delayMs: 0, block: true },
    { text: 'went on without b' },
    call('c.txt'),
    { delayMs: 0, block: true },
    { text: 'went on without c' }
  ]);
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'tab connected');

  const tools = [
    {
      type: 'function',
      function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }
    }
  ];
  const messages = [{ role: 'user', content: 'read the files' }];
  const turn = async (...added) => {
    messages.push(...added);
    const r = await postJson(base, '/v1/chat/completions', { model: 'gemini-enterprise', messages, tools });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.headers.get('x-bridge-policy-block'), null);
    const { message } = r.json.choices[0];
    messages.push(message);
    return message;
  };
  const output = (message, content) => ({ role: 'tool', tool_call_id: message.tool_calls[0].id, content });

  const a = await turn();
  const b = await turn(output(a, 'content of file a'));
  const afterB = await turn(output(b, 'content of file b'));
  assert.equal(afterB.content, 'went on without b');
  assert.equal(tab.prompts.length, 4, 'nothing to withhold line by line: straight to the retry without the output');
  assert.notEqual(tab.prompts[2].thread.mode, 'new');
  assert.ok(tab.prompts[2].text.includes('content of file b'), 'the blocked prompt carried the output');
  assert.equal(tab.prompts[3].thread.mode, 'new');
  assert.ok(tab.prompts[3].text.includes('content of file a'), 'outputs the conversation had accepted stay');
  assert.ok(!tab.prompts[3].text.includes('content of file b'));
  assert.equal(tab.prompts[3].text.split(LEFT_OUT_NOTE).length - 1, 1);

  // The request succeeded, so the prompt that was blocked is only on disk.
  await waitFor(base, async () => fs.existsSync(dir) && fs.readdirSync(dir).length === 1, 'blocked prompt file');
  const saved = fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8');
  assert.match(saved, /^prompts: +1 /m);
  assert.ok(saved.includes('content of file b'));

  // The new thread goes on by delta, without the rejected output.
  const c = await turn({ role: 'user', content: 'now read c' });
  assert.notEqual(tab.prompts[4].thread.mode, 'new');
  assert.ok(!tab.prompts[4].text.includes('content of file'));

  // The next block rebuilds the transcript: b stays out although the harness still sends it.
  const afterC = await turn(output(c, 'content of file c'));
  assert.equal(afterC.content, 'went on without c');
  assert.equal(tab.prompts.length, 7);
  assert.equal(tab.prompts[6].thread.mode, 'new');
  assert.ok(tab.prompts[6].text.includes('content of file a'));
  assert.ok(!tab.prompts[6].text.includes('content of file b'));
  assert.ok(!tab.prompts[6].text.includes('content of file c'));
  assert.equal(tab.prompts[6].text.split(LEFT_OUT_NOTE).length - 1, 2);
});

test('extension-reported small elapsedMs overrides a slow wall-clock block and triggers the early withheld retry', { timeout: 60000 }, async (t) => {
  const { WITHHELD_MARKER } = require('../lib/withhold');
  const bridge = await startBridge({ BRIDGE_POLICY_RETRY_MIN_MS: '300', BRIDGE_POLICY_WITHHOLD: '1' });
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  // The block arrives 400 ms after sending (over the 300 ms reply-block
  // floor), but the extension reports it happened 10 ms after sending: the
  // prompt itself was blocked, so the withheld retry must run instead of
  // the reply retry.
  const tab = await connectScriptedTab(port, 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s21', [
    { delayMs: 400, block: true, elapsedMs: 10 },
    { text: 'second try passed' }
  ]);
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'tab connected');
  const r = await postJson(base, '/v1/chat/completions', { model: 'gemini-enterprise', messages: RISKY_MESSAGES });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.choices[0].message.content, 'second try passed');
  assert.equal(r.headers.get('x-bridge-policy-block'), null);
  assert.equal(tab.prompts.length, 2, 'retried once with the credential lines withheld');
  assert.ok(tab.prompts[0].text.includes('clientSecret'), 'first prompt carries the credential-handling line');
  assert.ok(!tab.prompts[1].text.includes('clientSecret'), 'second prompt has the line withheld');
  assert.ok(tab.prompts[1].text.includes(WITHHELD_MARKER), 'second prompt carries the withheld marker');
  assert.equal(tab.prompts[1].thread.mode, 'new', 'withheld retry is sent as a new thread');
  await waitFor(
    base,
    async () => bridge.output().includes('blocked the prompt; retrying once in a new thread with 1 policy-sensitive span(s) withheld'),
    'withheld retry log line'
  );
});

test('a new-thread request blocked late twice falls back to a third attempt in a new thread with credential lines withheld', { timeout: 60000 }, async (t) => {
  const { WITHHELD_MARKER } = require('../lib/withhold');
  const bridge = await startBridge({ BRIDGE_POLICY_RETRY_MIN_MS: '300', BRIDGE_POLICY_WITHHOLD: '1' });
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  const tab = await connectScriptedTab(port, 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s22', [
    { delayMs: 400, block: true },
    { delayMs: 400, block: true },
    { text: 'third try passed' }
  ]);
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'tab connected');
  const r = await postJson(base, '/v1/chat/completions', { model: 'gemini-enterprise', messages: RISKY_MESSAGES });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.choices[0].message.content, 'third try passed');
  assert.equal(r.headers.get('x-bridge-policy-block'), null);
  assert.equal(tab.prompts.length, 3, 'late block, reply retry, then the withheld new-thread attempt');
  assert.equal(tab.prompts[0].thread.mode, 'new', 'the request itself starts a new thread');
  assert.deepEqual(tab.prompts[1].thread, tab.prompts[0].thread, 'the reply retry stays in the same thread');
  assert.ok(tab.prompts[1].text.endsWith(REPLY_BLOCKED_HINT), 'the reply retry carries the hint');
  assert.equal(tab.prompts[2].thread.mode, 'new', 'the third attempt is a new thread');
  assert.ok(tab.prompts[0].text.includes('clientSecret'), 'first prompt carries the credential-handling line');
  assert.ok(!tab.prompts[2].text.includes('clientSecret'), 'third prompt has the line withheld');
  assert.ok(tab.prompts[2].text.includes(WITHHELD_MARKER), 'third prompt carries the withheld marker');
  assert.ok(tab.prompts[2].text.endsWith(REPLY_BLOCKED_HINT), 'third prompt still carries the hint');
  await waitFor(
    base,
    async () => bridge.output().includes('blocked the reply again; retrying once in a new thread with 1 policy-sensitive span(s) withheld'),
    'third-attempt withheld retry log line'
  );
});

test('a third attempt blocked in the middle of the reply is reported as a reply block, not as a rejected prompt', { timeout: 60000 }, async (t) => {
  const bridge = await startBridge({ BRIDGE_POLICY_RETRY_MIN_MS: '300', BRIDGE_POLICY_WITHHOLD: '1' });
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  const tab = await connectScriptedTab(port, 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s24', [
    { delayMs: 400, block: true },
    { delayMs: 400, block: true },
    { delayMs: 400, block: true, partialReply: 'The file sets' }
  ]);
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'tab connected');
  const r = await postJson(base, '/v1/chat/completions', { model: 'gemini-enterprise', messages: RISKY_MESSAGES });
  assertOpenAINotice(r, { reason: 'CUSTOMER_POLICY_VIOLATION' });
  assert.match(r.json.choices[0].message.content, /about the model's own reply rather than your prompt/);
  assert.equal(tab.prompts.length, 3);
});

test('a new-thread request blocked late every time ends with one attempt without the tool outputs', { timeout: 60000 }, async (t) => {
  const { WITHHELD_MARKER, LEFT_OUT_NOTE } = require('../lib/withhold');
  const bridge = await startBridge({ BRIDGE_POLICY_RETRY_MIN_MS: '300', BRIDGE_POLICY_WITHHOLD: '1' });
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  const tab = await connectScriptedTab(port, 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s23', [
    { delayMs: 400, block: true }
  ]);
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'tab connected');
  const r = await postJson(base, '/v1/chat/completions', { model: 'gemini-enterprise', messages: RISKY_MESSAGES });
  assertOpenAINotice(r, { reason: 'CUSTOMER_POLICY_VIOLATION' });
  assert.match(r.json.choices[0].message.content, /without the latest command outputs and it was still blocked/);
  assert.equal(tab.prompts.length, 4, 'late block, reply retry, one withheld attempt, one without the outputs');
  assert.ok(!tab.prompts[2].text.includes('clientSecret'), 'third prompt has the line withheld');
  assert.ok(tab.prompts[2].text.includes(WITHHELD_MARKER), 'third prompt carries the withheld marker');
  assert.ok(!tab.prompts[3].text.includes('$other = 1;'), 'fourth prompt carries nothing of the output');
  assert.ok(tab.prompts[3].text.includes(LEFT_OUT_NOTE));
  assert.ok(tab.prompts[3].text.endsWith(REPLY_BLOCKED_HINT), 'fourth prompt still carries the hint');
});

test('a proactively compacted conversation keeps its compaction on the withheld retry', { timeout: 60000 }, async (t) => {
  const { WITHHELD_MARKER } = require('../lib/withhold');
  const bridge = await startBridge({
    BRIDGE_POLICY_RETRY_MIN_MS: '10000',
    BRIDGE_POLICY_WITHHOLD: '1',
    BRIDGE_MAX_CONTEXT_CHARS: '5000',
    BRIDGE_COMPACT_CHARS: '3000'
  });
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  const tab = await connectScriptedTab(port, 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s24', [
    { delayMs: 0, block: true },
    { text: 'withheld compact retry passed' }
  ]);
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'tab connected');

  const messages = [
    { role: 'system', content: 'Be concise.' },
    { role: 'user', content: 'initial request ' + 'a'.repeat(100) }
  ];
  for (let i = 0; i < 9; i++) {
    messages.push({ role: 'assistant', content: `assistant block ${i} ` + 'b'.repeat(900) });
    messages.push({ role: 'tool', tool_call_id: `call_${i}`, content: `tool output ${i} ` + 'c'.repeat(900) });
  }
  messages.push({ role: 'assistant', content: 'summary so far ' + 'd'.repeat(500) });
  // Near the end, so proactive compaction keeps it (and the first block can
  // be withheld): the credential-handling line from RISKY_MESSAGES.
  messages.push({ role: 'tool', tool_call_id: 'call_risky', content: "$clientSecret = getenv('X');\n$other = 1;" });
  messages.push({ role: 'user', content: 'what next?' });

  const r = await postJson(base, '/v1/chat/completions', { model: 'gemini-enterprise', messages });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.choices[0].message.content, 'withheld compact retry passed');
  assert.equal(tab.prompts.length, 2, 'early block retried once with the credential lines withheld');
  assert.equal(tab.prompts[0].thread.mode, 'new', 'sent compacted as a new thread');
  assert.ok(tab.prompts[0].text.length <= 5000, `compacted prompt is ${tab.prompts[0].text.length} chars`);
  assert.ok(tab.prompts[0].text.includes('[gemini-bridge: '), 'first prompt carries the compaction note');
  assert.ok(tab.prompts[0].text.includes('clientSecret'), 'first prompt carries the credential-handling line');
  assert.ok(!tab.prompts[0].text.includes('assistant block 0'), 'compaction dropped the oldest middle messages');
  assert.equal(tab.prompts[1].thread.mode, 'new', 'withheld retry is a new thread');
  assert.ok(tab.prompts[1].text.length <= 5000, `withheld retry prompt is ${tab.prompts[1].text.length} chars, under the 5000-char limit`);
  assert.ok(!tab.prompts[1].text.includes('clientSecret'), 'retry has the credential line withheld');
  assert.ok(tab.prompts[1].text.includes(WITHHELD_MARKER), 'retry carries the withheld marker');
  assert.ok(tab.prompts[1].text.includes('[gemini-bridge: '), 'retry stays compacted instead of re-expanding the original messages');
  assert.ok(!tab.prompts[1].text.includes('assistant block 0'), 'retry does not re-add dropped messages');
  assert.ok(!tab.prompts[1].text.includes('tool output 0'), 'retry does not re-add dropped tool results');
});

/* ---------------- saved thread in an Enterprise app no tab can reach ---------------- */

test('a saved thread in another Enterprise app (no tab on it) starts a new thread instead of opening a 403 page', { timeout: 60000 }, async (t) => {
  const bridge = await startBridge({ BRIDGE_TAB_WAIT_MS: '300' });
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  const oldApp = 'https://vertexaisearch.cloud.google/us/home/cid/old-app-1/r/session/s20';
  const tab = await connectScriptedTab(port, oldApp, [{ text: 'first answer' }, { text: 'second answer' }]);
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'tab connected');
  const first = await postJson(base, '/v1/chat/completions', { model: 'gemini-enterprise', messages: [{ role: 'user', content: 'first question' }] });
  assert.equal(first.status, 200, first.text);

  // The user signs in to another account: the tab now shows a different app.
  tab.ws.send(
    JSON.stringify({
      type: 'HELLO',
      platform: 'Gemini Enterprise',
      model: 'Gemini Enterprise (Auto)',
      url: 'https://vertexaisearch.cloud.google/us/home/cid/new-app-2',
      ready: true,
      focused: true,
      capabilities: ['threads', 'prompt-ids'],
      version: 'test',
      signedIn: true
    })
  );
  await waitFor(base, async () => (await getStatus(base)).tabs.some((x) => x.url.includes('new-app-2')), 'tab moved to the new app');

  const r = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-enterprise',
    messages: [
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'first answer' },
      { role: 'user', content: 'second question' }
    ]
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(tab.prompts.length, 2);
  assert.equal(tab.prompts[1].thread.mode, 'new', 'does not continue the thread in the old app');
  assert.ok(tab.prompts[1].text.includes('first question'), 'new thread carries the full transcript');
  await waitFor(base, async () => bridge.output().includes('which no open tab can reach; starting a new thread'), 'log line');
});

/* ---------------- replies that carry masked values ---------------- */

const WRITE_TOOL = {
  type: 'function',
  function: {
    name: 'write_file',
    parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] }
  }
};
const CONTACT = 'test.user@example.com';
const contactTurn = () => [
  { role: 'user', content: 'Copy the contact into b.txt' },
  { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'write_file', arguments: '{"path":"a.txt","content":"x"}' } }] },
  { role: 'tool', tool_call_id: 'call_1', content: `contact: ${CONTACT}` }
];
const contactToken = () => maskPii(CONTACT, new Map()).text;
const writeCall = (content) => '```tool_call\n' + JSON.stringify({ name: 'write_file', arguments: { path: 'b.txt', content } }) + '\n```';

test('a masked value from before a restart still comes back as the real value', { timeout: 60000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-restart-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { BRIDGE_THREADS_FILE: path.join(dir, 'threads.json') };
  const url = 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s-restart';
  const messages = contactTurn();
  const ask = async (bridge, reply) => {
    const tab = await connectScriptedTab(bridge.port, url, [{ text: reply }]);
    t.after(() => tab.ws.close());
    await waitFor(bridge.base, async () => (await getStatus(bridge.base)).tabs.length === 1, 'enterprise tab connected');
    const r = await postJson(bridge.base, '/v1/chat/completions', { model: 'gemini-enterprise', messages, tools: [WRITE_TOOL] });
    assert.equal(r.status, 200, r.text);
    return { sent: tab.prompts[0], message: r.json.choices[0].message };
  };

  const first = await startBridge(env);
  t.after(() => stopBridge(first));
  const before = await ask(first, 'Got the contact.');
  assert.ok(before.sent.text.includes(contactToken()), 'the address was masked');
  assert.ok(!before.sent.text.includes(CONTACT));
  await stopBridge(first);

  messages.push({ role: 'assistant', content: before.message.content }, { role: 'user', content: 'Go on.' });
  const second = await startBridge(env);
  t.after(() => stopBridge(second));
  const after = await ask(second, writeCall(contactToken()));
  assert.equal(after.sent.thread.mode, 'continue', 'the new process never saw the address in a prompt');
  assert.deepEqual(JSON.parse(after.message.tool_calls[0].function.arguments), { path: 'b.txt', content: CONTACT });
});

// Made-up values. The two passwords are what the policy retry hides as whole
// lines; the token is hidden as a value.
const SETTINGS = [
  'contact: test.user@example.com',
  'name: shop',
  'port: 8080',
  'debug: false',
  "password: 'made-up-1'",
  "backup_password: 'made\"up\\2'",
  'region: a',
  'zone: b',
  'size: 3',
  "bot_token: 'made-up-token-3'",
  ''
].join('\n');
const SETTINGS_SECRETS = ['made-up-1', 'made"up', 'made-up-token-3', 'test.user@example.com'];
const settingsTurn = () => [
  { role: 'user', content: 'Copy settings.yml to b.txt and log in' },
  { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read', arguments: '{"path":"settings.yml"}' } }] },
  { role: 'tool', tool_call_id: 'call_1', content: SETTINGS }
];
/** What the prompt shows of settings.yml. */
const shownSettings = (prompt) => /\[Script output: read \(call_1\)\]:\n([\s\S]*?)\n\n---/.exec(prompt)[1];
/** A reply that writes the file as the prompt showed it and uses its token in a command. */
const copySettings = (prompt) => {
  const shown = shownSettings(prompt);
  const token = /bot_token: '(.*)'/.exec(shown)[1];
  return [
    `I copy it and log in with ${token}.`,
    `\`\`\`tool_call\n{"name":"write_file","arguments":{"path":"b.txt"}}\n<<<content\n${shown}\n>>>content\n\`\`\``,
    `\`\`\`tool_call\n{"name":"write_file","arguments":{"path":"login.sh","content":"./login '${token}'"}}\n\`\`\``
  ].join('\n\n');
};
const assertCopied = (message) => {
  const [copy, login] = message.tool_calls.map((c) => JSON.parse(c.function.arguments));
  assert.deepEqual(copy, { path: 'b.txt', content: SETTINGS });
  assert.deepEqual(login, { path: 'login.sh', content: "./login 'made-up-token-3'" });
};

test('hidden values reach the harness as the real ones, and are hidden again in the next prompts', { timeout: 60000 }, async (t) => {
  const bridge = await startBridge();
  t.after(() => stopBridge(bridge));
  const tab = await connectScriptedTab(bridge.port, 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s-hidden', [
    { text: copySettings },
    { text: 'Done.' },
    { text: 'Done again.' }
  ]);
  t.after(() => tab.ws.close());
  await waitFor(bridge.base, async () => (await getStatus(bridge.base)).tabs.length === 1, 'enterprise tab connected');
  const messages = settingsTurn();
  const ask = async (body = {}) => {
    const r = await postJson(bridge.base, '/v1/chat/completions', { model: 'gemini-enterprise', messages, tools: [WRITE_TOOL], ...body });
    assert.equal(r.status, 200, r.text);
    return r.json;
  };

  const first = (await ask()).choices[0].message;
  assertCopied(first);
  assert.equal(first.content, 'I copy it and log in with made-up-token-3.');

  // The harness sends the real values back in the history.
  messages.push(first, ...first.tool_calls.map((c) => ({ role: 'tool', tool_call_id: c.id, content: `ok ${c.function.arguments}` })));
  await ask();
  assert.equal(tab.prompts[1].thread.mode, 'continue', 'the reply is recognised with the real values in it');
  messages.push({ role: 'user', content: 'Start over, the token was made-up-token-3' });
  await ask({ messages: [{ role: 'system', content: 'Another session.' }, ...messages] });
  assert.equal(tab.prompts[2].thread.mode, 'new');
  for (const [i, p] of tab.prompts.entries()) {
    for (const secret of SETTINGS_SECRETS) assert.ok(!p.text.includes(secret), `prompt ${i + 1} shows ${secret}`);
  }
  assert.ok(shownSettings(tab.prompts[0].text).includes("password: '[REDACTED_"));
});

test('after a policy block and a restart, hidden lines and values still come back whole', { timeout: 60000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-hidden-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { BRIDGE_THREADS_FILE: path.join(dir, 'threads.json') };
  const url = 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s-lines';
  const messages = settingsTurn();
  const ask = async (bridge, script) => {
    const tab = await connectScriptedTab(bridge.port, url, script);
    t.after(() => tab.ws.close());
    await waitFor(bridge.base, async () => (await getStatus(bridge.base)).tabs.length === 1, 'enterprise tab connected');
    const r = await postJson(bridge.base, '/v1/chat/completions', { model: 'gemini-enterprise', messages, tools: [WRITE_TOOL] });
    assert.equal(r.status, 200, r.text);
    return { prompts: tab.prompts, message: r.json.choices[0].message };
  };

  const first = await startBridge(env);
  t.after(() => stopBridge(first));
  const before = await ask(first, [{ block: true, elapsedMs: 900 }, { text: 'I have read it.' }]);
  assert.equal(before.prompts.length, 2);
  const accepted = before.prompts[1].text;
  assert.match(shownSettings(accepted), /^\[HIDDEN_LINES_[0-9a-f]{8}: 2 lines\]$/m);
  for (const secret of SETTINGS_SECRETS) assert.ok(!accepted.includes(secret), `the retry shows ${secret}`);
  await stopBridge(first);
  assert.equal(fs.statSync(env.BRIDGE_THREADS_FILE).mode & 0o777, 0o600);

  messages.push({ role: 'assistant', content: before.message.content }, { role: 'user', content: 'Go on.' });
  const second = await startBridge(env);
  t.after(() => stopBridge(second));
  const after = await ask(second, [{ text: () => copySettings(accepted) }]);
  assert.equal(after.prompts[0].thread.mode, 'continue', 'the new process never saw the file in a prompt');
  assertCopied(after.message);
});

test('a reply whose tool call cannot be used is kept next to the blocked prompts, masked', { timeout: 60000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-broken-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bridge = await startBridge({ BRIDGE_BLOCKED_DIR: path.join(dir, 'blocked') });
  t.after(() => stopBridge(bridge));
  const broken = '```tool_call\n{"name":"write_file","arguments":{"path":"b.txt","content":"' + contactToken() + ' \\d"}}\n```';
  const tab = await connectScriptedTab(bridge.port, 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s-broken', [
    { text: broken },
    { text: writeCall('fixed') }
  ]);
  t.after(() => tab.ws.close());
  await waitFor(bridge.base, async () => (await getStatus(bridge.base)).tabs.length === 1, 'enterprise tab connected');
  const r = await postJson(bridge.base, '/v1/chat/completions', { model: 'gemini-enterprise', messages: contactTurn(), tools: [WRITE_TOOL] });
  assert.equal(r.status, 200, r.text);
  assert.equal(tab.prompts.length, 2, 'asked once to write the call again');

  const files = fs.readdirSync(path.join(dir, 'broken-calls'));
  assert.equal(files.length, 1);
  const saved = fs.readFileSync(path.join(dir, 'broken-calls', files[0]), 'utf8');
  assert.match(saved, /reasons: +.*not valid JSON/);
  assert.ok(saved.includes(broken), 'the reply is kept as Gemini wrote it');
  assert.ok(!saved.includes(CONTACT));
});
