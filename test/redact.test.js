'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const { redactSecrets: hideSecrets } = require('../lib/redact');
const { buildFullPrompt, buildDeltaPrompt } = require('../lib/prompt');
const anthropic = require('../lib/anthropic');

const ROOT = path.join(__dirname, '..');

/** Every hidden value has its own token. Most tests only look at where one is. */
const plain = (text) => String(text).replace(/\[REDACTED_[0-9a-f]{8}\]/g, '[REDACTED]');
const redactSecrets = (...args) => {
  const r = hideSecrets(...args);
  return { ...r, text: plain(r.text) };
};

/* ---------------- redactSecrets: key/value pairs ---------------- */

test('redacts JSON string values for sensitive keys, keeping key and structure', () => {
  const input = '{"username":"bob","password":"hunter2-secret"}';
  const { text, count } = redactSecrets(input);
  assert.equal(count, 1);
  assert.equal(text, '{"username":"bob","password":"[REDACTED]"}');
});

test('redacts every sensitive key name, case-insensitively', () => {
  const keys = [
    'password',
    'passwd',
    'pwd',
    'secret',
    'token',
    'api_key',
    'apikey',
    'access_key',
    'client_secret',
    'private_key',
    'authorization',
    'cookie'
  ];
  for (const key of keys) {
    const secret = `value-for-${key}`;
    const { text, count } = redactSecrets(`{"${key}":"${secret}"}`);
    assert.equal(count, 1, key);
    assert.ok(!text.includes(secret), key);
    assert.ok(text.includes(`"${key}":"[REDACTED]"`), `${key}: ${text}`);
  }
  const mixed = redactSecrets('PaSsWoRd: hunter2-secret');
  assert.equal(mixed.count, 1);
  assert.ok(!mixed.text.includes('hunter2-secret'));
  assert.match(mixed.text, /^PaSsWoRd: \[REDACTED\]$/);
});

test('redacts env lines (KEY=value, export, quoted)', () => {
  assert.deepEqual(redactSecrets('API_KEY=envsecret123'), { text: 'API_KEY=[REDACTED]', count: 1 });
  assert.deepEqual(redactSecrets('export CLIENT_SECRET=shh-secret-value'), {
    text: 'export CLIENT_SECRET=[REDACTED]',
    count: 1
  });
  assert.deepEqual(redactSecrets('PASSWORD="quoted-secret-1"'), { text: 'PASSWORD="[REDACTED]"', count: 1 });
});

test('redacts YAML key: value pairs, quoted and unquoted (multi-word values go whole)', () => {
  assert.deepEqual(redactSecrets('password: yaml-secret-1'), { text: 'password: [REDACTED]', count: 1 });
  assert.deepEqual(redactSecrets('  token: "yaml-secret-2"'), { text: '  token: "[REDACTED]"', count: 1 });
  assert.deepEqual(redactSecrets('secret: my secret phrase'), { text: 'secret: [REDACTED]', count: 1 });
  assert.deepEqual(redactSecrets('- password: dash-secret-1'), { text: '- password: [REDACTED]', count: 1 });
});

/* ---------------- redactSecrets: standalone token shapes ---------------- */

test('redacts Bearer tokens with a real-looking token', () => {
  assert.deepEqual(redactSecrets('Authorization: Bearer abcdef1234567890token'), {
    text: 'Authorization: Bearer [REDACTED]',
    count: 1
  });
  assert.deepEqual(redactSecrets('seen Bearer abcdef1234567890token here'), {
    text: 'seen Bearer [REDACTED] here',
    count: 1
  });
});

test('redacts JWTs', () => {
  const jwt =
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  const { text, count } = redactSecrets(`auth ${jwt} end`);
  assert.equal(count, 1);
  assert.ok(!text.includes(jwt));
  assert.equal(text, 'auth [REDACTED] end');
});

test('redacts PEM private key blocks as one replacement', () => {
  const pem =
    'before\n-----BEGIN RSA PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END RSA PRIVATE KEY-----\nafter';
  const { text, count } = redactSecrets(pem);
  assert.equal(count, 1);
  assert.equal(text, 'before\n[REDACTED]\nafter');
});

test('redacts cloud and provider API keys wherever they appear', () => {
  const tokens = [
    'AKIAIOSFODNN7EXAMPLE', // AWS access key
    'AIzaSyD1234567890abcdefghijklmnopqrstu', // Google API key
    'ghp_1234567890abcdefghij1234567890abcd', // GitHub classic PAT
    'gho_1234567890abcdefghij1234567890abcd', // GitHub OAuth token
    'github_pat_11ABCDEFG0aBcDeFgHiJkL_mNoPqRsTuVwXyZ0123456789', // GitHub fine-grained PAT
    'sk-1234567890abcdefghijklmnopqr', // OpenAI-style
    'sk-ant-api03-1234567890abcdefghijklmnop', // Anthropic-style
    'xoxb-1234567890abcdefghij', // Slack bot token
    'xoxp-123-456-789-abcdef0123456789abcdef', // Slack user token
    `123456789:${'A'.repeat(35)}` // Telegram bot token
  ];
  for (const token of tokens) {
    const { text, count } = redactSecrets(`leaked ${token} end`);
    assert.equal(count, 1, token);
    assert.ok(!text.includes(token), token);
    assert.equal(text, 'leaked [REDACTED] end', token);
  }
});

