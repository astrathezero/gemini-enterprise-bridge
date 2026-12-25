'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const anthropic = require('../lib/anthropic');
const { isQuotaMessage } = require('../lib/redact');

const ROOT = path.join(__dirname, '..');

/* ---------------- unit: isQuotaMessage ---------------- */

const THAI_TITLE = 'ถึงขีดจำกัดโควต้าของผู้ใช้แล้ว';
const THAI_BODY =
  'คุณใช้งานฟีเจอร์นี้ถึงขีดจำกัดการใช้งานต่อวันแล้ว ฟีเจอร์นี้จะพร้อมใช้งานเมื่อขีดจำกัดการใช้งานต่อวันรีเซ็ต หรือคุณสามารถขอให้ผู้ดูแลระบบเพิ่มขีดจำกัดโควต้าของผู้ใช้ได้';
const THAI_MESSAGE = `${THAI_TITLE}: ${THAI_BODY}`;

test('isQuotaMessage matches the Thai quota card and English variants', () => {
  assert.equal(isQuotaMessage(THAI_TITLE), true);
  assert.equal(isQuotaMessage(THAI_BODY), true);
  assert.equal(isQuotaMessage(THAI_MESSAGE), true);
  assert.equal(isQuotaMessage('User quota limit reached'), true);
  assert.equal(isQuotaMessage('You have reached your daily usage limit.'), true);
  assert.equal(isQuotaMessage('The daily limit resets at midnight.'), true);
  assert.equal(
    isQuotaMessage('User quota limit reached: this feature will be available when the daily usage limit resets.'),
    true
  );
});

test('isQuotaMessage does not match normal text or the policy refusal sentence', () => {
  assert.equal(isQuotaMessage('Hello! How can I help you today?'), false);
  assert.equal(isQuotaMessage('Here is a summary of the report you asked for.'), false);
  assert.equal(
    isQuotaMessage('Gemini Enterprise cannot reply as the input prompt is a security policy violation.'),
    false
  );
  assert.equal(
    isQuotaMessage('the input prompt is a security policy violation, likely because tool output contained credentials or personal data'),
    false
  );
  assert.equal(isQuotaMessage(''), false);
  assert.equal(isQuotaMessage(null), false);
  assert.equal(isQuotaMessage(undefined), false);
  assert.equal(isQuotaMessage(429), false);
  assert.equal(isQuotaMessage({ title: THAI_TITLE }), false);
  assert.equal(isQuotaMessage([THAI_MESSAGE]), false);
});

