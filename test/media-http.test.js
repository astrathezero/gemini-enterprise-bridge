'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { MediaQuotaLedger } = require('../lib/media-quota');
const { MediaRouter } = require('../lib/media-router');
const {
  THAI_TEXT_GUARD_SUFFIX,
  applyThaiTextGuard,
  normalizeImageRequest,
  createMediaHttpHandler
} = require('../lib/media-http');

function makeLedger(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-http-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, ledger: new MediaQuotaLedger({ filePath: path.join(dir, 'media-quota.json') }) };
}

function seedFree(ledger) {
  ledger.syncProbeResults([
    {
      profile: 'free1',
      plan: 'Free',
      needs_login: false,
      flow_credits: 50,
      gemini_web: { compute_5h: { status: 'available' }, weekly: { status: 'available' } }
    }
  ]);
}

function makeWorker(overrides = {}) {
  const calls = { generate: [], generateVideo: [], probe: [], login: [] };
  return {
    calls,
    async generate(payload) {
      calls.generate.push(payload);
      if (overrides.generate) return overrides.generate(payload);
      return { job_id: 'job_test', data: [{ b64_json: 'placeholder-b64' }] };
    },
    async generateVideo(payload) {
      calls.generateVideo.push(payload);
      if (overrides.generateVideo) return overrides.generateVideo(payload);
      return { job_id: 'video_test', video: { path: null, mime_type: 'video/mp4' } };
    },
    async probe(profile) {
      calls.probe.push(profile);
      if (overrides.probe) return overrides.probe(profile);
      return [];
    },
    async login(profile, timeoutSec) {
      calls.login.push({ profile, timeoutSec });
      if (overrides.login) return overrides.login(profile, timeoutSec);
      return { profile, status: 'awaiting_manual_login' };
    }
  };
}

async function startGateway(t, { ledger, workerClient } = {}) {
  const gatewayLedger = ledger || makeLedger(t).ledger;
  const worker = workerClient || makeWorker();
  const router = new MediaRouter({ ledger: gatewayLedger, workerClient: worker });
  const handler = createMediaHttpHandler({
    ledger: gatewayLedger,
    router,
    workerClient: worker
  });
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (!handler.handle(req, res, pathname)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'not_found' } }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  return { baseUrl: `http://127.0.0.1:${port}`, ledger: gatewayLedger, worker };
}

function request(baseUrl, method, pathname, body, { raw = false, contentType = null } = {}) {
  const target = pathname.startsWith('http') ? pathname : `${baseUrl}${pathname}`;
  const url = new URL(target);
  const payload =
    body === undefined
      ? null
      : Buffer.isBuffer(body)
        ? body
        : raw
          ? String(body)
          : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers:
          payload == null
            ? {}
            : {
                'Content-Type': contentType || 'application/json',
                'Content-Length': Buffer.byteLength(payload)
              }
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          const text = buffer.toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, buffer, text, json });
        });
      }
    );
    req.on('error', reject);
    if (payload != null) req.write(payload);
    req.end();
  });
}