test('redacts a Telegram bot token glued to `bot` in an API URL', () => {
  const token = `123456789:${'A'.repeat(35)}`;
  const { text, count } = redactSecrets(`https://api.telegram.org/bot${token}/sendMessage`);
  assert.equal(count, 1);
  assert.ok(!text.includes(token));
  assert.equal(text, 'https://api.telegram.org/bot[REDACTED]/sendMessage');
});

test('redacts password in scheme://user:pass@host URLs, keeping scheme and user', () => {
  const { text, count } = redactSecrets('see https://alice:s3cret-pass@example.com/path end');
  assert.equal(count, 1);
  assert.equal(text, 'see https://alice:[REDACTED]@example.com/path end');
});

test('counts each replacement in combined text', () => {
  const input = '{"password":"hunter2-secret"} Bearer abcdef1234567890token AKIAIOSFODNN7EXAMPLE';
  const { text, count } = redactSecrets(input);
  assert.equal(count, 3);
  assert.ok(!/hunter2-secret|abcdef1234567890token|AKIAIOSFODNN7EXAMPLE/.test(text));
});

/* ---------------- redactSecrets: placeholders stay untouched ---------------- */

test('placeholders and empty values are left untouched', () => {
  const cases = [
    'password: <password>',
    '"token": "<bot_token>"',
    'API_KEY=${API_KEY}',
    'token: ${TOKEN}',
    'secret: ...',
    'password:',
    'Bearer <token>',
    'Authorization: Bearer <token>',
    '"api_key": ""',
    'password: ${PASSWORD:-changeme}',
    'value is ${API_KEY:-fallback} and token=${TOKEN}'
  ];
  for (const input of cases) {
    assert.deepEqual(redactSecrets(input), { text: input, count: 0 }, input);
  }
});

test('non-sensitive keys and ordinary text are left alone', () => {
  const input = '{"username":"bob","path":"notes.txt","note":"hello world"}';
  assert.deepEqual(redactSecrets(input), { text: input, count: 0 });
});

/* ---------------- redactSecrets: nested pairs and code false positives ---------------- */

test('redacts sensitive pairs inside other string literals (JSON in a JS string, key: value in quotes)', () => {
  assert.deepEqual(redactSecrets(`'{"username":"bob","password":"hunter2-secret"}'`), {
    text: `'{"username":"bob","password":"[REDACTED]"}'`,
    count: 1
  });
  assert.deepEqual(redactSecrets(`const input = '{"username":"bob","password":"hunter2-secret"}';`), {
    text: `const input = '{"username":"bob","password":"[REDACTED]"}';`,
    count: 1
  });
  assert.deepEqual(redactSecrets(`'PaSsWoRd: hunter2-secret'`), {
    text: `'PaSsWoRd: [REDACTED]'`,
    count: 1
  });
  assert.deepEqual(redactSecrets(`const mixed = redactSecrets('PaSsWoRd: hunter2-secret');`), {
    text: `const mixed = redactSecrets('PaSsWoRd: [REDACTED]');`,
    count: 1
  });
});

test('whole-key rule: only keys whose normalized form IS or ENDS WITH a sensitive part count', () => {
  const { isSensitiveKey } = require('../lib/redact');
  for (const key of ['APP_PASSWORD', 'api_key', 'TELEGRAM_TOKEN', 'password', 'passwd', 'pwd', 'client_secret', 'myToken', 'cookie']) {
    assert.equal(isSensitiveKey(key), true, key);
  }
  for (const key of ['redactSecrets', 'BRIDGE_REDACT_SECRETS', 'redactedSecrets', 'signedIn', 'session', 'tokens_input', 'bearer']) {
    assert.equal(isSensitiveKey(key), false, key);
  }
  // The "yes" example keys redact their values wherever they appear.
  assert.deepEqual(redactSecrets('APP_PASSWORD=app-secret-123'), {
    text: 'APP_PASSWORD=[REDACTED]',
    count: 1
  });
  assert.deepEqual(redactSecrets('api_key: api-key-secret-123'), { text: 'api_key: [REDACTED]', count: 1 });
  assert.deepEqual(redactSecrets('TELEGRAM_TOKEN=telegram-secret-123'), {
    text: 'TELEGRAM_TOKEN=[REDACTED]',
    count: 1
  });
});

