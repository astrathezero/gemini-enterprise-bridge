'use strict';

/**
 * Reversible masking for Thai personal data headed to a webchat.
 *
 * Gemini Enterprise refuses prompts whose tool output contains Thai
 * national/tax IDs, bank account numbers, payment card numbers, e-mail
 * addresses, phone numbers or US SSNs (Model Armor's Sensitive Data
 * Protection templates, chosen by the org admin). maskPii replaces those
 * values with deterministic tokens (`PII_ID_` / `PII_ACCT_` / `PII_CARD_` /
 * `PII_EMAIL_` / `PII_PHONE_` / `PII_SSN_` / `PII_NUM_` + 8 hex, the first
 * 8 hex chars of the value's sha256) and remembers token -> original
 * in a vault, so unmaskPii can restore the exact originals in the model's
 * reply (e.g. a tool call whose old_string contains the ID). Tokens are
 * plain alnum/underscore, so they survive JSON string escaping untouched.
 *
 * Known trade-off: any standalone 13-digit run is masked, so a millisecond
 * timestamp such as 1733990000000 is masked too. That is acceptable here —
 * prompts carrying one still round-trip through the vault. Card numbers
 * are masked only when they pass the Luhn check, so most other long digit
 * runs (order numbers, nanosecond timestamps) pass through; the ones that
 * happen to pass also round-trip.
 *
 * Decimals are not personal data, but one printed to full precision can
 * read as an ID or card number once its dot is dropped. Those keep their
 * first decimals, so the value stays usable, and only the rest becomes a
 * `PII_NUM_` token.
 */

const crypto = require('crypto');

const MAX_VAULT_ENTRIES = 5000;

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

function tokenFor(prefix, original) {
  const hex = crypto.createHash('sha256').update(original, 'utf8').digest('hex').slice(0, 8);
  return `${prefix}_${hex}`;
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
      const token = tokenFor(prefix, original);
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
    const token = tokenFor('PII_NUM', rest);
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
  run(DASHED_ID_RE, 'PII_ID');
  run(BANK_ACCT_RE, 'PII_ACCT');
  run(SSN_RE, 'PII_SSN');
  run(DASHED_PHONE_RE, 'PII_PHONE');
  run(INTL_PHONE_RE, 'PII_PHONE');
  text = text.replace(KEYED_ACCT_RE, (whole, head, value) => {
    const digits = value.replace(/\D/g, '').length;
    if (digits < 10 || digits > 12) return whole;
    const token = tokenFor('PII_ACCT', value);
    vaultSet(target, token, value, useDefault);
    count++;
    return head + token;
  });
  run(PLAIN_ID_RE, 'PII_ID');
  run(PLAIN_MOBILE_RE, 'PII_PHONE');

  return { text, count };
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
  isPiiMaskEnabled,
  isCardNumber,
  defaultVault,
  vault: defaultVault,
  MAX_VAULT_ENTRIES
};
