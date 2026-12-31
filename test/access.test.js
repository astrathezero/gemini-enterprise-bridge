'use strict';

/**
 * Who may use the bridge (BRIDGE_HOST=127.0.0.1 or 0.0.0.0), and that no
 * request, however broken, stops it or gets something typed by mistake.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const access = require('../lib/access');

const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LAN_IP = Object.values(os.networkInterfaces()).flat().find((a) => a.family === 'IPv4' && !a.internal)?.address;

test('refusal: other sites and borrowed host names are kept out, own pages and programs are not', () => {
  const ask = (headers, options) => access.refusal({ headers: { host: 'localhost:8765', ...headers } }, options) === null;
  assert.ok(ask({}));
  assert.ok(ask({ origin: 'http://localhost:3000' }));
  assert.ok(ask({ origin: 'chrome-extension://abcdef' }));
  assert.ok(ask({ host: '[::1]:8765' }));
  assert.ok(!ask({ origin: 'https://evil.example' }));
  assert.ok(!ask({ origin: 'null' }), 'a sandboxed frame of any site');
  assert.ok(!ask({ origin: 'https://localhost.evil.example' }));
  assert.ok(!ask({ host: 'evil.example:8765' }), 'a site whose name points at 127.0.0.1');

  assert.ok(!ask({ origin: 'https://gemini.google.com' }), 'a webchat page only over the WebSocket');
  assert.ok(ask({ origin: 'https://gemini.google.com' }, { webchat: true }));
  assert.ok(ask({ origin: 'https://eu.vertexaisearch.cloud.google' }, { webchat: true }));
  assert.ok(!ask({ origin: 'https://gemini.google.com.evil.example' }, { webchat: true }));

  const everyone = { localOnly: false };
  assert.ok(ask({ host: '192.168.1.5:8765' }, everyone));
  assert.ok(ask({ host: '192.168.1.5:8765', origin: 'http://192.168.1.5:8765' }, everyone), 'its own control panel');
  assert.ok(!ask({ host: '192.168.1.5:8765', origin: 'https://evil.example' }, everyone));
});

test('isLocalRequest: a tunnel or proxy on this machine does not make its visitors local', () => {
  const from = (remoteAddress, host) => access.isLocalRequest({ headers: { host }, socket: { remoteAddress } });
  assert.ok(from('127.0.0.1', 'localhost:8765'));
  assert.ok(from('::ffff:127.0.0.1', '127.0.0.1:8765'));
  assert.ok(!from('192.168.1.9', 'localhost:8765'));
  assert.ok(!from('127.0.0.1', 'bridge.example.com'));
});

/* ---------------- against a running bridge ---------------- */

const freePort = () =>
  new Promise((resolve) => {
    const srv = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });

async function startBridge(t, env = {}) {
  const port = await freePort();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-access-'));
  const inherited = { ...process.env };
  delete inherited.HOST;
  delete inherited.BRIDGE_HOST;
  const child = spawn(process.execPath, [path.join(ROOT, 'cli.js'), '--no-repl', '--fast'], {
    env: { ...inherited, PORT: String(port), BRIDGE_STATE_DIR: stateDir, BRIDGE_TAB_WAIT_MS: '500', ...env },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const bridge = { port, child, log: '' };
  child.stdout.on('data', (d) => (bridge.log += d));
  child.stderr.on('data', (d) => (bridge.log += d));
  t.after(() => {
    child.kill('SIGKILL');
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  for (let i = 0; i < 100 && !bridge.log.includes('Accepts:'); i++) await sleep(50);
  return bridge;
}

function send(bridge, method, urlPath, body, { headers = {}, host = '127.0.0.1', onRequest } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined || Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request({ host, port: bridge.port, method, path: urlPath, headers: { 'content-type': 'application/json', ...headers } }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    if (onRequest) onRequest(req);
    req.end(data);
  });
}

const open = (url, options) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options);
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });

/** A webchat tab; `answer(prompt, tab)` replies, by default at once. */
async function openTab(bridge, answer = (msg, tab) => tab.reply(msg, 'ok'), platform = 'Gemini Enterprise') {
  const ws = await open(`ws://127.0.0.1:${bridge.port}`);
  const url = 'https://vertexaisearch.cloud.google/home/cid/aaa';
  const tab = { ws, prompts: [] };
  tab.reply = (msg, text) => ws.send(JSON.stringify({ type: 'RESPONSE', id: msg.id, text, url: `${url}/r/session/s${tab.prompts.length}` }));
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw);
    if (msg.type !== 'PROMPT') return;
    tab.prompts.push(msg);
    answer(msg, tab);
  });
  ws.send(JSON.stringify({ type: 'HELLO', platform, model: platform, tabId: 1, capabilities: ['threads', 'prompt-ids', 'tab-id'], ready: true, url, visibilityState: 'visible' }));
  for (let i = 0; i < 50 && !(await send(bridge, 'GET', '/api/status')).text.includes('"connected":true'); i++) await sleep(20);
  return tab;
}