test('does not mangle source code (listed false positives stay byte-identical)', () => {
  const cases = [
    'const redactSecrets = redactModule.redactSecrets;',
    "const redactSecrets = require('./lib/redact').redactSecrets;",
    'const redactSecrets = [REDACTED];',
    'BRIDGE_REDACT_SECRETS=0 to turn redaction off',
    'BRIDGE_REDACT_SECRETS=[REDACTED] to turn redaction off',
    "if (typeof arg.redactSecrets === 'boolean') return arg.redactSecrets;",
    "process.env.BRIDGE_REDACT_SECRETS = '0';",
    'process.env.BRIDGE_REDACT_SECRETS = [REDACTED];',
    'session.signedIn: true,',
    'session.signedIn: data.signedIn,',
    'session.signedIn: [REDACTED],',
    'redactedSecrets: 0,',
    'redactedSecrets: redactedSecretsCount,',
    'redactedSecrets: [REDACTED],',
    '/* redactSecrets: sensitive pairs */',
    '/* redactSecrets: [REDACTED] pairs */',
    'tokens_input: something-long-value',
    '{"session":"value-for-session"}',
    '{"bearer":"value-for-bearer"}'
  ];
  for (const input of cases) {
    assert.deepEqual(redactSecrets(input), { text: input, count: 0 }, input);
  }
});

test('never redacts code values, operators, booleans or short values for sensitive keys', () => {
  const cases = [
    'password: foo.bar',
    'token: getAccessToken()',
    'api_key: process.env.API_KEY',
    "secret: require('./hidden-secret-file')",
    'password: ${PASSWORD}',
    'token: accessToken',
    'token: true',
    'token: false',
    'password: null',
    'secret: undefined',
    'token: 12345',
    'api_key: 42',
    'password: abc',
    'if (password === "hunter2-secret") {}',
    "password == 'hunter2-secret'"
  ];
  for (const input of cases) {
    assert.deepEqual(redactSecrets(input), { text: input, count: 0 }, input);
  }
  // Six characters is not "shorter than 6": a 6-digit value still redacts.
  assert.deepEqual(redactSecrets('token: 123456'), { text: 'token: [REDACTED]', count: 1 });
});

/* ---------------- prompt builder integration ---------------- */

const TOOLS = [
  {
    type: 'function',
    function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }
  }
];
const sys = { role: 'system', content: 'You are an agent.' };
const user = { role: 'user', content: 'What is in notes.txt?' };
const call = { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"notes.txt"}' } };
const assistant = { role: 'assistant', content: null, tool_calls: [call] };
const secretToolResult = {
  role: 'tool',
  tool_call_id: 'call_1',
  content: '{"username":"bob","password":"hunter2-secret"}\nhello from notes'
};

test('full prompt redacts OpenAI tool results but not the user turn', () => {
  const text = buildFullPrompt([sys, user, assistant, secretToolResult], { tools: TOOLS });
  assert.ok(!text.includes('hunter2-secret'));
  assert.match(plain(text), /"password":"\[REDACTED\]"/);
  assert.ok(text.includes('hello from notes'));
  assert.match(text, /\[User\]:\nWhat is in notes\.txt\?/);
});

test('delta prompt redacts the new OpenAI tool result', () => {
  const text = buildDeltaPrompt([secretToolResult], {
    tools: TOOLS,
    allMessages: [sys, user, assistant, secretToolResult]
  });
  assert.ok(!text.includes('hunter2-secret'));
  assert.match(plain(text), /\[Tool Result: read_file \(call_1\)\]:\n\{"username":"bob","password":"\[REDACTED\]"\}/);
});

test('anthropic tool_result blocks are redacted in full and delta prompts', () => {
  const { payload } = anthropic.translateRequest({
    model: 'gemini-enterprise',
    system: 'You are an agent.',
    messages: [
      { role: 'user', content: 'read it' },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'notes.txt' } }]
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            content: 'password: anthropic-secret-value\nhello from notes'
          }
        ]
      }
    ],
    tools: [
      {
        name: 'read_file',
        description: 'Read a file.',
        input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
      }
    ]
  });

  const full = buildFullPrompt(payload.messages, { tools: payload.tools, platform: 'Gemini Enterprise' });
  assert.ok(!full.includes('anthropic-secret-value'));
  assert.match(plain(full), /\[Script output: read_file \(toolu_1\)\]:\npassword: \[REDACTED\]/);

  const toolMsg = payload.messages.find((m) => m.role === 'tool');
  const delta = buildDeltaPrompt([toolMsg], {
    tools: payload.tools,
    allMessages: payload.messages,
    platform: 'Gemini Enterprise'
  });
  assert.ok(!delta.includes('anthropic-secret-value'));
  assert.match(plain(delta), /password: \[REDACTED\]/);
});