function buildMultipart(fields = [], files = []) {
  const boundary = '----mediaHttpTestBoundary';
  const parts = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
        'utf8'
      )
    );
  }
  for (const file of files) {
    const bytes = Buffer.isBuffer(file.bytes) ? file.bytes : Buffer.from(file.bytes || 'placeholder-bytes');
    const headers = `--${boundary}\r\nContent-Disposition: form-data; name="${file.fieldName}"; filename="${file.filename}"\r\nContent-Type: ${file.mimeType}\r\n\r\n`;
    parts.push(Buffer.from(headers, 'utf8'), bytes, Buffer.from('\r\n', 'utf8'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return {
    body: Buffer.concat(parts),
    contentType: `multipart/form-data; boundary=${boundary}`
  };
}

test('applyThaiTextGuard appends the suffix for Thai prompts in auto mode', () => {
  const prompt = 'ภาพภูเขาตอนเช้า';
  const result = applyThaiTextGuard(prompt);
  assert.equal(result.applied, true);
  assert.equal(result.prompt, `${prompt}\n\n${THAI_TEXT_GUARD_SUFFIX}`);
  assert.match(result.prompt, /Thai Text Generation Constraints/);
});

test('applyThaiTextGuard leaves pure English prompts unchanged in auto mode', () => {
  const prompt = 'A simple geometric test pattern on a plain background';
  const result = applyThaiTextGuard(prompt);
  assert.equal(result.applied, false);
  assert.equal(result.prompt, prompt);
});

test('applyThaiTextGuard does not duplicate existing constraints', () => {
  const prompt = `ป้ายร้านค้า\n\n${THAI_TEXT_GUARD_SUFFIX}`;
  assert.equal(applyThaiTextGuard(prompt).applied, false);
  assert.equal(applyThaiTextGuard(prompt).prompt, prompt);
  assert.equal(applyThaiTextGuard(prompt, { thaiTextGuard: true }).applied, false);
});

test('applyThaiTextGuard respects false, off and true overrides', () => {
  const thaiPrompt = 'ภาพทดสอบ';
  const englishPrompt = 'A simple geometric test pattern';
  for (const thaiTextGuard of [false, 'off']) {
    const result = applyThaiTextGuard(thaiPrompt, { thaiTextGuard });
    assert.equal(result.applied, false);
    assert.equal(result.prompt, thaiPrompt);
  }
  const forced = applyThaiTextGuard(englishPrompt, { thaiTextGuard: true });
  assert.equal(forced.applied, true);
  assert.equal(forced.prompt, `${englishPrompt}\n\n${THAI_TEXT_GUARD_SUFFIX}`);
});

test('normalizeImageRequest maps size, platform and validation errors', () => {
  const landscape = normalizeImageRequest({ prompt: 'A simple geometric test pattern', size: '1920x1080' });
  assert.equal(landscape.aspect_ratio, '16:9');
  assert.equal(landscape.resolution, null);

  const big = normalizeImageRequest({ prompt: 'A simple geometric test pattern', size: '2048x2048', platform: 'flow' });
  assert.equal(big.aspect_ratio, '1:1');
  assert.equal(big.resolution, '2K');
  assert.equal(big.model, 'flow/nano-banana-3-2k');

  const portrait = normalizeImageRequest({ prompt: 'A simple geometric test pattern', size: '1080x1920' });
  assert.equal(portrait.aspect_ratio, '9:16');

  const gemini = normalizeImageRequest({
    prompt: 'A simple geometric test pattern',
    platform: 'gemini_web',
    model: 'nano-banana-3-2k'
  });
  assert.equal(gemini.model, 'gemini-web/nano-banana-3');

  assert.throws(() => normalizeImageRequest({}), /prompt is required/);
  assert.throws(() => normalizeImageRequest({ prompt: 'x', n: 11 }), /n must be an integer between 1 and 10/);
});

test('GET /v1/media/models and GET /v1/media/quota return 200 with accurate totals', async (t) => {
  const { ledger } = makeLedger(t);
  seedFree(ledger);
  const { baseUrl } = await startGateway(t, { ledger });

  const models = await request(baseUrl, 'GET', '/v1/media/models');
  assert.equal(models.status, 200);
  assert.equal(models.json.object, 'list');
  assert.ok(models.json.data.some((model) => model.id === 'flow/nano-banana-3'));

  const quota = await request(baseUrl, 'GET', '/v1/media/quota');
  assert.equal(quota.status, 200);
  assert.equal(quota.json.platforms.flow.profiles_ready, 1);
  assert.equal(quota.json.platforms.flow.pools['flow:nb3_1k'].limit, 20);
  assert.equal(quota.json.platforms.flow.pools['flow:nb3_1k'].remaining, 20);
});

test('POST /v1/media/probe calls worker probe, syncs ledger and returns quota', async (t) => {
  const { ledger } = makeLedger(t);
  const worker = makeWorker({
    probe: async () => ({
      results: [{ profile: 'probe1', plan: 'AI Plus', needs_login: false, flow_credits: 250 }]
    })
  });
  const { baseUrl } = await startGateway(t, { ledger, workerClient: worker });

  const res = await request(baseUrl, 'POST', '/v1/media/probe', { profile: 'probe1' });
  assert.equal(res.status, 200);
  assert.equal(res.json.status, 'ok');
  assert.deepEqual(worker.calls.probe, ['probe1']);
  assert.equal(res.json.probe.results[0].profile, 'probe1');
  assert.equal(res.json.quota.profiles.probe1.plan, 'AI_PLUS');
  assert.equal(res.json.quota.profiles.probe1.flow_credits, 250);
  assert.equal(res.json.quota.platforms.flow.pools['flow:nb3_1k'].remaining, 150);
});

test('POST /v1/images/generations guards Thai prompt and returns b64_json with gateway meta', async (t) => {
  const { ledger } = makeLedger(t);
  seedFree(ledger);
  const worker = makeWorker({
    generate: async () => ({ job_id: 'job_b64', data: [{ b64_json: 'placeholder-b64' }] })
  });
  const { baseUrl } = await startGateway(t, { ledger, workerClient: worker });

  const res = await request(baseUrl, 'POST', '/v1/images/generations', {
    prompt: 'ภาพทดสอบ',
    model: 'image-auto'
  });
  assert.equal(res.status, 200);
  assert.equal(typeof res.json.created, 'number');
  assert.deepEqual(res.json.data, [{ b64_json: 'placeholder-b64' }]);

  const sent = worker.calls.generate[0];
  assert.ok(sent.prompt.includes('ภาพทดสอบ'));
  assert.ok(sent.prompt.endsWith(THAI_TEXT_GUARD_SUFFIX));

  const meta = JSON.parse(res.headers['x-gateway-meta']);
  assert.equal(meta.platform, 'flow');
  assert.equal(meta.profile, 'free1');
  assert.equal(meta.model, 'flow/nano-banana-3');
  assert.equal(meta.pool, 'flow:nb3_1k');
  assert.equal(meta.pool_remaining, 19);
  assert.equal(typeof meta.resets_at, 'string');
  assert.equal(meta.thai_text_guard_applied, true);
});

test('response_format url serves generated file bytes and unknown file id returns 404', async (t) => {
  const { ledger, dir } = makeLedger(t);
  seedFree(ledger);
  const filePath = path.join(dir, 'generated.webp');
  const bytes = Buffer.from('placeholder-webp-bytes', 'utf8');
  fs.writeFileSync(filePath, bytes);
  const worker = makeWorker({
    generate: async () => ({ data: [{ path: filePath, mime_type: 'image/webp' }] })
  });
  const { baseUrl } = await startGateway(t, { ledger, workerClient: worker });

  const res = await request(baseUrl, 'POST', '/v1/images/generations', {
    prompt: 'A simple geometric test pattern',
    response_format: 'url'
  });
  assert.equal(res.status, 200);
  const url = res.json.data[0].url;
  assert.ok(url.startsWith(`${baseUrl}/v1/media/files/`));

  const fileRes = await request(baseUrl, 'GET', url);
  assert.equal(fileRes.status, 200);
  assert.equal(fileRes.headers['content-type'], 'image/webp');
  assert.deepEqual(fileRes.buffer, bytes);

  const missing = await request(baseUrl, 'GET', '/v1/media/files/does-not-exist');
  assert.equal(missing.status, 404);
  assert.ok(missing.json && missing.json.error);
});

test('platform flow stays on Flow and returns 429 media_quota_exhausted when exhausted', async (t) => {
  const { ledger } = makeLedger(t);
  ledger.syncProbeResults([{ profile: 'plus1', plan: 'AI Plus', needs_login: false }]);
  ledger.markExhausted({ profile: 'plus1', pool: 'flow:nb3_1k' });
  assert.equal(ledger.getPoolState('plus1', 'gemini:compute_5h').available, true);
  const worker = makeWorker();
  const { baseUrl } = await startGateway(t, { ledger, workerClient: worker });

  const res = await request(baseUrl, 'POST', '/v1/images/generations', {
    prompt: 'A simple geometric test pattern',
    platform: 'flow'
  });
  assert.equal(res.status, 429);
  assert.equal(res.json.error.type, 'media_quota_exhausted');
  assert.equal(res.json.error.code, 'media_quota_exhausted');
  assert.equal(worker.calls.generate.length, 0);
});

test('POST /v1/media/profiles/:profile/login forwards timeout_seconds and returns 202', async (t) => {
  const { ledger } = makeLedger(t);
  const worker = makeWorker({
    login: async (profile, timeoutSec) => ({
      profile,
      status: 'awaiting_manual_login',
      timeout_seconds: timeoutSec
    })
  });
  const { baseUrl } = await startGateway(t, { ledger, workerClient: worker });

  const res = await request(baseUrl, 'POST', '/v1/media/profiles/pending_login/login', {
    timeout_seconds: 42
  });
  assert.equal(res.status, 202);
  assert.deepEqual(worker.calls.login, [{ profile: 'pending_login', timeoutSec: 42 }]);
  assert.equal(res.json.profile, 'pending_login');
  assert.equal(res.json.status, 'awaiting_manual_login');
});

test('--media-login without --timeout sends timeout_sec 300', async (t) => {
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/login') {
        received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ profile: 'testprof', status: 'awaiting_manual_login' }));
      } else {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'not_found' } }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();

  const child = spawn(process.execPath, ['cli.js', '--media-login', 'testprof'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, BRIDGE_MEDIA_WORKER_URL: `http://127.0.0.1:${port}` },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const code = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', resolve);
  });

  assert.equal(code, 0, stderr);
  assert.deepEqual(received, [{ profile: 'testprof', timeout_sec: 300 }]);
});