const chat = (content, extra = {}) => ({ model: 'gemini-enterprise', messages: [{ role: 'user', content }], ...extra });

test('local mode is the default: this machine only, and no other site', async (t) => {
  const bridge = await startBridge(t);
  const tab = await openTab(bridge);
  const evil = { headers: { origin: 'https://evil.example' } };

  const own = await send(bridge, 'GET', '/api/activity', undefined, { headers: { origin: 'http://localhost:3000' } });
  assert.equal(own.status, 200);
  assert.equal(own.headers['access-control-allow-origin'], 'http://localhost:3000');

  const read = await send(bridge, 'GET', '/api/activity', undefined, evil);
  assert.equal(read.status, 403);
  assert.equal(read.headers['access-control-allow-origin'], undefined);
  assert.equal((await send(bridge, 'POST', '/v1/chat/completions', chat('hi', { files: [__filename] }), evil)).status, 403);
  assert.equal((await send(bridge, 'GET', '/api/activity', undefined, { headers: { host: 'evil.example' } })).status, 403);
  await assert.rejects(open(`ws://127.0.0.1:${bridge.port}`, { origin: 'https://evil.example' }), /403/);
  (await open(`ws://127.0.0.1:${bridge.port}`, { origin: 'https://gemini.google.com' })).close();
  assert.equal(tab.prompts.length, 0);

  if (LAN_IP) await assert.rejects(send(bridge, 'GET', '/api/status', undefined, { host: LAN_IP }), { code: 'ECONNREFUSED' });

  // A program on this machine may name a file on it.
  assert.equal((await send(bridge, 'POST', '/v1/chat/completions', chat('hi', { files: [__filename] }))).status, 200);
  assert.equal(tab.prompts[0].files[0].name, 'access.test.js');
});

test('open mode: other machines may chat, but not read files here or pose as a tab', { skip: !LAN_IP && 'no network' }, async (t) => {
  const bridge = await startBridge(t, { BRIDGE_HOST: '0.0.0.0' });
  const remote = { host: LAN_IP };

  const fake = await open(`ws://${LAN_IP}:${bridge.port}`);
  fake.send(JSON.stringify({ type: 'HELLO', platform: 'Gemini', capabilities: [], ready: true, url: 'https://gemini.google.com/app' }));
  await sleep(200);
  assert.equal(JSON.parse((await send(bridge, 'GET', '/api/status', undefined, remote)).text).connected, false);

  const tab = await openTab(bridge);
  assert.equal((await send(bridge, 'POST', '/v1/chat/completions', chat('hi'), remote)).status, 200);
  const panel = { ...remote, headers: { origin: `http://${LAN_IP}:${bridge.port}` } };
  assert.equal((await send(bridge, 'POST', '/api/prompt', { text: 'hi' }, panel)).status, 200);
  assert.equal((await send(bridge, 'GET', '/api/activity', undefined, { ...remote, headers: { origin: 'https://evil.example' } })).status, 403);

  const typed = tab.prompts.length;
  for (const [url, body] of [
    ['/v1/chat/completions', chat('hi', { files: [__filename] })],
    ['/v1/chat/completions', chat([{ type: 'image_url', image_url: { url: `file://${__filename}` } }])],
    ['/v1/files', { path: __filename }],
    ['/api/prompt', { text: 'hi', files: [{ path: __filename }] }]
  ]) {
    const r = await send(bridge, 'POST', url, body, remote);
    assert.equal(r.status, 400, `${url}: ${r.text}`);
    assert.match(r.text, /only accepted from this machine/);
  }
  assert.equal(tab.prompts.length, typed);
});

test('broken requests get an answer and the bridge goes on', async (t) => {
  const bridge = await startBridge(t);
  for (const [method, url, body, status] of [
    ['POST', '/v1/chat/completions', 'null', 400],
    ['POST', '/v1/messages', 'null', 400],
    ['POST', '/v1/messages/count_tokens', '[]', 400],
    ['POST', '/api/prompt', 'null', 400],
    ['POST', '/api/open-tab', 'null', 400],
    ['POST', '/upload', '{', 400],
    ['GET', '//', undefined, 400],
    ['GET', '/v1/models/%zz', undefined, 400]
  ]) {
    assert.equal((await send(bridge, method, url, body)).status, status, `${method} ${url} ${body}`);
  }
  const ws = await open(`ws://127.0.0.1:${bridge.port}`);
  ws._socket.write(Buffer.from([0xff, 0xff, 0xff, 0xff])); // not a WebSocket frame
  await new Promise((resolve) => ws.on('close', resolve));
  assert.equal((await send(bridge, 'GET', '/api/status')).status, 200);
  assert.equal(bridge.child.exitCode, null);
});