test('attached file content handed to collectFile is redacted (plaintext and base64)', () => {
  const captured = [];
  const filePart = {
    type: 'file',
    file: { name: 'notes.txt', type: 'text/plain', data: 'password: file-secret-value\nhello file' }
  };
  buildFullPrompt([{ role: 'user', content: [{ type: 'text', text: 'look at this' }, filePart] }], {
    tools: TOOLS,
    collectFile: (f) => captured.push(f)
  });
  assert.equal(captured.length, 1);
  assert.ok(!String(captured[0].data).includes('file-secret-value'));
  assert.ok(plain(captured[0].data).includes('[REDACTED]'));
  // The caller's object is not mutated.
  assert.ok(filePart.file.data.includes('file-secret-value'));

  const b64Captured = [];
  const b64Part = {
    type: 'file',
    file: {
      name: 'notes.txt',
      type: 'text/plain',
      data: Buffer.from('API_KEY=b64-secret-value\nhello', 'utf8').toString('base64')
    }
  };
  buildFullPrompt([{ role: 'user', content: [b64Part] }], {
    tools: TOOLS,
    collectFile: (f) => b64Captured.push(f)
  });
  assert.equal(b64Captured.length, 1);
  const decoded = Buffer.from(b64Captured[0].data, 'base64').toString('utf8');
  assert.ok(!decoded.includes('b64-secret-value'));
  assert.ok(plain(decoded).includes('API_KEY=[REDACTED]'));
});

test('BRIDGE_REDACT_SECRETS=0 disables redaction in the prompt builder', () => {
  const prev = process.env.BRIDGE_REDACT_SECRETS;
  process.env.BRIDGE_REDACT_SECRETS = '0';
  try {
    const text = buildFullPrompt([sys, user, assistant, secretToolResult], { tools: TOOLS });
    assert.ok(text.includes('"password":"hunter2-secret"'));
  } finally {
    if (prev === undefined) delete process.env.BRIDGE_REDACT_SECRETS;
    else process.env.BRIDGE_REDACT_SECRETS = prev;
  }
});

/* ---------------- bridge subprocess integration (both API paths) ---------------- */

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
  if (extraEnv.BRIDGE_REDACT_SECRETS) env.BRIDGE_REDACT_SECRETS = extraEnv.BRIDGE_REDACT_SECRETS;
  delete env.BRIDGE_POLICY_BLOCK;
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
  return { status: res.status, json, text };
}

const POLICY_REFUSAL_REPLY = 'Gemini Enterprise cannot reply as the input prompt is a security policy violation.';