test('invalid JSON body returns 400 invalid_json and missing prompt returns 400', async (t) => {
  const { ledger } = makeLedger(t);
  seedFree(ledger);
  const worker = makeWorker();
  const { baseUrl } = await startGateway(t, { ledger, workerClient: worker });

  const badJson = await request(baseUrl, 'POST', '/v1/images/generations', '{not json', { raw: true });
  assert.equal(badJson.status, 400);
  assert.equal(badJson.json.error.code, 'invalid_json');

  const missing = await request(baseUrl, 'POST', '/v1/images/generations', { model: 'image-auto' });
  assert.equal(missing.status, 400);
  assert.equal(missing.json.error.type, 'invalid_request_error');
  assert.equal(missing.json.error.code, 'invalid_request_error');
  assert.equal(worker.calls.generate.length, 0);
});

test('POST /v1/images/edits writes temp references, applies Thai guard, returns meta and cleans up', async (t) => {
  const { ledger } = makeLedger(t);
  seedFree(ledger);
  const seenPaths = [];
  const worker = makeWorker({
    generate: async (payload) => {
      assert.equal(payload.reference_images.length, 2);
      for (const filePath of payload.reference_images) {
        assert.ok(fs.existsSync(filePath));
        seenPaths.push(filePath);
      }
      return { job_id: 'job_edit', data: [{ b64_json: 'placeholder-b64' }] };
    }
  });
  const { baseUrl } = await startGateway(t, { ledger, workerClient: worker });
  const { body, contentType } = buildMultipart(
    { prompt: 'ภาพทดสอบ' },
    [
      { fieldName: 'image', filename: 'input.png', mimeType: 'image/png', bytes: 'placeholder-png' },
      {
        fieldName: 'reference_images',
        filename: 'ref.webp',
        mimeType: 'image/webp',
        bytes: 'placeholder-webp'
      }
    ]
  );

  const res = await request(baseUrl, 'POST', '/v1/images/edits', body, { contentType });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.data, [{ b64_json: 'placeholder-b64' }]);

  const sent = worker.calls.generate[0];
  assert.ok(sent.prompt.includes('ภาพทดสอบ'));
  assert.ok(sent.prompt.endsWith(THAI_TEXT_GUARD_SUFFIX));
  assert.equal(seenPaths.length, 2);
  assert.ok(seenPaths.every((filePath) => filePath.includes('media-edit-')));
  assert.ok(seenPaths.every((filePath) => !fs.existsSync(filePath)));
  assert.ok(seenPaths.every((filePath) => !fs.existsSync(path.dirname(filePath))));

  const meta = JSON.parse(res.headers['x-gateway-meta']);
  assert.equal(meta.model, 'flow/nano-banana-3');
  assert.equal(meta.thai_text_guard_applied, true);
});

