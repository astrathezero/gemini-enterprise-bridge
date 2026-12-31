'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const WebSocket = require('ws');
const anthropic = require('../lib/anthropic');
const { buildFullPrompt } = require('../lib/prompt');

const ROOT = path.join(__dirname, '..');

const READ_TOOL = {
  name: 'read_file',
  description: 'Read a file.',
  input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
};

/* ---------------- request translation ---------------- */

test('anthropic system array becomes one system message, cache_control ignored', () => {
  const { payload } = anthropic.translateRequest({
    model: 'gemini-enterprise',
    max_tokens: 100,
    system: [
      { type: 'text', text: 'You are ', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'helpful.' }
    ],
    messages: [{ role: 'user', content: 'hi' }]
  });
  assert.deepEqual(payload.messages[0], { role: 'system', content: 'You are helpful.' });
  assert.equal(payload.model, 'gemini-enterprise');
});

test('anthropic system string and plain string messages pass through', () => {
  const payload = anthropic.anthropicToOpenAI({
    model: 'gemini-enterprise',
    system: 'Be brief.',
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi there' }
    ]
  });
  assert.deepEqual(payload.messages, [
    { role: 'system', content: 'Be brief.' },
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'hi there' }
  ]);
});

test('assistant tool_use history becomes tool_calls keeping ids; thinking dropped', () => {
  const payload = anthropic.anthropicToOpenAI({
    model: 'gemini-enterprise',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'read it' }] },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'secret reasoning' },
          { type: 'redacted_thinking', data: 'xyz' },
          { type: 'text', text: 'I will read it.' },
          { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'notes.txt' } }
        ]
      }
    ]
  });
  assert.deepEqual(payload.messages, [
    { role: 'user', content: 'read it' },
    {
      role: 'assistant',
      content: 'I will read it.',
      tool_calls: [
        { id: 'toolu_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"notes.txt"}' } }
      ]
    }
  ]);
  assert.doesNotMatch(JSON.stringify(payload), /secret reasoning|redacted/);
});

test('user tool_result blocks become tool messages in order (string and block content, is_error)', () => {
  const payload = anthropic.anthropicToOpenAI({
    model: 'gemini-enterprise',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'before' }] },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: 'file says hello' },
          { type: 'tool_result', tool_use_id: 'toolu_2', content: [{ type: 'text', text: 'boom' }], is_error: true }
        ]
      }
    ]
  });
  assert.deepEqual(payload.messages, [
    { role: 'user', content: 'before' },
    { role: 'tool', tool_call_id: 'toolu_1', content: 'file says hello' },
    { role: 'tool', tool_call_id: 'toolu_2', content: 'boom', is_error: true }
  ]);

  // The same history rendered for the webchat names the tool and the error.
  const prompt = buildFullPrompt(payload.messages, {});
  assert.match(prompt, /\[Tool Result: tool \(toolu_1\)\]:\nfile says hello/);
  assert.match(prompt, /\[Tool Result: tool \(toolu_2\) \(error\)\]:\nboom/);
});

test('base64 image blocks become OpenAI image_url data URLs', () => {
  const payload = anthropic.anthropicToOpenAI({
    model: 'gemini-enterprise',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'what is this?' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } },
          { type: 'image', source: { type: 'url', url: 'https://example.com/a.jpg' } }
        ]
      }
    ]
  });
  assert.deepEqual(payload.messages, [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'what is this?' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } },
        { type: 'image_url', image_url: { url: 'https://example.com/a.jpg' } }
      ]
    }
  ]);
});

test('anthropic tools convert to OpenAI functions; server tools are skipped and reported', () => {
  const { payload, skippedServerTools } = anthropic.translateRequest({
    model: 'gemini-enterprise',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [
      READ_TOOL,
      { type: 'web_search_20250305', name: 'web_search' },
      { type: 'bash_20250124', name: 'bash' },
      { type: 'text_editor_20250124', name: 'text_editor' }
    ]
  });
  assert.deepEqual(payload.tools, [
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read a file.',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
      }
    }
  ]);
  assert.deepEqual(
    skippedServerTools.map((t) => t.type),
    ['web_search_20250305', 'bash_20250124', 'text_editor_20250124']
  );
});