test('both API paths redact tool results, and a policy refusal becomes a content_policy error', { timeout: 90000 }, async (t) => {
  const bridge = await startBridge({ BRIDGE_POLICY_BLOCK: 'error' });
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  const tab = await connectTab(port, {
    platform: 'Gemini Enterprise',
    model: 'Gemini Enterprise (Auto)',
    url: 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s9'
  });
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'enterprise tab connected');

  // OpenAI path: secret in a tool result never reaches the webchat prompt.
  tab.setReply('done');
  let r = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-enterprise',
    messages: [
      { role: 'user', content: 'read notes.txt' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"notes.txt"}' } }]
      },
      { role: 'tool', tool_call_id: 'call_1', content: '{"password":"hunter2-secret"}\nhello from notes' }
    ],
    tools: TOOLS
  });
  assert.equal(r.status, 200, r.text);
  let prompt = tab.prompts[tab.prompts.length - 1];
  assert.ok(!prompt.text.includes('hunter2-secret'), prompt.text);
  assert.match(plain(prompt.text), /"password":"\[REDACTED\]"/);
  assert.ok(prompt.text.includes('hello from notes'));
  await waitFor(base, async () => bridge.output().includes('[Bridge] redacted 1 secret(s)'), 'redaction logged');

  // Anthropic path: secret inside a tool_result block is redacted too.
  tab.setReply('anthropic done');
  r = await postJson(
    base,
    '/v1/messages',
    {
      model: 'gemini-enterprise',
      max_tokens: 512,
      messages: [
        { role: 'user', content: 'read notes.txt please' },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_9', name: 'read_file', input: { path: 'notes.txt' } }]
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_9', content: 'password: anthropic-secret-value\nhello' }]
        }
      ],
      tools: [
        {
          name: 'read_file',
          description: 'Read a file.',
          input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
        }
      ]
    },
    { 'x-api-key': 'anything', 'anthropic-version': '2023-06-01' }
  );
  assert.equal(r.status, 200, r.text);
  prompt = tab.prompts[tab.prompts.length - 1];
  assert.ok(!prompt.text.includes('anthropic-secret-value'), prompt.text);
  assert.match(plain(prompt.text), /password: \[REDACTED\]/);

  // Attached text file: content sent with the prompt is redacted as well.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-redact-'));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  });
  const filePath = path.join(dir, 'notes.txt');
  fs.writeFileSync(filePath, 'API_KEY=file-secret-value-12345\nhello file');
  tab.setReply('file done');
  r = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-enterprise',
    messages: [{ role: 'user', content: 'summarize the attachment' }],
    files: [filePath]
  });
  assert.equal(r.status, 200, r.text);
  prompt = tab.prompts[tab.prompts.length - 1];
  assert.ok(Array.isArray(prompt.files) && prompt.files.length >= 1, JSON.stringify(prompt.files));
  const sentText = Buffer.from(prompt.files[0].data, 'base64').toString('utf8');
  assert.ok(!sentText.includes('file-secret-value-12345'), sentText);
  assert.ok(plain(sentText).includes('API_KEY=[REDACTED]'), sentText);
  assert.ok(sentText.includes('hello file'), sentText);

  // Policy refusal, OpenAI non-streaming: HTTP error, type content_policy.
  tab.setReply(POLICY_REFUSAL_REPLY);
  r = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-enterprise',
    messages: [{ role: 'user', content: 'anything at all' }]
  });
  assert.equal(r.status, 400, r.text);
  assert.ok(r.json && r.json.error, r.text);
  assert.equal(r.json.error.type, 'content_policy');
  assert.match(r.json.error.message, /blocked by the Gemini Enterprise security policy/);
  assert.match(r.json.error.message, /credentials or personal data/);
  assert.ok(!r.json.choices, 'refusal must not come back as an assistant message');

  // Policy refusal, Anthropic non-streaming: Anthropic error shape.
  r = await postJson(
    base,
    '/v1/messages',
    {
      model: 'gemini-enterprise',
      max_tokens: 512,
      messages: [{ role: 'user', content: 'anything at all' }]
    },
    { 'x-api-key': 'anything', 'anthropic-version': '2023-06-01' }
  );
  assert.equal(r.status, 400, r.text);
  assert.equal(r.json.type, 'error');
  assert.equal(r.json.error.type, 'content_policy');
  assert.match(r.json.error.message, /blocked by the Gemini Enterprise security policy/);
  assert.match(r.json.error.message, /credentials or personal data/);

  // Policy refusal, OpenAI streaming: SSE error entry carries the type.
  const streamRes = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-enterprise', stream: true, messages: [{ role: 'user', content: 'anything' }] })
  });
  const streamBody = await streamRes.text();
  assert.match(streamBody, /"type":"content_policy"/);
  assert.match(streamBody, /blocked by the Gemini Enterprise security policy/);

  // Policy refusal, Anthropic streaming: SSE error event carries the type.
  const aStreamRes = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': 'anything', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: 'gemini-enterprise',
      max_tokens: 512,
      stream: true,
      messages: [{ role: 'user', content: 'anything' }]
    })
  });
  const aStreamBody = await aStreamRes.text();
  assert.match(aStreamBody, /event: error/);
  assert.match(aStreamBody, /"type":"content_policy"/);
  assert.match(aStreamBody, /credentials or personal data/);
});