test('POST /v1/images/edits without an image file returns 400 invalid_request_error', async (t) => {
  const { ledger } = makeLedger(t);
  seedFree(ledger);
  const worker = makeWorker();
  const { baseUrl } = await startGateway(t, { ledger, workerClient: worker });
  const { body, contentType } = buildMultipart(
    { prompt: 'A simple geometric test pattern' },
    [
      {
        fieldName: 'reference_images',
        filename: 'ref.png',
        mimeType: 'image/png',
        bytes: 'placeholder-png'
      }
    ]
  );

  const res = await request(baseUrl, 'POST', '/v1/images/edits', body, { contentType });
  assert.equal(res.status, 400);
  assert.equal(res.json.error.code, 'invalid_request_error');
  assert.equal(res.json.error.message, 'image file is required');
  assert.equal(worker.calls.generate.length, 0);
});

test('POST /v1/images/edits rejects unsupported image MIME types', async (t) => {
  const { ledger } = makeLedger(t);
  seedFree(ledger);
  const worker = makeWorker();
  const { baseUrl } = await startGateway(t, { ledger, workerClient: worker });
  const { body, contentType } = buildMultipart(
    { prompt: 'A simple geometric test pattern' },
    [
      {
        fieldName: 'image',
        filename: 'note.txt',
        mimeType: 'text/plain',
        bytes: 'placeholder-text'
      }
    ]
  );

  const res = await request(baseUrl, 'POST', '/v1/images/edits', body, { contentType });
  assert.equal(res.status, 400);
  assert.equal(res.json.error.code, 'invalid_image_type');
  assert.equal(worker.calls.generate.length, 0);
});

