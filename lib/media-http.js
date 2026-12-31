'use strict';

/**
 * Media Gateway HTTP routes (Phase 1C).
 *
 * Serves the OpenAI-compatible image generation endpoint plus the local
 * media catalog, quota, probe, login and generated-file routes.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { MediaGatewayError } = require('./media-router');

const THAI_TEXT_GUARD_SUFFIX =
  'Thai Text Generation Constraints: Render all Thai text exactly as written with 100% accurate spelling, vowels (สระ), and tone marks (วรรณยุกต์). No missing, extra, floating, or distorted Thai characters, and no invented words. Use a clean, modern, highly legible Thai sans-serif font.';

const MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_FILES = 200;
const MAX_VIDEO_JOBS = 200;
const MAX_EDIT_BODY_BYTES = 50 * 1024 * 1024;
const MAX_EDIT_FILE_BYTES = 20 * 1024 * 1024;
const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);

function maxReferenceImagesForModel(model) {
  return /nano-banana-2/i.test(String(model || '')) ? 10 : 14;
}

function parseMultipartForm(buffer, boundary) {
  const cleanBoundary = String(boundary || '').replace(/^"|"$/g, '');
  const delimiter = Buffer.from(`--${cleanBoundary}`);
  const fields = {};
  const files = [];
  let start = buffer.indexOf(delimiter);
  if (start === -1) return { fields, files };
  start += delimiter.length;
  while (start < buffer.length) {
    if (buffer[start] === 0x2d && buffer[start + 1] === 0x2d) break; // closing "--"
    if (buffer[start] === 0x0d && buffer[start + 1] === 0x0a) start += 2;
    let next = buffer.indexOf(delimiter, start);
    if (next === -1) next = buffer.length;
    let end = next;
    if (end >= 2 && buffer[end - 2] === 0x0d && buffer[end - 1] === 0x0a) end -= 2;
    const part = buffer.subarray(start, end);
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd !== -1) {
      const headerText = part.subarray(0, headerEnd).toString('utf8');
      const payload = part.subarray(headerEnd + 4);
      const headerLines = headerText.split('\r\n');
      let disposition = '';
      let contentType = '';
      for (const line of headerLines) {
        const idx = line.indexOf(':');
        if (idx === -1) continue;
        const key = line.slice(0, idx).trim().toLowerCase();
        const value = line.slice(idx + 1).trim();
        if (key === 'content-disposition') disposition = value;
        else if (key === 'content-type') contentType = value;
      }
      const nameMatch = /(?:^|;)\s*name\s*=\s*(?:"([^"]*)"|([^;\s]+))/i.exec(disposition);
      const filenameMatch = /(?:^|;)\s*filename\s*=\s*(?:"([^"]*)"|([^;\s]+))/i.exec(disposition);
      const fieldName = nameMatch ? (nameMatch[1] ?? nameMatch[2]) : '';
      const filename = filenameMatch ? (filenameMatch[1] ?? filenameMatch[2]) : null;
      if (fieldName) {
        if (filename != null) {
          let mimeType = contentType.split(';')[0].trim().toLowerCase();
          if (!mimeType) {
            const ext = path.extname(filename).toLowerCase();
            if (ext === '.png') mimeType = 'image/png';
            else if (ext === '.jpg' || ext === '.jpeg') mimeType = 'image/jpeg';
            else if (ext === '.webp') mimeType = 'image/webp';
          }
          files.push({ fieldName, filename, mimeType, buffer: Buffer.from(payload) });
        } else {
          fields[fieldName] = Buffer.from(payload).toString('utf8');
        }
      }
    }
    start = next + delimiter.length;
  }
  return { fields, files };
}

function applyThaiTextGuard(prompt, { thaiTextGuard = 'auto' } = {}) {
  const mode = String(thaiTextGuard).toLowerCase();
  if (thaiTextGuard === false || mode === 'off') {
    return { prompt, applied: false };
  }
  if (/thai text generation constraints/i.test(prompt)) {
    return { prompt, applied: false };
  }
  if (thaiTextGuard === true || mode === 'on' || (mode === 'auto' && /[\u0E00-\u0E7F]/.test(prompt))) {
    return { prompt: prompt.trimEnd() + '\n\n' + THAI_TEXT_GUARD_SUFFIX, applied: true };
  }
  return { prompt, applied: false };
}

function normalizeImageRequest(body) {
  const input = body && typeof body === 'object' ? body : {};
  if (typeof input.prompt !== 'string' || input.prompt.trim() === '') {
    throw new MediaGatewayError('prompt is required', { status: 400, code: 'invalid_request_error' });
  }

  const modelInput = input.model == null || input.model === '' ? 'image-auto' : String(input.model);
  let model = modelInput;

  const n = input.n === undefined || input.n === null ? 1 : input.n;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 10) {
    throw new MediaGatewayError('n must be an integer between 1 and 10', {
      status: 400,
      code: 'invalid_request_error'
    });
  }

  const responseFormat =
    input.response_format === undefined || input.response_format === null || input.response_format === ''
      ? 'b64_json'
      : String(input.response_format);
  if (responseFormat !== 'b64_json' && responseFormat !== 'url') {
    throw new MediaGatewayError('response_format must be b64_json or url', {
      status: 400,
      code: 'invalid_request_error'
    });
  }

  let platform = null;
  if (input.platform !== undefined && input.platform !== null && input.platform !== '') {
    platform = String(input.platform);
    if (platform !== 'flow' && platform !== 'gemini_web' && platform !== 'antigravity') {
      throw new MediaGatewayError('platform must be flow, gemini_web, or antigravity', {
        status: 400,
        code: 'invalid_request_error'
      });
    }
  }

  const size = input.size == null || input.size === '' ? null : String(input.size);
  let aspectRatio =
    input.aspect_ratio == null || input.aspect_ratio === '' ? null : String(input.aspect_ratio);
  let resolution =
    input.resolution == null || input.resolution === '' ? null : String(input.resolution).toUpperCase();

  if (size) {
    const match = /^(\d+)\s*x\s*(\d+)$/i.exec(size.trim());
    if (match) {
      const width = Number(match[1]);
      const height = Number(match[2]);
      if (width > 0 && height > 0) {
        if (!aspectRatio) {
          if (width === height) aspectRatio = '1:1';
          else if (width > height) aspectRatio = '16:9';
          else aspectRatio = '9:16';
        }
        if (!resolution && Math.max(width, height) >= 2048) resolution = '2K';
      }
    }
  }

  if (platform && !model.startsWith('flow/') && !model.startsWith('gemini-web/') && !model.startsWith('antigravity/')) {
    if (platform === 'flow') {
      if (model === 'image-auto' || model === 'nano-banana-3') {
        model = resolution === '2K' ? 'flow/nano-banana-3-2k' : 'flow/nano-banana-3';
      } else if (model === 'nano-banana-3-2k') {
        model = 'flow/nano-banana-3-2k';
      } else if (model === 'nano-banana-2.1') {
        model = 'flow/nano-banana-2.1';
      } else if (model === 'nano-banana-2-lite') {
        model = 'flow/nano-banana-2-lite';
      }
    } else if (platform === 'gemini_web') {
      if (model === 'image-auto' || model === 'nano-banana-3' || model === 'nano-banana-3-2k') {
        model = 'gemini-web/nano-banana-3';
      }
    } else if (platform === 'antigravity') {
      if (model === 'image-auto' || model === 'nano-banana-3' || model === 'nano-banana-pro') {
        model = 'antigravity/nano-banana-pro';
      }
    }
  }

  const thaiTextGuard =
    input.thai_text_guard === undefined || input.thai_text_guard === null ? 'auto' : input.thai_text_guard;
  const guard = applyThaiTextGuard(input.prompt, { thaiTextGuard });

  return {
    prompt: guard.prompt,
    model,
    n,
    size,
    aspect_ratio: aspectRatio,
    resolution,
    response_format: responseFormat,
    reference_images: Array.isArray(input.reference_images) ? input.reference_images : [],
    profile: input.profile == null || input.profile === '' ? null : String(input.profile),
    platform,
    thai_text_guard: thaiTextGuard,
    thaiTextGuardApplied: guard.applied
  };
}

function normalizeVideoRequest(body) {
  if (!body || typeof body !== 'object' || typeof body.prompt !== 'string' || body.prompt.trim() === '') {
    throw new MediaGatewayError('prompt is required', { status: 400, code: 'invalid_request_error' });
  }
  const model = body.model == null || body.model === '' ? 'flow/omni-flash-1.2' : String(body.model);
  const aspect_ratio =
    body.aspect_ratio == null || body.aspect_ratio === '' ? '16:9' : String(body.aspect_ratio);
  const resolution = body.resolution == null || body.resolution === '' ? '720p' : String(body.resolution);
  const duration =
    body.duration === undefined || body.duration === null
      ? model === 'flow/veo-3.1-lite'
        ? 4
        : 5
      : Number(body.duration);
  if (!Number.isInteger(duration)) {
    throw new MediaGatewayError('duration must be an integer', {
      status: 400,
      code: 'invalid_request_error'
    });
  }
  const profile =
    body.profile == null || String(body.profile).trim() === '' ? null : String(body.profile).trim();
  const reference_images = Array.isArray(body.reference_images)
    ? body.reference_images.map((value) => String(value))
    : [];
  return {
    model,
    prompt: body.prompt.trim(),
    aspect_ratio,
    resolution,
    duration,
    profile,
    reference_images
  };
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(new MediaGatewayError('Request body too large', { status: 413, code: 'request_too_large' }));
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch (err) {
        reject(new MediaGatewayError(`Invalid JSON body: ${err.message}`, { status: 400, code: 'invalid_json' }));
      }
    });
    req.on('error', reject);
  });
}

function readRawBody(req, maxBytes = MAX_EDIT_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(new MediaGatewayError('Request body too large', { status: 413, code: 'payload_too_large' }));
        return;
      }
      resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(payload));
}

function sendError(res, err) {
  if (res.writableEnded) return;
  const isMediaError =
    err instanceof MediaGatewayError ||
    (err && typeof err.status === 'number' && Number.isFinite(err.status));
  let status;
  let code;
  let message;
  let details = null;
  if (isMediaError) {
    status = Number(err.status) || 500;
    code = err.code || 'media_error';
    message = err.message || code;
    details = err.details;
  } else {
    status = 500;
    code = 'internal_error';
    message = (err && err.message) || 'Internal server error';
  }
  const error = { type: code, code, message };
  if (details) error.details = details;
  if (res.headersSent) {
    res.end();
    return;
  }
  sendJson(res, status, { error });
}

function createMediaHttpHandler({ ledger, router, workerClient, getBaseUrl } = {}) {
  const files = new Map();
  const videoJobs = new Map();
  const videoJobsPath =
    ledger && ledger.filePath ? path.join(path.dirname(ledger.filePath), 'media-video-jobs.json') : null;
  loadVideoJobs();

  function loadVideoJobs() {
    let saved;
    try {
      saved = JSON.parse(fs.readFileSync(videoJobsPath, 'utf8'));
    } catch {
      return; // first run, or nothing readable to restore
    }
    for (const [id, entry] of saved.files || []) files.set(id, entry);
    for (const job of saved.jobs || []) {
      if (job.status === 'queued' || job.status === 'generating') {
        job.status = 'failed';
        job.error = {
          type: 'gateway_restarted',
          code: 'gateway_restarted',
          message:
            'The gateway restarted while this clip was being made. It may exist in Flow; look there before sending it again.'
        };
      }
      videoJobs.set(job.id, job);
    }
  }

  function saveVideoJobs() {
    if (!videoJobsPath) return;
    const jobs = [...videoJobs.values()];
    const fileIds = new Set(jobs.map((job) => String(job.video_url || '').split('/').pop()));
    const tmp = `${videoJobsPath}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(videoJobsPath), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify({ jobs, files: [...files].filter(([id]) => fileIds.has(id)) }));
      fs.renameSync(tmp, videoJobsPath);
    } catch (err) {
      // A full disk must not lose a clip that is already being made.
      console.error(`[Media] cannot save video jobs: ${err.message}`);
    }
  }

  function resolveBaseUrl(req) {
    let baseUrl = typeof getBaseUrl === 'function' ? getBaseUrl(req) : null;
    if (!baseUrl) baseUrl = `http://${req.headers.host || '127.0.0.1:8765'}`;
    return String(baseUrl).replace(/\/+$/, '');
  }

  function registerFile(filePath, mimeType) {
    const id = crypto.randomBytes(12).toString('hex');
    files.set(id, { filePath, mimeType: mimeType || 'application/octet-stream' });
    while (files.size > MAX_FILES) {
      const oldest = files.keys().next().value;
      files.delete(oldest);
    }
    return id;
  }

  async function handleModels(req, res) {
    sendJson(res, 200, ledger.getModelsCatalog());
  }

  async function handleQuota(req, res) {
    sendJson(res, 200, ledger.getQuotaSummary());
  }

  async function handleProbe(req, res) {
    const body = await readJsonBody(req);
    const profile =
      body.profile !== undefined && body.profile !== null && body.profile !== ''
        ? String(body.profile)
        : undefined;
    // A probe opens Flow too, so it waits its turn.
    const probeResult = await router.runFlow(() => workerClient.probe(profile));
    ledger.syncProbeResults(probeResult);
    sendJson(res, 200, { status: 'ok', probe: probeResult, quota: ledger.getQuotaSummary() });
  }

  async function handleLogin(req, res, rawProfile) {
    const profile = decodeURIComponent(rawProfile);
    const body = await readJsonBody(req);
    const timeoutSeconds =
      body.timeout_seconds === undefined || body.timeout_seconds === null
        ? 300
        : Number(body.timeout_seconds);
    if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
      throw new MediaGatewayError('timeout_seconds must be a positive number', {
        status: 400,
        code: 'invalid_request_error'
      });
    }
    const result = await workerClient.login(profile, timeoutSeconds);
    sendJson(res, 202, result);
  }

  async function respondWithGeneratedImages(req, res, normalized) {
    const result = await router.generate(normalized, undefined, () => {
      // It may have waited long enough for the caller to give up: no quota for a picture nobody gets.
      if (res.destroyed) throw new MediaGatewayError('Client left the queue', { status: 499, code: 'client_closed' });
    });
    const routing = (result && result.routing) || {};
    const poolState =
      routing.profile && routing.pool ? ledger.getPoolState(routing.profile, routing.pool) : null;
    let poolRemaining = poolState ? poolState.remaining : null;
    let resetsAt = poolState ? poolState.resets_at : null;
    if (routing.platform === 'antigravity') {
      const ag = ledger.getAntigravityState();
      poolRemaining = ag.remaining_pct;
      resetsAt = ag.resets_at;
    }
    const meta = {
      platform: routing.platform ?? null,
      profile: routing.profile ?? null,
      model: routing.model ?? null,
      pool: routing.pool ?? null,
      pool_remaining: poolRemaining,
      resets_at: resetsAt,
      thai_text_guard_applied: Boolean(normalized.thaiTextGuardApplied)
    };

    const rawItems = Array.isArray(result && result.images)
      ? result.images
      : Array.isArray(result && result.results)
        ? result.results
        : Array.isArray(result && result.data)
          ? result.data
          : [];

    let data;
    if (normalized.response_format === 'url') {
      const baseUrl = resolveBaseUrl(req);
      data = rawItems.map((img) => {
        const id = registerFile(img && img.path, img && img.mime_type);
        return { url: `${baseUrl}/v1/media/files/${id}` };
      });
    } else {
      data = rawItems.map((img) => ({ b64_json: img && img.b64_json }));
    }

    sendJson(
      res,
      200,
      { created: Math.floor(Date.now() / 1000), data },
      { 'x-gateway-meta': JSON.stringify(meta) }
    );
  }

  async function handleGenerate(req, res) {
    const body = await readJsonBody(req);
    const normalized = normalizeImageRequest(body);
    await respondWithGeneratedImages(req, res, normalized);
  }

  async function handleVideoGenerate(req, res) {
    const body = await readJsonBody(req);
    const normalized = normalizeVideoRequest(body);
    const candidates = router.planVideoCandidates(normalized);
    if (!candidates.length) {
      throw new MediaGatewayError(
        'All eligible Flow video credit pools are exhausted; paid overage is disabled',
        { status: 429, code: 'media_quota_exhausted' }
      );
    }
    const job = {
      id: `vid_${crypto.randomBytes(8).toString('hex')}`,
      object: 'video.generation',
      status: 'queued',
      model: normalized.model,
      created: Math.floor(Date.now() / 1000),
      estimated_credits: candidates[0].estimated_credits
    };
    videoJobs.set(job.id, job);
    while (videoJobs.size > MAX_VIDEO_JOBS) {
      const oldest = videoJobs.keys().next().value;
      videoJobs.delete(oldest);
    }
    const baseUrl = resolveBaseUrl(req);
    (async () => {
      saveVideoJobs();
      try {
        const result = await router.generateVideo(normalized, undefined, () => {
          job.status = 'generating';
          saveVideoJobs();
        });
        const videoPath =
          (result && result.video && result.video.path) || (result && result.path) || null;
        const mimeType = (result && result.video && result.video.mime_type) || 'video/mp4';
        if (videoPath) {
          const fileId = registerFile(videoPath, mimeType);
          job.video_url = `${baseUrl}/v1/media/files/${fileId}`;
        }
        if (result && result.video && result.video.duration) job.duration = result.video.duration;
        const routing = (result && result.routing) || {};
        job.status = 'completed';
        job.gateway_meta = {
          platform: routing.platform || 'flow',
          profile: routing.profile || null,
          model: routing.model || normalized.model,
          credits_spent: routing.credits_spent ?? job.estimated_credits,
          credits_remaining: routing.credits_remaining ?? null
        };
      } catch (err) {
        job.status =
          err && (err.status === 403 || err.code === 'blocked_paid_action')
            ? 'blocked_paid_action'
            : 'failed';
        job.error = {
          type: (err && err.code) || 'video_error',
          code: (err && err.code) || 'video_error',
          message: (err && err.message) || 'Video generation failed'
        };
        const projectUrl = err && err.details && err.details.project_url;
        if (projectUrl) job.error.project_url = projectUrl;
      }
      saveVideoJobs();
    })();
    sendJson(res, 202, {
      id: job.id,
      object: job.object,
      status: 'queued',
      model: job.model,
      created: job.created,
      estimated_credits: job.estimated_credits
    });
  }

  function handleVideoStatus(req, res, rawId) {
    const id = decodeURIComponent(rawId);
    const job = videoJobs.get(id);
    if (!job) {
      throw new MediaGatewayError('Video job not found', { status: 404, code: 'not_found' });
    }
    sendJson(res, 200, job);
  }

  async function handleEdit(req, res) {
    const contentType = String(req.headers['content-type'] || '');
    if (!contentType.toLowerCase().includes('multipart/form-data')) {
      throw new MediaGatewayError('Content-Type must be multipart/form-data', {
        status: 400,
        code: 'invalid_request_error'
      });
    }
    const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
    const boundary = boundaryMatch ? (boundaryMatch[1] || boundaryMatch[2] || '').trim() : '';
    if (!boundary) {
      throw new MediaGatewayError('multipart boundary is required', {
        status: 400,
        code: 'invalid_request_error'
      });
    }
    const buffer = await readRawBody(req, MAX_EDIT_BODY_BYTES);
    const { fields, files } = parseMultipartForm(buffer, boundary);
    const primaryImages = files.filter((file) => file.fieldName === 'image');
    if (primaryImages.length === 0) {
      throw new MediaGatewayError('image file is required', {
        status: 400,
        code: 'invalid_request_error'
      });
    }
    const extraRefs = files.filter(
      (file) => file.fieldName === 'reference_images' || file.fieldName === 'reference_images[]'
    );
    const allFiles = [...primaryImages, ...extraRefs];
    for (const file of allFiles) {
      let mime = String(file.mimeType || '').trim().toLowerCase();
      if (mime === 'image/jpg') mime = 'image/jpeg';
      if (!ALLOWED_IMAGE_MIMES.has(mime)) {
        throw new MediaGatewayError(`Unsupported image type: ${file.mimeType || 'unknown'}`, {
          status: 400,
          code: 'invalid_image_type'
        });
      }
      if (!file.buffer || file.buffer.length === 0 || file.buffer.length > MAX_EDIT_FILE_BYTES) {
        throw new MediaGatewayError('Image file size is invalid', {
          status: 400,
          code: 'invalid_image_size'
        });
      }
      file.mimeType = mime;
    }
    const model = fields.model || 'nano-banana-3';
    if (allFiles.length > maxReferenceImagesForModel(model)) {
      throw new MediaGatewayError('Too many reference images', {
        status: 400,
        code: 'too_many_reference_images'
      });
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-edit-'));
    const extByMime = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
    const referencePaths = [];
    try {
      allFiles.forEach((file, index) => {
        const name = `ref_${String(index + 1).padStart(2, '0')}.${extByMime[file.mimeType] || 'png'}`;
        const filePath = path.join(tmpDir, name);
        fs.writeFileSync(filePath, file.buffer);
        referencePaths.push(filePath);
      });
      const body = { ...fields, model, reference_images: referencePaths };
      if (fields.n !== undefined && fields.n !== '') body.n = Number(fields.n);
      if (fields.thai_text_guard !== undefined) {
        if (fields.thai_text_guard === 'true') body.thai_text_guard = true;
        else if (fields.thai_text_guard === 'false') body.thai_text_guard = false;
      }
      const normalized = normalizeImageRequest(body);
      await respondWithGeneratedImages(req, res, normalized);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  function handleFile(req, res, rawId) {
    const id = decodeURIComponent(rawId);
    const entry = files.get(id);
    let stat = null;
    if (entry && entry.filePath) {
      try {
        stat = fs.statSync(entry.filePath);
      } catch {
        stat = null;
      }
    }
    if (!entry || !stat || !stat.isFile()) {
      throw new MediaGatewayError('File not found', { status: 404, code: 'not_found' });
    }
    const stream = fs.createReadStream(entry.filePath);
    stream.on('error', (err) => {
      if (!res.headersSent) sendError(res, err);
      else res.destroy();
    });
    stream.on('open', () => {
      res.writeHead(200, {
        'Content-Type': entry.mimeType,
        'Content-Length': stat.size
      });
      stream.pipe(res);
    });
  }

  function handle(req, res, pathname) {
    const method = req.method || 'GET';
    const run = (fn) => {
      Promise.resolve()
        .then(fn)
        .catch((err) => sendError(res, err));
      return true;
    };

    if (method === 'GET' && pathname === '/v1/media/models') {
      return run(() => handleModels(req, res));
    }
    if (method === 'GET' && pathname === '/v1/media/quota') {
      return run(() => handleQuota(req, res));
    }
    if (method === 'POST' && pathname === '/v1/media/probe') {
      return run(() => handleProbe(req, res));
    }
    if (method === 'POST') {
      const loginMatch = /^\/v1\/media\/profiles\/([^/]+)\/login$/.exec(pathname);
      if (loginMatch) return run(() => handleLogin(req, res, loginMatch[1]));
      if (pathname === '/v1/images/generations') {
        return run(() => handleGenerate(req, res));
      }
      if (pathname === '/v1/images/edits') {
        return run(() => handleEdit(req, res));
      }
      if (pathname === '/v1/videos/generations') {
        return run(() => handleVideoGenerate(req, res));
      }
    }
    if (method === 'GET') {
      const fileMatch = /^\/v1\/media\/files\/([^/]+)$/.exec(pathname);
      if (fileMatch) return run(() => handleFile(req, res, fileMatch[1]));
      const videoMatch = /^\/v1\/videos\/([^/]+)$/.exec(pathname);
      if (videoMatch) return run(() => handleVideoStatus(req, res, videoMatch[1]));
    }
    return false;
  }

  return { handle };
}

module.exports = {
  THAI_TEXT_GUARD_SUFFIX,
  applyThaiTextGuard,
  normalizeImageRequest,
  normalizeVideoRequest,
  parseMultipartForm,
  maxReferenceImagesForModel,
  createMediaHttpHandler
};