test('extension content_policy ERROR and Thai policy refusal become fast 400 content_policy on both APIs', { timeout: 90000 }, async (t) => {
  const bridge = await startBridge({ BRIDGE_POLICY_BLOCK: 'error' });
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  const tab = await connectTab(port, {
    platform: 'Gemini Enterprise',
    model: 'Gemini Enterprise (Auto)',
    url: 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s9'
  });
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'enterprise tab connected');

  // What content.js sends when the mock summary carries a banned answer
  // (ucs-banned-answer + CUSTOMER_POLICY_VIOLATION): it must surface as a
  // fast content_policy 400, not a 502 and not a hang, on both APIs.
  tab.setErrorReply({
    message:
      'Gemini Enterprise blocked the prompt (CUSTOMER_POLICY_VIOLATION): the organization\'s security policy rejected it, likely because tool output contained credentials or personal data.',
    errorType: 'content_policy',
    code: 'content_policy',
    answerSkippedReasons: ['CUSTOMER_POLICY_VIOLATION'],
    reasons: ['CUSTOMER_POLICY_VIOLATION']
  });

  let started = Date.now();
  let r = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-enterprise',
    messages: [{ role: 'user', content: 'anything at all' }]
  });
  assert.ok(Date.now() - started < 5000, 'blocked prompt must fail fast, not hang');
  assert.equal(r.status, 400, r.text);
  assert.equal(r.json.error.type, 'content_policy');
  assert.equal(r.json.error.code, 'content_policy');
  assert.match(r.json.error.message, /CUSTOMER_POLICY_VIOLATION/);
  assert.match(r.json.error.message, /credentials or personal data/);
  assert.ok(!r.json.choices, 'refusal must not come back as an assistant message');

  r = await postJson(
    base,
    '/v1/messages',
    { model: 'gemini-enterprise', max_tokens: 512, messages: [{ role: 'user', content: 'anything at all' }] },
    { 'x-api-key': 'anything', 'anthropic-version': '2023-06-01' }
  );
  assert.equal(r.status, 400, r.text);
  assert.equal(r.json.type, 'error');
  assert.equal(r.json.error.type, 'content_policy');
  assert.match(r.json.error.message, /CUSTOMER_POLICY_VIOLATION/);

  const streamRes = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-enterprise', stream: true, messages: [{ role: 'user', content: 'anything' }] })
  });
  const streamBody = await streamRes.text();
  assert.match(streamBody, /"type":"content_policy"/);
  assert.match(streamBody, /CUSTOMER_POLICY_VIOLATION/);

  const aStreamRes = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': 'anything', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: 'gemini-enterprise',
      max_tokens: 512,
      stream: true,
      messages: [{ role: 'user', content: 'anything' }]
    })
  });
  const aStreamBody = await aStreamRes.text();
  assert.match(aStreamBody, /event: error/);
  assert.match(aStreamBody, /"type":"content_policy"/);

  // Thai refusal text arriving as a normal reply takes the text path.
  tab.setErrorReply(null);
  tab.setReply('warning Violation การละเมิด ละเมิดนโยบายความปลอดภัย');
  started = Date.now();
  r = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-enterprise',
    messages: [{ role: 'user', content: 'anything at all' }]
  });
  assert.ok(Date.now() - started < 5000, 'Thai refusal must fail fast');
  assert.equal(r.status, 400, r.text);
  assert.equal(r.json.error.type, 'content_policy');
  assert.match(r.json.error.message, /blocked by the Gemini Enterprise security policy/);

  r = await postJson(
    base,
    '/v1/messages',
    { model: 'gemini-enterprise', max_tokens: 512, messages: [{ role: 'user', content: 'anything at all' }] },
    { 'x-api-key': 'anything', 'anthropic-version': '2023-06-01' }
  );
  assert.equal(r.status, 400, r.text);
  assert.equal(r.json.error.type, 'content_policy');
});

test('BRIDGE_REDACT_SECRETS=0 leaves tool results untouched end to end', { timeout: 60000 }, async (t) => {
  const bridge = await startBridge({ BRIDGE_REDACT_SECRETS: '0' });
  t.after(() => stopBridge(bridge));
  const { base, port } = bridge;
  const tab = await connectTab(port, {
    platform: 'Gemini Enterprise',
    model: 'Gemini Enterprise (Auto)',
    url: 'https://vertexaisearch.cloud.google/us/home/cid/abc-123/r/session/s9'
  });
  t.after(() => tab.ws.close());
  await waitFor(base, async () => (await getStatus(base)).tabs.length === 1, 'enterprise tab connected');

  tab.setReply('done');
  const r = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-enterprise',
    messages: [
      { role: 'user', content: 'read notes.txt' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"notes.txt"}' } }]
      },
      { role: 'tool', tool_call_id: 'call_1', content: '{"password":"hunter2-secret"}' }
    ],
    tools: TOOLS
  });
  assert.equal(r.status, 200, r.text);
  const prompt = tab.prompts[tab.prompts.length - 1];
  assert.ok(prompt.text.includes('hunter2-secret'));
});

test('ternary branches and type annotations are code, not secrets', () => {
  const keep = [
    'return original === undefined ? token : original;',
    'function auth(token: string) {}',
    '  password: number;',
    '  password: string | undefined;',
    'def f(token: str, secret: bytes): pass',
  ];
  for (const s of keep) assert.equal(redactSecrets(s).text, s);
  assert.equal(redactSecrets('api_token: abcdef123456').text, 'api_token: [REDACTED]');
});

test('compared literals are redacted for Gemini Enterprise tool results only', () => {
  const src = 'if (password === "hunter2-secret") {}';
  assert.equal(redactSecrets(src).text, src);
  assert.equal(redactSecrets(src, { comparisons: true }).text, 'if (password === "[REDACTED]") {}');
  assert.equal(redactSecrets("'s3cret-value' != user.apiKey", { comparisons: true }).text, "'[REDACTED]' != user.apiKey");
  assert.equal(redactSecrets('if (name === "longusername") {}', { comparisons: true }).count, 0);
  const msgs = [
    { role: 'user', content: 'read it' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: src }
  ];
  assert.ok(plain(buildFullPrompt(msgs, { platform: 'Gemini Enterprise' })).includes('password === "[REDACTED]"'));
  msgs[2].content = src.replace('hunter2', 'hunter5'); // a value that was not hidden before
  assert.ok(buildFullPrompt(msgs, { platform: 'Gemini' }).includes('hunter5-secret'));
});