test('anthropic errorTypeForStatus maps 429 to rate_limit_error', () => {
  assert.equal(anthropic.errorTypeForStatus(429), 'rate_limit_error');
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
    BRIDGE_USAGE_LOG: 'off', BRIDGE_BLOCKED_DIR: 'off',
    BRIDGE_TAB_WAIT_MS: '800',
    ...extraEnv
  };
  delete env.BRIDGE_DEFAULT_PLATFORM;
  delete env.BRIDGE_REDACT_SECRETS;
  delete env.BRIDGE_POLICY_BLOCK;
  if (!('BRIDGE_QUOTA_COOLDOWN_MS' in extraEnv)) delete env.BRIDGE_QUOTA_COOLDOWN_MS;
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

const TAB = {
  platform: 'Gemini Enterprise',
  model: 'Gemini Enterprise (Auto)',
  url: 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s9'
};

function openAIBody() {
  return { model: 'gemini-enterprise', messages: [{ role: 'user', content: 'anything at all' }] };
}

test('tagged quota_exceeded ERROR becomes 429 on both APIs and blocks follow-ups without prompting', { timeout: 90000 }, async (t) => {
  const bridge = await startBridge({ BRIDGE_QUOTA_COOLDOWN_MS: '1800000' });
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  const tab = await connectTab(port, TAB);
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'enterprise tab connected');

  tab.setErrorReply({ message: THAI_MESSAGE, errorType: 'quota_exceeded', code: 'quota_exceeded' });

  // First request reaches the extension, then fails as 429 quota_exceeded.
  let r = await postJson(base, '/v1/chat/completions', openAIBody());
  assert.equal(r.status, 429, r.text);
  assert.equal(r.json.error.type, 'rate_limit_exceeded');
  assert.equal(r.json.error.code, 'quota_exceeded');
  assert.ok(r.json.error.message.includes(THAI_TITLE), r.json.error.message);
  assert.ok(r.headers.get('retry-after'), 'first 429 carries Retry-After');
  assert.equal(tab.prompts.length, 1);

  await waitFor(
    base,
    async () => /\[Bridge\] Gemini Enterprise quota reached for .+; not sending there until \d{2}:\d{2}/.test(bridge.output()),
    'quota cooldown log line'
  );

  // Anthropic follow-up during the cooldown: 429 rate_limit_error, and the
  // mock extension never receives a PROMPT for it.
  const promptsBefore = tab.prompts.length;
  r = await postJson(
    base,
    '/v1/messages',
    { model: 'gemini-enterprise', max_tokens: 512, messages: [{ role: 'user', content: 'anything at all' }] },
    ANTHROPIC_HEADERS
  );
  assert.equal(r.status, 429, r.text);
  assert.equal(r.json.type, 'error');
  assert.equal(r.json.error.type, 'rate_limit_error', r.text);
  const retryAfter = r.headers.get('retry-after');
  assert.ok(retryAfter, 'follow-up 429 carries Retry-After');
  assert.ok(Number(retryAfter) > 0, retryAfter);
  assert.equal(tab.prompts.length, promptsBefore, 'cooldown request must not reach the extension');

  // OpenAI follow-up during the cooldown: same, with the not-sending-until text.
  r = await postJson(base, '/v1/chat/completions', openAIBody());
  assert.equal(r.status, 429, r.text);
  assert.equal(r.json.error.type, 'rate_limit_exceeded');
  assert.equal(r.json.error.code, 'quota_exceeded');
  assert.match(r.json.error.message, /not sending until \d{2}:\d{2} \(local\)/);
  assert.match(r.json.error.message, /BRIDGE_QUOTA_COOLDOWN_MS=0/);
  assert.ok(r.headers.get('retry-after'), 'follow-up 429 carries Retry-After');
  assert.equal(tab.prompts.length, promptsBefore, 'cooldown request must not reach the extension');

  const status = await getStatus(base);
  assert.ok(status.quota && status.quota['Gemini Enterprise'], JSON.stringify(status.quota));
  const until = Date.parse(status.quota['Gemini Enterprise'].blockedUntil);
  assert.ok(Number.isFinite(until) && until > Date.now(), status.quota['Gemini Enterprise'].blockedUntil);
});

test('BRIDGE_QUOTA_COOLDOWN_MS=0 sends the second request to the extension again', { timeout: 90000 }, async (t) => {
  const bridge = await startBridge({ BRIDGE_QUOTA_COOLDOWN_MS: '0' });
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  const tab = await connectTab(port, TAB);
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'enterprise tab connected');

  tab.setErrorReply({ message: THAI_MESSAGE, errorType: 'quota_exceeded', code: 'quota_exceeded' });

  let r = await postJson(base, '/v1/chat/completions', openAIBody());
  assert.equal(r.status, 429, r.text);
  assert.equal(r.json.error.type, 'rate_limit_exceeded');
  assert.equal(r.json.error.code, 'quota_exceeded');
  assert.equal(tab.prompts.length, 1);

  const status = await getStatus(base);
  assert.deepEqual(status.quota || {}, {});

  r = await postJson(base, '/v1/chat/completions', openAIBody());
  assert.equal(r.status, 429, r.text);
  assert.equal(tab.prompts.length, 2, 'with the cooldown off the second request is typed again');
});

test('untagged ERROR with the Thai quota card text also becomes 429', { timeout: 90000 }, async (t) => {
  const bridge = await startBridge();
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  const tab = await connectTab(port, TAB);
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'enterprise tab connected');

  // No errorType/code: the Thai card text alone must classify it.
  tab.setErrorReply({ message: THAI_MESSAGE });

  let r = await postJson(base, '/v1/chat/completions', openAIBody());
  assert.equal(r.status, 429, r.text);
  assert.equal(r.json.error.type, 'rate_limit_exceeded');
  assert.equal(r.json.error.code, 'quota_exceeded');
  assert.ok(r.json.error.message.includes(THAI_TITLE), r.json.error.message);
  assert.equal(tab.prompts.length, 1);

  // And an untagged quota failure starts the cooldown like a tagged one.
  const promptsBefore = tab.prompts.length;
  r = await postJson(base, '/v1/chat/completions', openAIBody());
  assert.equal(r.status, 429, r.text);
  assert.equal(tab.prompts.length, promptsBefore, 'cooldown request must not reach the extension');
});

