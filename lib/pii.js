'use strict';

/**
 * Reversible masking for Thai personal data headed to a webchat.
 *
 * Gemini Enterprise refuses prompts whose tool output contains Thai
 * national/tax IDs, bank account numbers, payment card numbers, e-mail
 * addresses, phone numbers or US SSNs (Model Armor's Sensitive Data
 * Protection templates, chosen by the org admin). maskPii replaces those
 * values with deterministic tokens (`PII_ID_` / `PII_ACCT_` / `PII_CARD_` /
 * `PII_EMAIL_` / `PII_PHONE_` / `PII_SSN_` / `PII_NUM_` + 8 hex of a keyed
 * hash) and remembers token -> original in a vault, so unmaskPii can restore
 * the exact originals in the model's reply (e.g. a tool call whose old_string
 * contains the ID). Tokens are plain alnum/underscore, so they survive JSON
 * string escaping untouched.
 *
 * The vault also remembers what the other two filters hide: secrets
 * (`[REDACTED_1a2b3c4d]`, lib/redact.js) and whole lines
 * (`[HIDDEN_LINES_1a2b3c4d: 3 lines]`, lib/withhold.js). Those can hold quotes
 * and line breaks, so restoreAll puts them back only after the reply's
 * commands are parsed.
 *
 * Known trade-off: any standalone 13-digit run is masked unless it reads as
 * a time in milliseconds (see isIdNumber), so a few harmless numbers are
 * masked too and round-trip through the vault. Card numbers are masked only
 * when they pass the Luhn check, so most other long digit runs (order
 * numbers, nanosecond timestamps) pass through; the ones that happen to pass
 * also round-trip.
 *
 * Decimals are not personal data, but one printed to full precision can
 * read as an ID or card number once its dot is dropped. Those keep their
 * first decimals, so the value stays usable, and only the rest becomes a
 * `PII_NUM_` token.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { statePath } = require('./statedir');

// shortcut: a conversation with more hidden values than this gets some back as tokens; keep them on disk when that happens.
const MAX_VAULT_ENTRIES = 200000;

// The key keeps a token from giving its value away: a plain hash of a phone
// number or a weak password can be found by trying them all. It is kept on
// disk because conversations go on after a restart, with the same tokens.
const KEY_FILE = statePath('mask.key');
let tokenKey = null;

function loadTokenKey() {
  const fresh = crypto.randomBytes(32);
  try {
    fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true, mode: 0o700 });
    fs.writeFileSync(KEY_FILE, fresh, { mode: 0o600, flag: 'wx' }); // fails when there is one already
  } catch {
    try {
      const saved = fs.readFileSync(KEY_FILE);
      if (saved.length >= fresh.length) return saved;
    } catch {}
  }
  return fresh;
}

// Module-level default vault (token -> original), capped at
// MAX_VAULT_ENTRIES with the oldest entries dropped first.
const defaultVault = new Map();

// Standalone 13-digit runs: not adjacent to a digit or a letter.
const PLAIN_ID_RE = /(?<![0-9A-Za-z])\d{13}(?![0-9A-Za-z])/g;
// Dashed Thai ID: 1-1005-00123-45-6; standalone (not part of a longer
// dashed/digit run).
const DASHED_ID_RE = /(?<![0-9A-Za-z-])\d-\d{4}-\d{5}-\d{2}-\d(?![0-9A-Za-z-])/g;
// Thai bank account: 123-4-56789-0; standalone (not part of a longer
// dashed/digit run).
const BANK_ACCT_RE = /(?<![0-9A-Za-z-])\d{3}-\d-\d{5}-\d(?![0-9A-Za-z-])/g;

// Payment card numbers, 14-19 digits: a plain run, 4-4-4-x groups, or the
// 4-6-5 Amex layout, with spaces, dots or dashes (one separator throughout).
// Only Luhn-valid numbers are masked (see isCardNumber).
const PLAIN_CARD_RE = /(?<![0-9A-Za-z])\d{14,19}(?![0-9A-Za-z])/g;
const GROUPED_CARD_RE = /(?<![0-9A-Za-z-])\d{4}([ .-])(?:\d{4}\1\d{4}\1\d{2,7}|\d{6}\1\d{5})(?![0-9A-Za-z-])/g;

// A decimal number, exponent allowed after it; not part of a version, an IP
// address or an e-mail address. Printed to full precision, a percentage has
// 16 digits: a quota figure that was a Luhn-valid Visa number without its
// dot got every prompt that carried it blocked by Gemini Enterprise.
const DECIMAL_RE = /(?<![0-9A-Za-z.])(\d+)\.(\d+)(?=(?:[eE][+-]?\d+)?(?![0-9A-Za-z@]|\.\d))/g;
const MAX_KEPT_DECIMALS = 4;
// Fewer digits than any ID or card number has.
const MAX_KEPT_DIGITS = 11;

// E-mail addresses with a dotted domain ending in a 2+ letter TLD. `git@`
// (an SSH remote such as git@github.com:owner/repo) and `noreply@` /
// `no-reply@` (commit trailers, system senders) are left alone.
const EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![A-Za-z0-9-])/g;
// Thai phone numbers: 0X-XXX-XXXX landlines and 0[689]X-XXX-XXXX mobiles
// (dash or space), +66 international form, and a plain 10-digit mobile.
const DASHED_PHONE_RE = /(?<![0-9A-Za-z-])0(?:\d|[689]\d)([- ])\d{3}\1\d{4}(?![0-9A-Za-z-])/g;
const INTL_PHONE_RE = /(?<![0-9A-Za-z+])\+66[- ]?\d{1,2}[- ]?\d{3}[- ]?\d{4}(?![0-9A-Za-z])/g;
const PLAIN_MOBILE_RE = /(?<![0-9A-Za-z])0[689]\d{8}(?![0-9A-Za-z])/g;
// US SSN 123-45-6789, skipping numbers the SSA never issues (area 000, 666
// or 9xx, group 00, serial 0000), which keeps most other dashed runs out.
const SSN_RE = /(?<![0-9A-Za-z-])(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?![0-9A-Za-z-])/g;
// Undashed bank account numbers (10-12 digits) are only recognisable by
// their key: `'account_no' => '1234567890'`, `bankAccount: "..."`, ...
const KEYED_ACCT_RE = /([A-Za-z_]*(?:account|acct)[A-Za-z_]*['"]?\s*(?:=>|:|=)\s*['"])(\d[\d -]{8,14}\d)(?=['"])/gi;

const TOKEN_RE = /PII_(?:ID|ACCT|CARD|EMAIL|PHONE|SSN|NUM)_[0-9a-f]{8}/g;
const ANY_TOKEN_RE = new RegExp(`${TOKEN_RE.source}|(?:REDACTED|HIDDEN_LINES)_[0-9a-f]{8}`, 'g');
// The brackets may come back escaped, or not at all.
const SECRET_RE = /(?:\\?\[)?(REDACTED_[0-9a-f]{8})(?:\\?\])?/g;
const LINES_RE = /(^[ \t]*)?\[(HIDDEN_LINES_[0-9a-f]{8})[^\]\n]*\]/gm;

// How file readers number lines: "12: " (opencode), "  Line 12: " (its grep),
// "    12<tab>" and "    12→" (Claude Code).
const LINE_NUMBER_RE = /^(?: *Line \d+: ?| *(\d+)(?:: |:$|[\t→]))/;

/** True when the digits of `value` are 14-19 long and pass the Luhn check. */
function isCardNumber(value) {
  const digits = String(value).replace(/\D/g, '');
  if (digits.length < 14 || digits.length > 19) return false;
  if (/^(\d)\1+$/.test(digits)) return false; // 0000..., 1111...
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = digits.charCodeAt(digits.length - 1 - i) - 48;
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/** True when the 13th digit is the check digit a Thai ID or tax ID would have. */
function hasIdCheckDigit(digits) {
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(digits[i]) * (13 - i);
  return (11 - (sum % 11)) % 10 === Number(digits[12]);
}

/**
 * True for 13 digits worth masking. Two kinds are ordinary code and stay
 * readable: all zeros, the placeholder the prompt asks for, and a time in
 * milliseconds (years 2017 to 2030) that cannot be an ID by its check digit.
 */
function isIdNumber(digits) {
  if (/^0+$/.test(digits)) return false;
  return !(/^1[5-8]/.test(digits) && !hasIdCheckDigit(digits));
}

/** True for a digit run that the plain ID and card patterns would mask. */
function readsAsIdOrCard(digits) {
  return digits.length === 13 || isCardNumber(digits);
}

function vaultGet(vault, token) {
  if (vault instanceof Map) return vault.get(token);
  if (vault && typeof vault === 'object') return vault[token];
  return undefined;
}

function vaultSet(vault, token, original, cap) {
  const isMap = vault instanceof Map;
  const existing = isMap ? vault.has(token) : Object.prototype.hasOwnProperty.call(vault, token);
  if (isMap && existing) {
    // Refresh recency so frequently used tokens survive eviction.
    vault.delete(token);
  }
  if (cap && isMap) {
    while (vault.size >= MAX_VAULT_ENTRIES) {
      const oldest = vault.keys().next().value;
      if (oldest === undefined) break;
      vault.delete(oldest);
    }
  }
  if (isMap) vault.set(token, original);
  else vault[token] = original;
}

function tokenFor(prefix, original, vault = defaultVault) {
  if (!tokenKey) tokenKey = loadTokenKey();
  // 8 hex digits: among many thousands of values two can get the same ones. The second takes the next.
  for (let n = 0; ; n++) {
    const hex = crypto.createHmac('sha256', tokenKey).update(n ? `${original}\0${n}` : original, 'utf8').digest('hex').slice(0, 8);
    const token = `${prefix}_${hex}`;
    const held = vaultGet(vault, token);
    if (held === undefined || held === original) return token;
  }
}

/** Remembers `original` and returns the token that stands for it. */
function remember(prefix, original) {
  const token = tokenFor(prefix, original);
  vaultSet(defaultVault, token, original, true);
  return token;
}

/**
 * Lines `from` to `to` as they are in the file: without the numbers a file
 * reader printed before them. Numbers that do not count up line by line
 * belong to the text and stay.
 */
function fileLines(lines, from, to) {
  const own = lines.slice(from, to + 1);
  const first = LINE_NUMBER_RE.exec(lines[from]);
  if (!first) return own;
  const inStep = (i) => {
    const m = LINE_NUMBER_RE.exec(lines[i]);
    return m ? m[1] === undefined || Number(m[1]) - Number(first[1]) === i - from : null;
  };
  if (own.some((_, k) => !inStep(from + k))) return own;
  if ([from - 1, to + 1].some((i) => i >= 0 && i < lines.length && inStep(i) === false)) return own;
  return own.map((line) => line.replace(LINE_NUMBER_RE, ''));
}

/**
 * Replaces Thai IDs / bank account numbers in `text` with PII tokens.
 * Returns { text, count } where count is the number of values replaced.
 * Uses the module-level default vault unless a vault (Map) is passed.
 */
function maskPii(input, vault) {
  let text = input === undefined || input === null ? '' : String(input);
  const useDefault = vault === undefined || vault === null;
  const target = useDefault ? defaultVault : vault;
  let count = 0;

  const run = (regex, prefix, accept) => {
    text = text.replace(regex, (original) => {
      if (accept && !accept(original)) return original;
      const token = tokenFor(prefix, original, target);
      vaultSet(target, token, original, useDefault);
      count++;
      return token;
    });
  };

  // Decimals before everything else, or the ID and card patterns would
  // take the digits after the dot and leave a value like `54.PII_CARD_...`.
  text = text.replace(DECIMAL_RE, (whole, int, frac) => {
    if (!readsAsIdOrCard(int + frac) && !readsAsIdOrCard(frac)) return whole;
    const keep = Math.min(MAX_KEPT_DECIMALS, Math.max(0, MAX_KEPT_DIGITS - int.length));
    const rest = frac.slice(keep);
    const token = tokenFor('PII_NUM', rest, target);
    vaultSet(target, token, rest, useDefault);
    count++;
    return `${int}.${frac.slice(0, keep)}${token}`;
  });

  // Cards first: their digit runs are longer than every Thai pattern, so
  // nothing else can claim part of one. E-mail next, before any digit
  // pattern can bite into a numeric local part. Then dashed forms: they
  // contain hyphens, so they never overlap the plain digit runs, and
  // masking the ID before the bank pattern keeps a dashed ID from ever
  // being read as an account number.
  run(GROUPED_CARD_RE, 'PII_CARD', isCardNumber);
  run(PLAIN_CARD_RE, 'PII_CARD', isCardNumber);
  run(EMAIL_RE, 'PII_EMAIL', (v) => !/^(?:git|no-?reply)@/i.test(v));
  run(DASHED_ID_RE, 'PII_ID', (v) => /[1-9]/.test(v));
  run(BANK_ACCT_RE, 'PII_ACCT', (v) => /[1-9]/.test(v));
  run(SSN_RE, 'PII_SSN');
  run(DASHED_PHONE_RE, 'PII_PHONE');
  run(INTL_PHONE_RE, 'PII_PHONE');
  text = text.replace(KEYED_ACCT_RE, (whole, head, value) => {
    const digits = value.replace(/\D/g, '').length;
    if (digits < 10 || digits > 12 || !/[1-9]/.test(value)) return whole;
    const token = tokenFor('PII_ACCT', value, target);
    vaultSet(target, token, value, useDefault);
    count++;
    return head + token;
  });
  run(PLAIN_ID_RE, 'PII_ID', isIdNumber);
  run(PLAIN_MOBILE_RE, 'PII_PHONE');

  return { text, count };
}

/** True when `text` holds a token of any kind that this vault cannot turn back. */
function hasUnknownToken(text, vault) {
  const target = vault === undefined || vault === null ? defaultVault : vault;
  return (String(text || '').match(ANY_TOKEN_RE) || []).some((token) => vaultGet(target, token) === undefined);
}

/** Neither a plain word nor a plain number. */
function looksLikeSecret(value) {
  return /[A-Za-z]/.test(value) && /[\d!@#$%^&*+=?]/.test(value);
}

/**
 * Hides secrets seen before wherever else they turn up. A restored command
 * comes back in the history with the real value in it, often in a place where
 * nothing marks it as a secret (`./login.sh hunter2-example`). Plain words and
 * plain numbers are left alone: hiding every `admin` would make the text
 * unreadable.
 */
function hideKnownSecrets(text) {
  const known = [...defaultVault].filter(
    ([token, value]) => token.startsWith('REDACTED_') && value.length >= 8 && looksLikeSecret(value)
  );
  known.sort((a, b) => b[1].length - a[1].length);
  let out = text;
  for (const [token, value] of known) {
    // As it is, and as it reads inside a command's JSON.
    for (const form of new Set([value, JSON.stringify(value).slice(1, -1)])) out = out.split(form).join(`[${token}]`);
  }
  return out;
}

/** Puts back everything the bridge hid. Only for text that is not JSON any more. */
function restoreAll(text) {
  if (typeof text !== 'string') return text;
  const original = (token, whole) => (defaultVault.has(token) ? defaultVault.get(token) : whole);
  return unmaskPii(
    text
      // On a line of its own the marker stands for whole lines, indentation included.
      .replace(LINES_RE, (whole, indent, token) => (indent === undefined ? original(token, whole).trimStart() : original(token, whole)))
      .replace(SECRET_RE, (whole, token) => original(token, whole))
  );
}

/** Copy of a JSON value with `fn` applied to every string in it. */
function mapStrings(value, fn) {
  if (typeof value === 'string') return fn(value);
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, fn));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v, fn)]));
  return value;
}