test('POST /v1/images/edits rejects more than 14 reference images for nano-banana-3', async (t) => {
  const { ledger } = makeLedger(t);
  seedFree(ledger);
  const worker = makeWorker();
  const { baseUrl } = await startGateway(t, { ledger, workerClient: worker });
  const files = [
    { fieldName: 'image', filename: 'input.png', mimeType: 'image/png', bytes: 'placeholder-png' }
  ];
  for (let i = 0; i < 14; i += 1) {
    files.push({
      fieldName: 'reference_images',
      filename: `ref${i}.png`,
      mimeType: 'image/png',
      bytes: 'placeholder-png'
    });
  }
  const { body, contentType } = buildMultipart(
    { prompt: 'A simple geometric test pattern', model: 'nano-banana-3' },
    files
  );

  const res = await request(baseUrl, 'POST', '/v1/images/edits', body, { contentType });
  assert.equal(res.status, 400);
  assert.equal(res.json.error.code, 'too_many_reference_images');
  assert.equal(worker.calls.generate.length, 0);
});

test('GET /v1/media/models and /v1/media/quota expose Antigravity', async (t) => {
  const { ledger } = makeLedger(t);
  seedFree(ledger);
  ledger.syncProbeResults({
    antigravity: { platform: 'antigravity', status: 'available', remaining_fraction: 0.74, remaining_pct: 74 }
  });
  const { baseUrl } = await startGateway(t, { ledger });

  const models = await request(baseUrl, 'GET', '/v1/media/models');
  assert.equal(models.status, 200);
  const agModel = models.json.data.find((model) => model.id === 'antigravity/nano-banana-pro');
  assert.ok(agModel);
  assert.equal(agModel.platform, 'antigravity');
  assert.deepEqual(agModel.resolutions, ['1K']);
  assert.equal(agModel.remaining_capacity.remaining_pct, 74);
  assert.equal(agModel.remaining_capacity.eligible, true);
  assert.equal(agModel.remaining_capacity.min_threshold_pct, 25);

  const quota = await request(baseUrl, 'GET', '/v1/media/quota');
  assert.equal(quota.status, 200);
  assert.equal(quota.json.platforms.antigravity.status, 'available');
  assert.equal(quota.json.platforms.antigravity.eligible, true);
  assert.equal(quota.json.platforms.antigravity.remaining_pct, 74);
});

test('POST /v1/images/generations with platform antigravity routes to antigravity/nano-banana-pro', async (t) => {
  const { ledger } = makeLedger(t);
  seedFree(ledger);
  const resetsAt = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
  ledger.syncProbeResults({
    antigravity: {
      platform: 'antigravity',
      status: 'available',
      remaining_fraction: 0.74,
      remaining_pct: 74,
      resets_at: resetsAt
    }
  });
  const worker = makeWorker({
    generate: async () => ({ job_id: 'job_ag', data: [{ b64_json: 'placeholder-b64' }] })
  });
  const { baseUrl } = await startGateway(t, { ledger, workerClient: worker });

  const res = await request(baseUrl, 'POST', '/v1/images/generations', {
    prompt: 'A simple geometric test pattern',
    platform: 'antigravity'
  });
  assert.equal(res.status, 200);
  const sent = worker.calls.generate[0];
  assert.equal(sent.platform, 'antigravity');
  assert.equal(sent.profile, 'antigravity');
  assert.equal(sent.model, 'antigravity/nano-banana-pro');
  assert.equal(sent.resolution, '1K');

  const meta = JSON.parse(res.headers['x-gateway-meta']);
  assert.equal(meta.platform, 'antigravity');
  assert.equal(meta.pool, 'antigravity:weekly');
  assert.equal(meta.model, 'antigravity/nano-banana-pro');
  assert.equal(meta.pool_remaining, 74);
  assert.equal(meta.resets_at, resetsAt);
});