test('tool_choice mapping: auto / any / tool / none, and stop_sequences', () => {
  const base = { model: 'x', messages: [{ role: 'user', content: 'hi' }] };
  assert.equal(anthropic.anthropicToOpenAI({ ...base, tool_choice: { type: 'auto' } }).tool_choice, 'auto');
  assert.equal(anthropic.anthropicToOpenAI({ ...base, tool_choice: { type: 'any' } }).tool_choice, 'required');
  assert.equal(anthropic.anthropicToOpenAI({ ...base, tool_choice: { type: 'none' } }).tool_choice, 'none');
  assert.deepEqual(anthropic.anthropicToOpenAI({ ...base, tool_choice: { type: 'tool', name: 'read_file' } }).tool_choice, {
    type: 'function',
    function: { name: 'read_file' }
  });
  assert.deepEqual(anthropic.anthropicToOpenAI({ ...base, stop_sequences: ['STOP', 'END'] }).stop, ['STOP', 'END']);
});

/* ---------------- response translation ---------------- */

test('openai result becomes an anthropic message: text omitted when empty, tool_use input parsed', () => {
  const res = anthropic.toAnthropicResponse(
    {
      content: '',
      toolCalls: [
        {
          id: 'toolu_abc',
          type: 'function',
          function: { name: 'read_file', arguments: '{"path":"C:\\\\Users\\\\me\\\\notes.txt"}' }
        }
      ],
      finishReason: 'tool_calls',
      usage: { prompt_tokens: 12, completion_tokens: 4 }
    },
    { id: 'msg_test1', model: 'gemini-enterprise' }
  );
  assert.equal(res.id, 'msg_test1');
  assert.equal(res.type, 'message');
  assert.equal(res.role, 'assistant');
  assert.equal(res.model, 'gemini-enterprise');
  assert.deepEqual(res.content, [
    { type: 'tool_use', id: 'toolu_abc', name: 'read_file', input: { path: 'C:\\Users\\me\\notes.txt' } }
  ]);
  assert.equal(res.stop_reason, 'tool_use');
  assert.equal(res.stop_sequence, null);
  assert.deepEqual(res.usage, { input_tokens: 12, output_tokens: 4 });
});