test('passwords in commands, SQL and connect calls are redacted without a key that names them', () => {
  const basic = Buffer.from('deploy:made-up-1').toString('base64');
  const hidden = [
    ['mysql -u root -pmade-up-1 shop', 'mysql -u root -p[REDACTED] shop'],
    ["mysqldump --single-transaction -u root -p'made-up-1' shop > x.sql", "mysqldump --single-transaction -u root -p'[REDACTED]' shop > x.sql"],
    ['sshpass -p made-up-1 ssh deploy@example.com', 'sshpass -p [REDACTED] ssh deploy@example.com'],
    ['curl -s -u deploy:made-up-1 https://example.com', 'curl -s -u deploy:[REDACTED] https://example.com'],
    ['lftp -u deploy,made-up-1 ftp.example.com', 'lftp -u deploy,[REDACTED] ftp.example.com'],
    ['tool --password=made-up-1 --verbose', 'tool --password=[REDACTED] --verbose'],
    ['tool --token made-up-1', 'tool --token [REDACTED]'],
    ["CREATE USER 'app'@'%' IDENTIFIED BY 'made-up-1';", "CREATE USER 'app'@'%' IDENTIFIED BY '[REDACTED]';"],
    ["define('DB_PASSWORD', 'made-up-1');", "define('DB_PASSWORD', '[REDACTED]');"],
    ["define( 'AUTH_KEY', 'made up 1' );", "define( 'AUTH_KEY', '[REDACTED]' );"],
    ["ftp_login($conn, 'deploy', 'made-up-1');", "ftp_login($conn, 'deploy', '[REDACTED]');"],
    ["new PDO(\n  $dsn,\n  'app',\n  'made-up-1'\n)", "new PDO(\n  $dsn,\n  'app',\n  '[REDACTED]'\n)"],
    ["smtp.login('deploy', 'made-up-1')", "smtp.login('deploy', '[REDACTED]')"],
    ["'client_secret' => 'made-up-1',", "'client_secret' => '[REDACTED]',"],
    [`curl -H 'Authorization: Basic ${basic}'`, "curl -H 'Authorization: Basic [REDACTED]'"]
  ];
  for (const [input, expected] of hidden) assert.equal(redactSecrets(input).text, expected);
  for (const input of [
    'mysql -u root -p shop',
    'mysql -u root -p"$DB_PASS" shop',
    'mysqldump -p${DB_PASS} shop',
    'mysql -u root --protocol=tcp -P 3306',
    'curl -u "$FTP_USER:$FTP_PASS" https://example.com',
    'apt-get install mysql-client php-pear',
    '--password is read from the file, --token TOKEN is not',
    "'password' => 'required|min:8|confirmed',",
    "'password' => $request->password,",
    "$rows['token'] => $row",
    "define('DB_PASSWORD', getenv('DB_PASSWORD'));",
    'new PDO($dsn, $user, $pass)',
    "IDENTIFIED BY '<password>'",
    'Basic authentication and Basic usage'
  ]) {
    assert.equal(redactSecrets(input).text, input);
  }
});

test('a password is redacted however the file or command writes it, and comes back', () => {
  const V = 'made-up-1x';
  const hash = `$2y$10$${'0'.repeat(53)}`;
  const { restoreAll } = require('../lib/pii');
  for (const input of [
    `DEPLOY_PASS=${V}`,
    `SECRET_KEY=${V}`,
    `APP_KEY=base64:${V}`,
    `export SSHPASS='${V}'`,
    `ftp_pass: ${V}`,
    `{"user":"deploy","pass":"${V}"}`,
    `define('DB_PASS', '${V}');`,
    `$db['default']['password'] = '${V}';`,
    `os.environ["DB_PASSWORD"] = "${V}"`,
    `$dbPass = '${V}';`,
    `if ($_POST['password'] === '${V}') {`,
    `password := "${V}"`,
    `const dbPass = "${V}"`,
    `<password>${V}</password>`,
    `<Pass encoding="base64">${V}</Pass>`,
    `machine ftp.example.com login deploy password ${V}`,
    `ENV DB_PASSWORD ${V}`,
    `ssh2_auth_password($c, 'deploy', '${V}');`,
    `mysql_connect('localhost', 'app', '${V}')`,
    `DriverManager.getConnection(url, "app", "${V}")`,
    `ftp.login(user, "${V}")`,
    `requests.get(url, auth=('deploy', '${V}'))`,
    `'auth' => ['deploy', '${V}'],`,
    `curl_setopt($ch, CURLOPT_USERPWD, 'deploy:${V}');`,
    `redis-cli -h cache.example.com -a ${V} ping`,
    `openssl rsa -in k.pem -passin pass:${V}`,
    `docker login -u deploy -p ${V}`,
    `unzip -P ${V} backup.zip`,
    `7z x -p${V} backup.7z`,
    `gpg --batch --passphrase ${V} -d x.gpg`,
    `htpasswd -b .htpasswd deploy ${V}`,
    `htpasswd -nb deploy ${V}`,
    `echo '${V}' | sudo -S systemctl restart nginx`,
    `echo 'deploy:${V}' | sudo chpasswd`,
    `SET PASSWORD FOR 'app'@'%' = PASSWORD('${V}');`,
    `ALTER USER 'app' WITH PASSWORD '${V}';`,
    `INSERT INTO users (username, password) VALUES ('owner', '${V}');`,
    `| 1 | owner | ${hash} |`
  ]) {
    const { text } = hideSecrets(input, { comparisons: true, logins: true });
    assert.ok(!text.includes(V) && !text.includes(hash), text);
    assert.equal(restoreAll(text), input);
  }
  // Every row, only the named column, whatever else the row holds.
  assert.equal(
    redactSecrets(`INSERT INTO \`users\` (\`id\`, \`note\`, \`pass\`, \`at\`) VALUES (1, 'it''s (a), b', '${V}', NOW()), (2, 'x', '${V}2', NULL) ON DUPLICATE KEY UPDATE note = 'keep-1x';`).text,
    "INSERT INTO `users` (`id`, `note`, `pass`, `at`) VALUES (1, 'it''s (a), b', '[REDACTED]', NOW()), (2, 'x', '[REDACTED]', NULL) ON DUPLICATE KEY UPDATE note = 'keep-1x';"
  );
  // The whole value of an env line, also behind a file reader's line number.
  assert.equal(redactSecrets('12: SMTP_PASSWORD=made up four words').text, '12: SMTP_PASSWORD=[REDACTED]');
});