async function waitForVideoStatus(baseUrl, id) {
  let last = null;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    last = await request(baseUrl, 'GET', `/v1/videos/${id}`);
    if (last.json && ['completed', 'failed', 'blocked_paid_action'].includes(last.json.status)) {
      return last;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return last;
}

test('POST /v1/videos/generations returns 202 and completes with video file and gateway meta', async (t) => {
  const { ledger, dir } = makeLedger(t);
  seedFree(ledger);
  const poolBefore = {
    nb3_1k: ledger.getPoolState('free1', 'flow:nb3_1k'),
    nb3_2k: ledger.getPoolState('free1', 'flow:nb3_2k'),
    nb2_shared: ledger.getPoolState('free1', 'flow:nb2_shared')
  };
  const filePath = path.join(dir, 'generated.mp4');
  const bytes = Buffer.from('placeholder-mp4-bytes', 'utf8');
  fs.writeFileSync(filePath, bytes);
  const worker = makeWorker({
    generateVideo: async () => ({
      job_id: 'vid_job',
      video: { path: filePath, mime_type: 'video/mp4' }
    })
  });
  const { baseUrl } = await startGateway(t, { ledger, workerClient: worker });

  const res = await request(baseUrl, 'POST', '/v1/videos/generations', {
    prompt: 'A simple geometric test pattern'
  });
  assert.equal(res.status, 202);
  assert.match(res.json.id, /^vid_[0-9a-f]{16}$/);
  assert.equal(res.json.object, 'video.generation');
  assert.equal(res.json.status, 'queued');
  assert.equal(res.json.model, 'flow/omni-flash-1.2');
  assert.equal(res.json.estimated_credits, 15);
  assert.equal(typeof res.json.created, 'number');

  const statusRes = await waitForVideoStatus(baseUrl, res.json.id);
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.json.status, 'completed');
  assert.ok(statusRes.json.video_url.startsWith(`${baseUrl}/v1/media/files/`));
  assert.equal(statusRes.json.gateway_meta.platform, 'flow');
  assert.equal(statusRes.json.gateway_meta.profile, 'free1');
  assert.equal(statusRes.json.gateway_meta.model, 'flow/omni-flash-1.2');
  assert.equal(statusRes.json.gateway_meta.credits_spent, 15);
  assert.equal(statusRes.json.gateway_meta.credits_remaining, 35);

  const fileRes = await request(baseUrl, 'GET', statusRes.json.video_url);
  assert.equal(fileRes.status, 200);
  assert.equal(fileRes.headers['content-type'], 'video/mp4');
  assert.deepEqual(fileRes.buffer, bytes);

  assert.equal(ledger.getQuotaSummary().profiles.free1.flow_credits, 35);
  assert.deepEqual(ledger.getPoolState('free1', 'flow:nb3_1k'), poolBefore.nb3_1k);
  assert.deepEqual(ledger.getPoolState('free1', 'flow:nb3_2k'), poolBefore.nb3_2k);
  assert.deepEqual(ledger.getPoolState('free1', 'flow:nb2_shared'), poolBefore.nb2_shared);
});

test('POST /v1/videos/generations returns 429 when video credits are exhausted', async (t) => {
  const { ledger } = makeLedger(t);
  ledger.syncProbeResults([
    {
      profile: 'free1',
      plan: 'Free',
      needs_login: false,
      flow_credits: 10
    }
  ]);
  const worker = makeWorker();
  const { baseUrl } = await startGateway(t, { ledger, workerClient: worker });

  const res = await request(baseUrl, 'POST', '/v1/videos/generations', {
    prompt: 'A simple geometric test pattern'
  });
  assert.equal(res.status, 429);
  assert.equal(res.json.error.type, 'media_quota_exhausted');
  assert.equal(res.json.error.code, 'media_quota_exhausted');
  assert.equal(worker.calls.generateVideo.length, 0);
});

test('POST /v1/videos/generations marks blocked_paid_action without deducting credits', async (t) => {
  const { ledger } = makeLedger(t);
  seedFree(ledger);
  const worker = makeWorker({
    generateVideo: async () => {
      const err = new Error('blocked paid action');
      err.status = 403;
      err.code = 'blocked_paid_action';
      throw err;
    }
  });
  const { baseUrl } = await startGateway(t, { ledger, workerClient: worker });

  const res = await request(baseUrl, 'POST', '/v1/videos/generations', {
    prompt: 'A simple geometric test pattern'
  });
  assert.equal(res.status, 202);

  const statusRes = await waitForVideoStatus(baseUrl, res.json.id);
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.json.status, 'blocked_paid_action');
  assert.equal(statusRes.json.error.code, 'blocked_paid_action');
  assert.equal(ledger.getQuotaSummary().profiles.free1.flow_credits, 50);
});