test('openai chat.completion becomes an anthropic message; finish reasons map', () => {
  const text = anthropic.toAnthropicResponse(
    {
      id: 'chatcmpl-1',
      model: 'whatever',
      choices: [{ message: { role: 'assistant', content: 'hey' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 3, completion_tokens: 1 }
    },
    { model: 'claude-web' }
  );
  assert.deepEqual(text.content, [{ type: 'text', text: 'hey' }]);
  assert.equal(text.stop_reason, 'end_turn');
  assert.ok(text.id.startsWith('msg_'));

  const atMax = anthropic.toAnthropicResponse(
    { content: 'partial', toolCalls: [], finishReason: 'length', usage: { prompt_tokens: 1, completion_tokens: 2 } },
    { model: 'claude-web', id: 'msg_2' }
  );
  assert.equal(atMax.stop_reason, 'max_tokens');

  const atStop = anthropic.toAnthropicResponse(
    { content: 'doneSTOP', toolCalls: [], finishReason: 'stop', usage: { prompt_tokens: 1, completion_tokens: 2 } },
    { model: 'claude-web', id: 'msg_3', stopSequences: ['STOP'] }
  );
  assert.equal(atStop.stop_reason, 'stop_sequence');
  assert.equal(atStop.stop_sequence, 'STOP');
  assert.deepEqual(atStop.content, [{ type: 'text', text: 'done' }]);
});

test('call_ ids from the OpenAI side become toolu_ ids on the anthropic side', () => {
  const res = anthropic.toAnthropicResponse(
    {
      content: null,
      toolCalls: [{ id: 'call_xyz', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
      finishReason: 'tool_calls',
      usage: {}
    },
    { model: 'gemini-enterprise', id: 'msg_4' }
  );
  assert.equal(res.content[0].id, 'toolu_xyz');
});

test('count_tokens estimate is chars/4 of the textual request', () => {
  assert.equal(anthropic.estimateInputTokens('hello world'), 3);
  assert.equal(
    anthropic.estimateInputTokens({ model: 'x', messages: [{ role: 'user', content: 'hello world' }] }),
    3
  );
  assert.equal(
    anthropic.estimateInputTokens({
      model: 'x',
      system: 'You are helpful.',
      messages: [{ role: 'user', content: 'hello world' }]
    }),
    Math.ceil(('You are helpful.' + 'hello world').length / 4)
  );
});

test('anthropic model list shape', () => {
  const list = anthropic.toAnthropicModels([
    { id: 'gemini-enterprise', object: 'model', created: 1700000000, owned_by: 'google' },
    { id: 'claude-web', object: 'model', created: 1700000000, owned_by: 'anthropic' }
  ]);
  assert.equal(list.has_more, false);
  assert.equal(list.first_id, 'gemini-enterprise');
  assert.equal(list.last_id, 'claude-web');
  assert.equal(list.data[0].type, 'model');
  assert.equal(list.data[0].id, 'gemini-enterprise');
  assert.equal(list.data[0].display_name, 'gemini-enterprise');
  assert.equal(typeof list.data[0].created_at, 'string');
});

test('real anthropic model ids are recognised, bridge routing ids are not', () => {
  assert.equal(anthropic.isRealAnthropicModelId('claude-sonnet-4-20250514'), true);
  assert.equal(anthropic.isRealAnthropicModelId('claude-opus-4-1-20250805'), true);
  assert.equal(anthropic.isRealAnthropicModelId('claude-3-5-haiku-20241022'), true);
  assert.equal(anthropic.isRealAnthropicModelId('claude-web'), false);
  assert.equal(anthropic.isRealAnthropicModelId('gemini-enterprise'), false);
  assert.equal(anthropic.isRealAnthropicModelId(undefined), false);
});

test('stream events for a completed reply are in anthropic order', () => {
  const response = anthropic.toAnthropicResponse(
    {
      content: 'reading now',
      toolCalls: [{ id: 'toolu_9', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }],
      finishReason: 'tool_calls',
      usage: { prompt_tokens: 5, completion_tokens: 2 }
    },
    { id: 'msg_5', model: 'gemini-enterprise' }
  );
  const events = anthropic.buildStreamEvents(response);
  assert.deepEqual(
    events.map((e) => e.type),
    [
      'message_start',
      'ping',
      'content_block_start',
      'content_block_delta',
      'content_block_stop',
      'content_block_start',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop'
    ]
  );
  const jsonDelta = events.find((e) => e.type === 'content_block_delta' && e.delta.type === 'input_json_delta');
  assert.deepEqual(JSON.parse(jsonDelta.delta.partial_json), { path: 'a.txt' });
  const textDelta = events.find((e) => e.type === 'content_block_delta' && e.delta.type === 'text_delta');
  assert.equal(textDelta.delta.text, 'reading now');
  assert.equal(events[events.length - 2].delta.stop_reason, 'tool_use');
});

/* ---------------- integration helpers (as in test/routing.test.js) ---------------- */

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
  if (extraEnv.BRIDGE_DEFAULT_PLATFORM) env.BRIDGE_DEFAULT_PLATFORM = extraEnv.BRIDGE_DEFAULT_PLATFORM;
  let lastOutput = '';
  // Test files run in parallel and probe-then-bind ports can collide
  // (EADDRINUSE): retry startup on a fresh port instead of sleeping.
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
    ws.on('message', (data) => {
      let msg;
      try {
        msg = JSON.parse(data);
      } catch {
        return;
      }
      if (msg.type !== 'PROMPT') return;
      prompts.push(msg);
      ws.send(JSON.stringify({ type: 'RESPONSE', id: msg.id, text: replyText, url }));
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
      setTimeout(() => resolve({ ws, prompts, setReply: (text) => (replyText = text) }), 100);
    });
    ws.on('error', reject);
  });
}

const ANTHROPIC_HEADERS = {
  'Content-Type': 'application/json',
  'x-api-key': 'anything',
  Authorization: 'Bearer anything',
  'anthropic-version': '2023-06-01',
  'anthropic-beta': 'things-to-ignore-2024-01-01'
};

async function postMessages(base, body, headers = ANTHROPIC_HEADERS) {
  const res = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body)
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, text, headers: res.headers };
}

