'use strict';

/**
 * Keeps the prompts a webchat refused on policy grounds, so a block can be
 * diagnosed later (which tool output tripped the filter, did it repeat).
 *
 * Each block becomes one text file in the store directory (default
 * blocked/ in the state folder, set BRIDGE_BLOCKED_DIR, 0/off disables): a header with
 * time, platform, model, thread and the reasons the platform gave, then
 * every prompt typed for that request exactly as it was sent — already
 * redacted and PII-masked, so the file holds no more than the webchat saw —
 * then each blocked attempt (the bridge retries a likely reply block once)
 * with the reply text the extension saw before the block, if any. That
 * text is the model's own, unmasked: it is what the policy objected to.
 * Only the newest `maxFiles` files are kept.
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_MAX_FILES = 200;

function resolveBlockedDir(envValue, defaultDir) {
  if (envValue === undefined || envValue === null || String(envValue).trim() === '') return defaultDir;
  if (/^(0|off|false|no|none)$/i.test(String(envValue).trim())) return null;
  return path.resolve(String(envValue).trim());
}

function fileStamp(date) {
  // 2026-12-12T12-33-29-174Z: sortable, and safe on every file system.
  return date.toISOString().replace(/:/g, '-').replace('.', '-');
}

function formatBlockedPrompt(entry) {
  const at = entry.at instanceof Date ? entry.at : new Date(entry.at || Date.now());
  const prompts = Array.isArray(entry.prompts) ? entry.prompts.filter((p) => typeof p === 'string') : [];
  const reasons = Array.isArray(entry.reasons) && entry.reasons.length ? entry.reasons.join(', ') : '(none given)';
  const thread = entry.thread || {};
  const attempts = Array.isArray(entry.attempts) ? entry.attempts : [];
  const lines = [
    `at:       ${at.toISOString()}`,
    `platform: ${entry.platform || '-'}`,
    `model:    ${entry.model || '-'}${entry.servedModel ? ` (served: ${entry.servedModel})` : ''}`,
    `thread:   ${thread.mode || '-'}${thread.id ? ` ${thread.id}` : ''}${thread.url ? ` ${thread.url}` : ''}`,
    `source:   ${entry.source || '-'}`,
    `reasons:  ${reasons}`,
    `prompts:  ${prompts.length} (as sent: redacted and PII-masked)`,
    `attempts: ${attempts.length ? attempts.map((a) => `${Math.round((Number(a.elapsedMs) || 0) / 1000)}s`).join(', ') + ' to block' : '-'}`,
    ''
  ];
  prompts.forEach((p, i) => {
    lines.push(`===== prompt ${i + 1}/${prompts.length} (${p.length} chars) =====`, p, '');
  });
  if (typeof entry.reply === 'string') lines.push(`===== reply (${entry.reply.length} chars) =====`, entry.reply, '');
  attempts.forEach((a, i) => {
    const reply = typeof a.partialReply === 'string' ? a.partialReply : null;
    const head = `===== blocked attempt ${i + 1}/${attempts.length}: reply seen before the block`;
    if (reply === null) lines.push(`${head}: not reported (extension older than 2.2.1) =====`, '');
    else if (!reply.trim()) lines.push(`${head}: none (blocked before any reply text appeared) =====`, '');
    else lines.push(`${head} (${reply.length} chars) =====`, reply, '');
  });
  return lines.join('\n');
}

class BlockedPromptStore {
  constructor({ dir, maxFiles = DEFAULT_MAX_FILES, onError } = {}) {
    this.dir = dir || null;
    this.maxFiles = Math.max(1, Number(maxFiles) || DEFAULT_MAX_FILES);
    this.onError = typeof onError === 'function' ? onError : () => {};
    this.seq = 0;
  }

  get enabled() {
    return Boolean(this.dir);
  }

  /** Writes one blocked request; returns the file path, or null when off or on failure. */
  save(entry) {
    if (!this.enabled) return null;
    try {
      const at = entry && entry.at ? new Date(entry.at) : new Date();
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      this.seq = (this.seq + 1) % 1000;
      const file = path.join(this.dir, `${fileStamp(at)}-${String(this.seq).padStart(3, '0')}.txt`);
      fs.writeFileSync(file, formatBlockedPrompt({ ...entry, at }), { encoding: 'utf8', mode: 0o600 });
      this.prune();
      return file;
    } catch (err) {
      this.onError(err);
      return null;
    }
  }

  prune() {
    const files = fs
      .readdirSync(this.dir)
      .filter((f) => f.endsWith('.txt'))
      .sort();
    for (const f of files.slice(0, Math.max(0, files.length - this.maxFiles))) {
      try {
        fs.unlinkSync(path.join(this.dir, f));
      } catch {}
    }
  }
}

module.exports = { BlockedPromptStore, formatBlockedPrompt, resolveBlockedDir, DEFAULT_MAX_FILES };