test('video jobs and their files survive a gateway restart', async (t) => {
  const { ledger, dir } = makeLedger(t);
  seedFree(ledger);
  const filePath = path.join(dir, 'clip.mp4');
  fs.writeFileSync(filePath, 'clip-bytes');
  const outcomes = [
    async () => ({ video: { path: filePath, mime_type: 'video/mp4', duration: 8 } }),
    async () => {
      const err = new Error('not downloaded');
      Object.assign(err, { status: 502, code: 'download_failed', details: { project_url: 'https://flow.example/p' } });
      throw err;
    },
    () => new Promise(() => {}) // still being made when the gateway stops
  ];
  const worker = makeWorker({ generateVideo: () => outcomes.shift()() });
  const before = await startGateway(t, { ledger, workerClient: worker });
  const ids = [];
  for (let i = 0; i < 4; i += 1) {
    const res = await request(before.baseUrl, 'POST', '/v1/videos/generations', {
      prompt: 'A simple geometric test pattern',
      resolution: '360p'
    });
    ids.push(res.json.id);
    if (i < 2) await waitForVideoStatus(before.baseUrl, res.json.id);
  }
  // One at a time: the fourth job waits for the third and must not look like it is being made.
  const waiting = await Promise.all(
    ids.slice(2).map(async (id) => (await request(before.baseUrl, 'GET', `/v1/videos/${id}`)).json.status)
  );
  assert.deepEqual(waiting, ['generating', 'queued']);
  assert.equal(worker.calls.generateVideo.length, 3);

  const after = await startGateway(t, { ledger, workerClient: worker });
  const [done, lost, cut] = await Promise.all(
    ids.map(async (id) => (await request(after.baseUrl, 'GET', `/v1/videos/${id}`)).json)
  );
  assert.deepEqual([done.status, done.duration], ['completed', 8]);
  const file = await request(after.baseUrl, 'GET', new URL(done.video_url).pathname);
  assert.equal(file.buffer.toString(), 'clip-bytes');
  assert.deepEqual([lost.error.code, lost.error.project_url], ['download_failed', 'https://flow.example/p']);
  assert.deepEqual([cut.status, cut.error.code], ['failed', 'gateway_restarted']);
});

test('a probe waits for the running Flow job, and a queued image whose caller left is never made', async (t) => {
  const { ledger } = makeLedger(t);
  seedFree(ledger);
  let finishFirst;
  const firstDone = new Promise((resolve) => (finishFirst = resolve));
  const worker = makeWorker({
    generate: async () => {
      await firstDone;
      return { data: [{ b64_json: 'x' }] };
    }
  });
  const { baseUrl } = await startGateway(t, { ledger, workerClient: worker });
  const image = { model: 'flow/nano-banana-3', prompt: 'A simple geometric test pattern' };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

  const first = request(baseUrl, 'POST', '/v1/images/generations', image);
  await settle();
  const leaving = http.request(`${baseUrl}/v1/images/generations`, { method: 'POST' });
  leaving.on('error', () => {});
  leaving.end(JSON.stringify(image));
  await settle();
  leaving.destroy();
  const probe = request(baseUrl, 'POST', '/v1/media/probe', {});
  await settle();
  const whileBusy = [worker.calls.generate.length, worker.calls.probe.length];
  finishFirst(); // before any assert, so that a failure does not leave the server open

  assert.equal((await first).status, 200);
  assert.equal((await probe).status, 200);
  assert.deepEqual(whileBusy, [1, 0]);
  assert.deepEqual([worker.calls.generate.length, worker.calls.probe.length], [1, 1]);
});

test('GET /v1/videos/unknown returns 404 not_found', async (t) => {
  const { ledger } = makeLedger(t);
  const { baseUrl } = await startGateway(t, { ledger });

  const res = await request(baseUrl, 'GET', '/v1/videos/unknown');
  assert.equal(res.status, 404);
  assert.equal(res.json.error.code, 'not_found');
  assert.equal(res.json.error.message, 'Video job not found');
});