/* ---------------- integration: real bridge + fake extension tab ---------------- */

test('anthropic messages end to end against a fake webchat tab', { timeout: 60000 }, async (t) => {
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

  // /v1/models with anthropic-version answers in Anthropic shape; without it, OpenAI shape.
  const anthropicModelsRes = await fetch(`${base}/v1/models`, { headers: { 'anthropic-version': '2023-06-01' } });
  const anthropicModels = await anthropicModelsRes.json();
  assert.equal(anthropicModelsRes.status, 200);
  assert.equal(anthropicModels.has_more, false);
  assert.ok(anthropicModels.first_id);
  assert.equal(anthropicModels.last_id, anthropicModels.data[anthropicModels.data.length - 1].id);
  const entModel = anthropicModels.data.find((m) => m.id === 'gemini-enterprise');
  assert.ok(entModel, anthropicModels.data.map((m) => m.id).join(','));
  assert.equal(entModel.type, 'model');
  assert.equal(entModel.display_name, 'gemini-enterprise');
  assert.equal(typeof entModel.created_at, 'string');

  const openaiModels = await (await fetch(`${base}/v1/models`)).json();
  assert.equal(openaiModels.object, 'list');
  assert.equal(openaiModels.data.find((m) => m.id === 'gemini-enterprise').object, 'model');

  const oneAnthropic = await (
    await fetch(`${base}/v1/models/gemini-enterprise`, { headers: { 'anthropic-version': '2023-06-01' } })
  ).json();
  assert.equal(oneAnthropic.type, 'model');
  assert.equal(oneAnthropic.id, 'gemini-enterprise');
  const oneOpenAI = await (await fetch(`${base}/v1/models/gemini-enterprise`)).json();
  assert.equal(oneOpenAI.object, 'model');
  assert.equal(oneOpenAI.id, 'gemini-enterprise');

  // Plain text reply (also exercises the ignored anthropic headers).
  tab.setReply('hello from the webchat');
  let r = await postMessages(base, {
    model: 'gemini-enterprise',
    max_tokens: 1024,
    system: [{ type: 'text', text: 'Be brief.', cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: 'Say hello' }]
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.type, 'message');
  assert.equal(r.json.role, 'assistant');
  assert.equal(r.json.model, 'gemini-enterprise');
  assert.ok(r.json.id.startsWith('msg_'), r.json.id);
  assert.deepEqual(r.json.content, [{ type: 'text', text: 'hello from the webchat' }]);
  assert.equal(r.json.stop_reason, 'end_turn');
  assert.equal(r.json.stop_sequence, null);
  // A fresh conversation kept for continuation is reported as cache write.
  const u = r.json.usage;
  assert.ok(u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens > 0, JSON.stringify(u));
  assert.ok(u.output_tokens > 0);
  const plainPrompt = tab.prompts[tab.prompts.length - 1].text;
  assert.match(plainPrompt, /Be brief\./);
  assert.match(plainPrompt, /Say hello/);

  // count_tokens: same chars/4 estimate, no tab round trip needed.
  const countRes = await fetch(`${base}/v1/messages/count_tokens`, {
    method: 'POST',
    headers: ANTHROPIC_HEADERS,
    body: JSON.stringify({ model: 'gemini-enterprise', messages: [{ role: 'user', content: 'hello world' }] })
  });
  assert.equal(countRes.status, 200);
  assert.deepEqual(await countRes.json(), { input_tokens: 3 });

  // Tool-use reply, Windows path intact.
  const winPath = 'C:\\Users\\me\\notes.txt';
  const toolReplyText =
    'I will read the file.\n\n```tool_call\n' +
    JSON.stringify({ name: 'read_file', arguments: { path: winPath } }) +
    '\n```';
  tab.setReply(toolReplyText);
  const turn1User = { role: 'user', content: 'Read notes.txt please' };
  r = await postMessages(base, {
    model: 'gemini-enterprise',
    max_tokens: 1024,
    system: 'You are a coding agent.',
    messages: [turn1User],
    tools: [READ_TOOL]
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.stop_reason, 'tool_use');
  const toolBlock = r.json.content.find((b) => b.type === 'tool_use');
  assert.ok(toolBlock, JSON.stringify(r.json.content));
  assert.ok(toolBlock.id.startsWith('toolu_'), toolBlock.id);
  assert.equal(toolBlock.name, 'read_file');
  assert.deepEqual(toolBlock.input, { path: winPath });
  const turn1Assistant = { role: 'assistant', content: r.json.content };

  // Second turn: the tool_result reaches the webchat as script output (this
  // tab is Gemini Enterprise, so the script style applies), in the same
  // webchat conversation (delta prompt, thread mode continue).
  tab.setReply('The file says hello.');
  r = await postMessages(base, {
    model: 'gemini-enterprise',
    max_tokens: 1024,
    system: 'You are a coding agent.',
    messages: [
      turn1User,
      turn1Assistant,
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolBlock.id, content: 'hello from notes.txt' }] }
    ],
    tools: [READ_TOOL]
  });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.content, [{ type: 'text', text: 'The file says hello.' }]);
  const deltaPrompt = tab.prompts[tab.prompts.length - 1];
  assert.equal(deltaPrompt.thread && deltaPrompt.thread.mode, 'continue');
  assert.match(deltaPrompt.text, /\[Script output: read_file \(toolu_[^)]+\)\]:\nhello from notes\.txt/);

  // Real Anthropic ids (claude-*) with no Claude tab fall back to the default
  // tab instead of 503, and the serving tab is logged.
  tab.setReply('reply via the default tab');
  const promptsBefore = tab.prompts.length;
  r = await postMessages(base, {
    model: 'claude-sonnet-4-20250514',
    max_tokens: 512,
    messages: [{ role: 'user', content: 'who serves a claude-* model id?' }]
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.model, 'claude-sonnet-4-20250514');
  assert.deepEqual(r.json.content, [{ type: 'text', text: 'reply via the default tab' }]);
  assert.equal(tab.prompts.length, promptsBefore + 1);
  await waitFor(
    base,
    async () => bridge.output().includes('served by Gemini Enterprise tab'),
    'fallback tab logged'
  );
});