test('a password that already holds a marker is hidden around it, and comes back', () => {
  const { restoreAll } = require('../lib/pii');
  const marker = hideSecrets('DB_PASSWORD=made-up-1x').text.split('=')[1];
  for (const input of [`DB_PASSWORD="Zx9qLm4t${marker}Kp7wRr2v"`, `DB_PASSWORD=Zx9qLm4t${marker}Kp7wRr2v`]) {
    const { text } = hideSecrets(input);
    assert.ok(text.includes(marker) && !/Zx9q|Kp7w/.test(text), text);
    assert.equal(hideSecrets(text).text, text, 'hiding twice changes nothing');
    assert.equal(restoreAll(text), restoreAll(input));
  }
});

test('words and code that only look like a password stay readable', () => {
  for (const input of [
    "cache: 'no-cache', bypass: 'cache-control-1'",
    'PASS: test_login_v2',
    'All tests pass: everything is fine, 12 of 12',
    'first_pass = lint(files)',
    '{"name":"lint","pass":"true","fail":"no"}',
    "primary_key: 'user_id_1', cacheKey: 'users-v2'",
    '<input type="password" name="password">',
    '<label for="password">Password</label>',
    '<password>${db.password}</password>',
    "$pass = $_POST['pass'];",
    "if ($_POST['password'] === $row['password']) {",
    "$db['password'] = getenv('DB_PASS');",
    'password := os.Getenv("DB_PASS")',
    "'pass' => $config['pass'],",
    'docker run --name web -p 8080:80 nginx',
    'htpasswd -n deploy > .htpasswd',
    'echo hello | sudo tee /etc/motd',
    "INSERT INTO users (username, password) VALUES (?, ?), (:u, :p);",
    "INSERT INTO notes (id, body) VALUES (1, 'made-up-1x');",
    'ALTER TABLE users ADD password VARCHAR(255) NOT NULL',
    'Fill in the login form password field'
  ]) {
    assert.equal(hideSecrets(input, { comparisons: true, logins: true }).text, input);
  }
});

test('login pairs are redacted for Gemini Enterprise tool results only', () => {
  const src = "admin: { username: 'e2eadmin', password: 'e2e-' + randomBytes(9).toString('hex') },";
  assert.equal(redactSecrets(src).text, src);
  assert.equal(
    redactSecrets(src, { logins: true }).text,
    "admin: { username: '[REDACTED]', password: '[REDACTED]' + randomBytes(9).toString('hex') },"
  );
  assert.equal(redactSecrets('["username" => "admin"]', { logins: true }).text, '["username" => "[REDACTED]"]');
  assert.equal(redactSecrets("const name = 'Alice';", { logins: true }).count, 0);
  assert.equal(redactSecrets("password: '<your-password>'", { logins: true }).count, 0);
  const msgs = [
    { role: 'user', content: 'read it' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: src }
  ];
  assert.ok(plain(buildFullPrompt(msgs, { platform: 'Gemini Enterprise' })).includes("username: '[REDACTED]'"));
  msgs[2].content = src.replace('e2eadmin', 'e5eadmin'); // a value that was not hidden before
  assert.ok(buildFullPrompt(msgs, { platform: 'Gemini' }).includes('e5eadmin'));
});