test('attachments: all of it arrives, or the request fails', async (t) => {
  const bridge = await startBridge(t);
  const tab = await openTab(bridge);
  for (const url of ['https://example.com/a.png', '/no/such/file.png', 'file-expired-1', 'data:image/png,plain']) {
    const r = await send(bridge, 'POST', '/v1/chat/completions', chat([{ type: 'image_url', image_url: { url } }]));
    assert.equal(r.status, 400, url);
    assert.match(r.text, /Attachment 1/);
  }
  assert.equal(tab.prompts.length, 0);

  const jpeg = '/9j/4AAQSkZJRgABAQ==';
  assert.equal((await send(bridge, 'POST', '/v1/chat/completions', chat('hi', { files: [jpeg] }))).status, 200);
  assert.equal(tab.prompts.at(-1).files[0].data, jpeg);

  // The control panel sends a file of up to 20 MB, with or without text.
  const big = Buffer.alloc(3 * 1024 * 1024, 7).toString('base64');
  const panel = await send(bridge, 'POST', '/api/prompt', { text: '', files: [{ name: 'a.png', type: 'image/png', data: big }] });
  assert.equal(panel.status, 200, panel.text);
  assert.equal(tab.prompts.at(-1).files[0].data.length, big.length);

  const bytes = Buffer.from([0, 255, 13, 10, 45, 45, 200, 10]);
  const part = Buffer.concat([Buffer.from('--XbX\r\nContent-Disposition: form-data; name="file"; filename="a.bin"\r\n\r\n'), bytes, Buffer.from('\r\n--XbX--\r\n')]);
  const upload = await send(bridge, 'POST', '/upload?prompt=look', part, { headers: { 'content-type': 'multipart/form-data; boundary="XbX"' } });
  assert.equal(upload.status, 200, upload.text);
  assert.equal(tab.prompts.at(-1).files[0].data, bytes.toString('base64'));
});

test('a control panel prompt and its text file are masked, and the answer is not', async (t) => {
  const bridge = await startBridge(t);
  const tab = await openTab(bridge, (msg, self) => self.reply(msg, `mail ${/PII_EMAIL_\w+/.exec(msg.text)}`));
  // Windows-874 bytes must survive the masking of the rest of the file.
  const csv = Buffer.concat([Buffer.from([0xa1, 0xd2, 0xc3]), Buffer.from(',first.person@corp-example.com\npassword=Zx9kQw77LmPa3\n')]);
  const r = await send(bridge, 'POST', '/api/prompt', {
    text: 'write to first.person@corp-example.com',
    files: [{ name: 'a.csv', type: 'text/csv', data: csv.toString('base64') }]
  });
  assert.equal(JSON.parse(r.text).text, 'mail first.person@corp-example.com');
  const { text, files } = tab.prompts[0];
  const sent = Buffer.from(files[0].data, 'base64');
  assert.match(text, /^write to PII_EMAIL_\w+$/);
  assert.doesNotMatch(sent.toString('latin1'), /corp-example|Zx9kQw77/);
  assert.deepEqual(sent.subarray(0, 3), csv.subarray(0, 3));
});

test('only the tab that was asked can answer', async (t) => {
  const bridge = await startBridge(t);
  let asked;
  const tab = await openTab(bridge, (msg) => (asked = msg));
  const answer = send(bridge, 'POST', '/v1/chat/completions', chat('hi'));
  for (let i = 0; i < 100 && !asked; i++) await sleep(20);
  const stranger = await open(`ws://127.0.0.1:${bridge.port}`);
  stranger.send(JSON.stringify({ type: 'RESPONSE', id: asked.id, text: 'forged' }));
  stranger.send(JSON.stringify({ type: 'RESPONSE', text: 'forged' }));
  tab.ws.send(JSON.stringify({ type: 'RESPONSE', text: 'late reply without an id' }));
  await sleep(100);
  tab.reply(asked, 'real');
  assert.equal(JSON.parse((await answer).text).choices[0].message.content, 'real');
});

test('nothing is typed for a client that left while it waited for a tab', async (t) => {
  const bridge = await startBridge(t);
  const waiting = [];
  const tab = await openTab(bridge, (msg) => waiting.push(msg));
  const first = send(bridge, 'POST', '/v1/chat/completions', chat('first'));
  for (let i = 0; i < 100 && !waiting.length; i++) await sleep(20);
  for (const [url, body] of [
    ['/v1/chat/completions', chat('left')],
    ['/v1/chat/completions', chat('left', { stream: true })],
    ['/v1/messages', { ...chat('left'), max_tokens: 10, stream: true }]
  ]) {
    let req;
    send(bridge, 'POST', url, body, { onRequest: (r) => (req = r) }).catch(() => {});
    await sleep(150);
    req.destroy();
  }
  const last = send(bridge, 'POST', '/v1/chat/completions', chat('last'));
  await sleep(150);
  tab.reply(waiting[0], 'one');
  await first;
  for (let i = 0; i < 100 && waiting.length < 2; i++) await sleep(20);
  assert.deepEqual(waiting.map((m) => m.text), ['first', 'last']);
  tab.reply(waiting[1], 'two');
  assert.equal((await last).status, 200);
});