test('a successful request, then a quota failure, are logged with the closed quota window', { timeout: 90000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-usage-'));
  const logFile = path.join(dir, 'usage.jsonl');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bridge = await startBridge({ BRIDGE_QUOTA_COOLDOWN_MS: '1800000', BRIDGE_USAGE_LOG: logFile });
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  const tab = await connectTab(port, TAB);
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'enterprise tab connected');

  const readLog = () => {
    try {
      return fs
        .readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };

  // One successful request reaches the log as a normal success line.
  let r = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-enterprise',
    messages: [
      { role: 'system', content: 'You are a helpful agent.' },
      { role: 'user', content: 'anything at all' }
    ]
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(tab.prompts.length, 1);

  // The next request is typed, then fails with the daily-quota card.
  tab.setErrorReply({ message: THAI_MESSAGE, errorType: 'quota_exceeded', code: 'quota_exceeded' });
  r = await postJson(base, '/v1/chat/completions', openAIBody());
  assert.equal(r.status, 429, r.text);
  assert.equal(tab.prompts.length, 2);

  await waitFor(base, async () => readLog().length === 3, 'success + failed + quota lines in the usage log');
  const lines = readLog();
  const [success, failed, quotaEvent] = lines;
  assert.equal('ok' in success, false, 'successful lines keep having no ok field');
  assert.equal(success.platform, 'Gemini Enterprise');
  assert.ok(success.usage.sent_tokens > 0, JSON.stringify(success.usage));
  assert.ok(success.breakdown && success.breakdown.system_tokens > 0, JSON.stringify(success.breakdown));
  assert.ok(success.breakdown.conversation_tokens > 0, JSON.stringify(success.breakdown));
  assert.ok(bridge.output().includes('[OpenAI Proxy] breakdown:'), 'console breakdown line printed');

  assert.equal(failed.ok, false);
  assert.equal(failed.error, 'quota_exceeded');
  assert.equal(failed.platform, 'Gemini Enterprise');
  assert.ok(failed.usage.sent_tokens > 0, JSON.stringify(failed.usage));
  assert.ok(failed.breakdown && failed.breakdown.conversation_tokens > 0, JSON.stringify(failed.breakdown));
  assert.deepEqual(
    (({ input_tokens, cache_read_input_tokens, cache_creation_input_tokens, output_tokens, transcript_tokens, fix_tokens, estimated }) => ({
      input_tokens,
      cache_read_input_tokens,
      cache_creation_input_tokens,
      output_tokens,
      transcript_tokens,
      fix_tokens,
      estimated
    }))(failed.usage),
    { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, transcript_tokens: 0, fix_tokens: 0, estimated: true }
  );

  assert.equal(quotaEvent.type, 'quota_exceeded');
  assert.equal(quotaEvent.platform, 'Gemini Enterprise');
  assert.equal(quotaEvent.window.requests, 1);
  assert.equal(quotaEvent.window.failed, 1);
  assert.equal(quotaEvent.window.sent_tokens, success.usage.sent_tokens + failed.usage.sent_tokens);
  assert.equal(quotaEvent.window.output_tokens, success.usage.output_tokens);
  assert.equal(quotaEvent.window.since, success.at);
  assert.ok(Date.parse(quotaEvent.at) >= Date.parse(failed.at), 'quota event is written after the failed line');

  // The [Usage] console line reports the closed window.
  await waitFor(
    base,
    async () => bridge.output().includes('[Usage] Gemini Enterprise quota reached after 1 requests (1 failed)'),
    '[Usage] quota window log line'
  );

  // A further request during the cooldown is refused before typing and adds no line.
  const promptsBefore = tab.prompts.length;
  r = await postJson(base, '/v1/chat/completions', openAIBody());
  assert.equal(r.status, 429, r.text);
  assert.equal(tab.prompts.length, promptsBefore, 'cooldown request must not reach the extension');
  assert.equal(readLog().length, 3, 'cooldown refusal must not be logged as a send');
});