test('anthropic streaming: event order and input_json_delta reassembles to the tool input', { timeout: 60000 }, async (t) => {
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

  const winPath = 'C:\\Users\\me\\notes.txt';
  tab.setReply(
    'I will read the file.\n\n```tool_call\n' +
      JSON.stringify({ name: 'read_file', arguments: { path: winPath } }) +
      '\n```'
  );
  const res = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: ANTHROPIC_HEADERS,
    body: JSON.stringify({
      model: 'gemini-enterprise',
      max_tokens: 1024,
      system: 'You are a coding agent.',
      messages: [{ role: 'user', content: 'Read notes.txt please' }],
      tools: [READ_TOOL],
      stream: true
    })
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/event-stream/);
  const body = await res.text();

  const events = [];
  let currentEvent = null;
  for (const line of body.split('\n')) {
    if (line.startsWith('event:')) currentEvent = line.slice('event:'.length).trim();
    else if (line.startsWith('data:') && currentEvent) {
      events.push({ event: currentEvent, data: JSON.parse(line.slice('data:'.length).trim()) });
      currentEvent = null;
    }
  }
  assert.deepEqual(
    events.map((e) => e.event),
    [
      'message_start',
      'ping',
      'content_block_start',
      'content_block_delta',
      'content_block_stop',
      'content_block_start',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop'
    ],
    body
  );
  const start = events[0].data;
  assert.equal(start.type, 'message_start');
  assert.ok(start.message.id.startsWith('msg_'));
  assert.equal(start.message.model, 'gemini-enterprise');
  assert.equal(start.message.role, 'assistant');

  const textDelta = events.find((e) => e.data.type === 'content_block_delta' && e.data.delta.type === 'text_delta');
  assert.equal(textDelta.data.delta.text, 'I will read the file.');

  const toolStart = events.filter((e) => e.data.type === 'content_block_start')[1].data;
  assert.equal(toolStart.content_block.type, 'tool_use');
  assert.equal(toolStart.content_block.name, 'read_file');
  assert.ok(toolStart.content_block.id.startsWith('toolu_'));

  const partialJson = events
    .filter((e) => e.data.type === 'content_block_delta' && e.data.delta.type === 'input_json_delta')
    .map((e) => e.data.delta.partial_json)
    .join('');
  assert.deepEqual(JSON.parse(partialJson), { path: winPath });

  const delta = events[events.length - 2].data;
  assert.equal(delta.type, 'message_delta');
  assert.equal(delta.delta.stop_reason, 'tool_use');
  assert.ok(delta.usage.output_tokens > 0);
});