/**
 * Restores PII tokens in `text` to their original values using the vault
 * (the module-level default when none is passed). Unknown tokens are
 * left as-is. Non-string input is returned unchanged.
 */
function unmaskPii(text, vault) {
  if (typeof text !== 'string') return text;
  const target = vault === undefined || vault === null ? defaultVault : vault;
  return text.replace(TOKEN_RE, (token) => {
    const original = vaultGet(target, token);
    return original === undefined ? token : original;
  });
}

/**
 * Same platform test as isGeminiEnterprisePlatform in lib/prompt.js,
 * duplicated locally to avoid a circular require (lib/prompt.js requires
 * this module).
 */
function isGeminiEnterprisePlatformName(platform) {
  if (typeof platform !== 'string') return false;
  const lower = platform.trim().toLowerCase();
  return lower.includes('enterprise') || lower.includes('vertex');
}

/**
 * Whether PII masking is on. Env `BRIDGE_MASK_PII` = '1' forces on and
 * '0' forces off; when unset, masking is on only for Gemini Enterprise
 * platforms.
 */
function isPiiMaskEnabled(platform, env = process.env) {
  // Tolerate an options object carrying the platform, like lib/prompt.js.
  let platformName = platform;
  if (platform && typeof platform === 'object') {
    platformName =
      platform.platform !== undefined ? platform.platform
      : platform.platformHint !== undefined ? platform.platformHint
      : platform.platformName !== undefined ? platform.platformName
      : platform.modelId !== undefined ? platform.modelId
      : platform.model !== undefined ? platform.model
      : undefined;
  }
  const raw = env && typeof env === 'object' ? env.BRIDGE_MASK_PII : undefined;
  if (raw !== undefined && raw !== null) {
    const v = String(raw).trim();
    if (v === '1') return true;
    if (v === '0') return false;
    if (v !== '') return isGeminiEnterprisePlatformName(platformName);
  }
  return isGeminiEnterprisePlatformName(platformName);
}

module.exports = {
  maskPii,
  unmaskPii,
  hasUnknownToken,
  tokenFor,
  remember,
  fileLines,
  looksLikeSecret,
  hideKnownSecrets,
  restoreAll,
  mapStrings,
  isPiiMaskEnabled,
  isCardNumber,
  defaultVault,
  vault: defaultVault,
  MAX_VAULT_ENTRIES
};