test('anthropic errors: 503 overloaded_error with the routing message, 400 invalid_request_error', { timeout: 30000 }, async (t) => {
  const bridge = await startBridge();
  t.after(() => stopBridge(bridge));
  const { base } = bridge;

  // No tab connected at all: gemini-enterprise names a platform with no tab.
  let r = await postMessages(base, {
    model: 'gemini-enterprise',
    max_tokens: 512,
    messages: [{ role: 'user', content: 'anyone there?' }]
  });
  assert.equal(r.status, 503, r.text);
  assert.equal(r.json.type, 'error');
  assert.equal(r.json.error.type, 'overloaded_error');
  assert.match(r.json.error.message, /no Gemini Enterprise tab connected/);
  assert.match(r.json.error.message, /vertexaisearch\.cloud\.google/);

  // Malformed JSON and missing messages are invalid requests.
  r = await postMessages(base, '{not json');
  assert.equal(r.status, 400, r.text);
  assert.equal(r.json.type, 'error');
  assert.equal(r.json.error.type, 'invalid_request_error');

  r = await postMessages(base, { model: 'gemini-enterprise', max_tokens: 512 });
  assert.equal(r.status, 400, r.text);
  assert.equal(r.json.error.type, 'invalid_request_error');

  // count_tokens needs no tab.
  const countRes = await fetch(`${base}/v1/messages/count_tokens`, {
    method: 'POST',
    headers: ANTHROPIC_HEADERS,
    body: JSON.stringify({ model: 'gemini-enterprise', messages: [{ role: 'user', content: 'hello world' }] })
  });
  assert.equal(countRes.status, 200);
  assert.deepEqual(await countRes.json(), { input_tokens: 3 });
});

test('an attached document has the same name every turn, so the conversation is recognised', () => {
  const block = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' } };
  const { messages } = anthropic.anthropicToOpenAI({ model: 'm', messages: [{ role: 'user', content: [block] }] });
  assert.equal(messages[0].content[0].file.name, 'document.pdf');
});
