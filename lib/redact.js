'use strict';

/**
 * Secret redaction for text headed to a webchat.
 *
 * redactSecrets(text) -> { text, count }
 *
 * The VALUE of a sensitive key (password, token, api key, authorization,
 * ...) — in JSON, env, YAML or bare `key: value` / `key=value` form — is
 * replaced with [REDACTED], keeping the key and the surrounding structure.
 * A key only counts when its whole normalized name IS or ENDS WITH a
 * sensitive part, so code identifiers that merely contain a fragment
 * (`redactSecrets`, `BRIDGE_REDACT_SECRETS`, `session.signedIn`,
 * `tokens_input`, ...) are left alone, as are code values (function
 * calls, dotted paths, `process.env.X`, `${...}`, `==` comparisons,
 * booleans, short numbers/strings). Sensitive pairs are found wherever
 * they appear in a line, including inside other string literals.
 * Well-known token shapes (JWTs, cloud/provider API keys, PEM private key
 * blocks, Bearer tokens, credentials in URLs, ...) are replaced wherever
 * they appear. Placeholders such as `<token>`, `${VAR}`, `...` and empty
 * values are left alone, so documentation and templates survive intact.
 */

const REDACTED = '[REDACTED]';

// Sensitive key endings (compared against the key with case and every
// non-alphanumeric character removed, so `api_key`, `API-KEY` and
// `apiKey` all match). A key is sensitive only when its normalized form
// IS or ENDS WITH one of these parts: `APP_PASSWORD`, `api_key` and
// `TELEGRAM_TOKEN` count, while `redactSecrets` / `BRIDGE_REDACT_SECRETS`
// (ending in "secrets"), `signedIn`, `session` and `tokens_input`
// (ending in "input") do not.
const SENSITIVE_KEY_PARTS = [
  'password',
  'passwd',
  'pwd',
  'secret',
  'token',
  'apikey',
  'accesskey',
  'clientsecret',
  'privatekey',
  'authorization',
  'cookie'
];

function normalizeKey(key) {
  return String(key === undefined || key === null ? '' : key)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function isSensitiveKey(key) {
  const normalized = normalizeKey(key);
  if (!normalized) return false;
  return SENSITIVE_KEY_PARTS.some((part) => normalized === part || normalized.endsWith(part));
}

function stripOuterQuotes(value) {
  const t = String(value === undefined || value === null ? '' : value).trim();
  if (t.length >= 2) {
    const first = t[0];
    const last = t[t.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return t.slice(1, -1);
    }
  }
  return t;
}

/** True for values that carry no real secret: empty, `<...>`, `${...}`, `...`, masks, already redacted. */
function isPlaceholderValue(raw) {
  if (raw === undefined || raw === null) return true;
  let t = stripOuterQuotes(raw).trim();
  if (!t) return true;
  if (t === REDACTED || t === '[REDACTED') return true;
  if (/^(?:bearer|basic)\s+\[REDACTED\]$/i.test(t)) return true;
  // `Bearer <token>`, `Bearer ${TOKEN}`, `Bearer ...` and friends.
  if (/^(?:bearer|basic)\s+(<[^<>]*>|\$\{[^}]*\}|\{\{[^}]*\}\}|\.\.\.|\$[A-Za-z_][A-Za-z0-9_]*)$/i.test(t)) return true;
  if (/^<[^<>]*>$/.test(t)) return true; // <token>, <bot_token>, <>
  if (/^\$\{[^}]*\}$/.test(t)) return true; // ${VAR}, ${VAR:-default}
  if (/^\{\{[^}]*\}\}$/.test(t)) return true; // {{var}}
  if (/^\$[A-Za-z_][A-Za-z0-9_]*$/.test(t)) return true; // $VAR
  if (/^%[A-Za-z_][A-Za-z0-9_]*%$/.test(t)) return true; // %VAR%
  if (/^\.+$/.test(t) || t === '…' || t === '[...]') return true; // ..., ....
  if (/^\*+$/.test(t) || /^x{3,}$/i.test(t)) return true; // ***, xxxx
  if (/^(?:null|none|undefined|~|n\/a)$/i.test(t)) return true;
  return false;
}

function isAlreadyRedactedValue(raw) {
  return String(raw === undefined || raw === null ? '' : raw).includes(REDACTED);
}

function isRealBearerToken(token) {
  const t = String(token || '');
  if (!t || isPlaceholderValue(t)) return false;
  if (t.length >= 20) return true;
  if (t.length >= 12) return true;
  // Shorter tokens count as real only when they look like one (letters + digits).
  return t.length >= 8 && /[A-Za-z]/.test(t) && /\d/.test(t);
}

/* ---------------- replacement plumbing ---------------- */

function applyPattern(text, regex, makeReplacement) {
  let count = 0;
  const out = text.replace(regex, (...args) => {
    const replacement = makeReplacement(...args);
    if (replacement !== args[0]) count++;
    return replacement;
  });
  return { text: out, count };
}

/* ---------------- key/value scanner ---------------- */

// Finds sensitive key/value pairs anywhere in the text — including inside
// other string literals (a JSON document inside a JS single-quoted
// string, `password: ...` inside a quoted log line, ...). A regex pass
// that consumes a non-sensitive outer pair (`input = '...'`) would skip
// the inner pair entirely, so this is a scanner instead: a candidate
// that is not redacted advances by one character, leaving its value
// available for inner pairs to be found. A candidate that IS redacted
// skips past its value. Code values (calls, dotted paths, comparisons,
// template references, booleans, short tokens) are never redacted.

function findClosingQuoteFrom(s, start) {
  const quote = s[start];
  let escaped = false;
  for (let i = start + 1; i < s.length; i++) {
    const ch = s[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '\n') return -1;
    if (ch === quote) return i;
  }
  return -1;
}

function matchKeyAt(text, i) {
  const ch = text[i];
  if (ch === '"' || ch === "'") {
    if (i > 0 && /[A-Za-z0-9_$]/.test(text[i - 1])) return null;
    const close = findClosingQuoteFrom(text, i);
    if (close === -1) return null;
    const inner = text.slice(i + 1, close);
    if (!inner || inner.length > 128) return null;
    if (!/^[A-Za-z0-9_.\- ]+$/.test(inner.trim())) return null;
    return { name: inner, end: close + 1 };
  }
  if (!/[A-Za-z_]/.test(ch)) return null;
  // Whole-token rule: a bare key glued to a preceding identifier char,
  // dot or hyphen is the suffix of a longer token already considered.
  if (i > 0 && /[A-Za-z0-9_$.\-]/.test(text[i - 1])) return null;
  let end = i + 1;
  while (end < text.length && /[A-Za-z0-9_$.\-]/.test(text[end])) end++;
  while (end > i && (text[end - 1] === '.' || text[end - 1] === '-')) end--;
  if (end === i) return null;
  return { name: text.slice(i, end), end };
}

function isLineAnchoredKey(text, keyStart) {
  const lineStart = keyStart === 0 ? 0 : text.lastIndexOf('\n', keyStart - 1) + 1;
  const prefix = text.slice(lineStart, keyStart);
  return /^[ \t]*(?:-[ \t]*|[-*][ \t]+)?(?:export[ \t]+)?$/.test(prefix);
}

function isDottedIdentifier(s) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)+$/.test(s);
}

function looksLikeCamelIdentifier(s) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(s) && !/\d/.test(s) && /[a-z][A-Z]/.test(s);
}

function isCodeExpressionValue(core, nextChar) {
  if (!core) return true;
  if (core.includes('${')) return true;
  if (isDottedIdentifier(core)) return true;
  if (looksLikeCamelIdentifier(core)) return true;
  if (/^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)*\s*\(/.test(core)) return true;
  if (core.includes('(') || core.includes('=>') || core.includes('==')) return true;
  if (nextChar === '(' || nextChar === '[') return true;
  return false;
}

function isBooleanOrNullToken(s) {
  return /^(?:true|false|null|undefined|none|nan|infinity|yes|no|on|off)$/i.test(s);
}

// TypeScript / Python type annotations (`token: string`, `password: number | null`)
// are code, not values.
const TYPE_NAME = '(?:string|number|boolean|object|symbol|bigint|unknown|never|void|any|null|undefined|str|int|float|bytes|bool)';
const TYPE_ANNOTATION_RE = new RegExp(`^${TYPE_NAME}(?:\\[\\])?(?:\\s*\\|\\s*${TYPE_NAME}(?:\\[\\])?)*$`);

function isTypeAnnotationValue(core) {
  return TYPE_ANNOTATION_RE.test(core);
}

// `cond ? token : other` - the `:` belongs to a ternary, not a key/value pair.
function isTernaryBranch(text, keyStart) {
  let b = keyStart - 1;
  while (b >= 0 && (text[b] === ' ' || text[b] === '\t')) b--;
  return b >= 0 && text[b] === '?' && text[b - 1] !== '?';
}

function isTokenLikeLineValue(core) {
  return !/[\[\]{}<>"'`\\()]/.test(core);
}

const INLINE_TOKEN_CHAR_RE = /[A-Za-z0-9\-_~.\/:+@%+=!#$%^&*?]/;

function redactKeyValues(text) {
  let out = '';
  let count = 0;
  let i = 0;
  while (i < text.length) {
    const key = matchKeyAt(text, i);
    if (!key) {
      out += text[i++];
      continue;
    }
    // Inside a ${...} reference (`${API_KEY:-default}`) the following
    // text is template syntax, not a key/value pair.
    if (i >= 2 && text.slice(i - 2, i) === '${') {
      out += text[i++];
      continue;
    }
    let p = key.end;
    while (p < text.length && (text[p] === ' ' || text[p] === '\t')) p++;
    const sep = text[p];
    if (sep !== ':' && sep !== '=') {
      out += text[i++];
      continue;
    }
    // Operators are not assignments: `==`, `===`, `=>`, `:=`, `::`.
    if (sep === '=' && (text[p + 1] === '=' || text[p + 1] === '>')) {
      out += text[i++];
      continue;
    }
    if (sep === ':' && (text[p + 1] === ':' || text[p + 1] === '=')) {
      out += text[i++];
      continue;
    }
    if (!isSensitiveKey(key.name) || (sep === ':' && isTernaryBranch(text, i))) {
      out += text[i++];
      continue;
    }
    let q = p + 1;
    while (q < text.length && (text[q] === ' ' || text[q] === '\t')) q++;
    if (q >= text.length || text[q] === '\n') {
      out += text[i++];
      continue;
    }
    const valueChar = text[q];

    // Quoted string literal value: redact the inside, keep the quotes.
    if (valueChar === '"' || valueChar === "'" || valueChar === '`') {
      const close = findClosingQuoteFrom(text, q);
      if (close === -1) {
        out += text[i++];
        continue;
      }
      const inner = text.slice(q + 1, close);
      if (
        inner.length < 6 ||
        isPlaceholderValue(inner) ||
        isAlreadyRedactedValue(inner) ||
        (valueChar === '`' && inner.includes('${'))
      ) {
        out += text[i++];
        continue;
      }
      out += text.slice(i, q + 1) + REDACTED + valueChar;
      count++;
      i = close + 1;
      continue;
    }

    if (isLineAnchoredKey(text, i)) {
      // Whole-line env/YAML value: runs to end of line (multi-word
      // phrases included), minus a trailing ` # comment` and any
      // trailing `,`/`;` punctuation.
      const newlineIdx = text.indexOf('\n', q);
      const lineEnd = newlineIdx === -1 ? text.length : newlineIdx;
      let coreEnd = lineEnd;
      while (coreEnd > q && /[ \t\r]/.test(text[coreEnd - 1])) coreEnd--;
      const commentIdx = text.slice(q, coreEnd).search(/[ \t]#/);
      if (commentIdx !== -1) {
        coreEnd = q + commentIdx;
        while (coreEnd > q && /[ \t]/.test(text[coreEnd - 1])) coreEnd--;
      }
      while (coreEnd > q && (text[coreEnd - 1] === ',' || text[coreEnd - 1] === ';')) coreEnd--;
      const core = text.slice(q, coreEnd);
      if (
        core.length < 6 ||
        isPlaceholderValue(core) ||
        isAlreadyRedactedValue(core) ||
        isBooleanOrNullToken(core) ||
        isTypeAnnotationValue(core) ||
        /^(?:bearer|basic)$/i.test(core) ||
        core[0] === '{' ||
        core[0] === '[' ||
        core[0] === '|' ||
        core[0] === '>' ||
        core.includes('${') ||
        isCodeExpressionValue(core, text[coreEnd] || '') ||
        !isTokenLikeLineValue(core)
      ) {
        out += text[i++];
        continue;
      }
      out += text.slice(i, q) + REDACTED + text.slice(coreEnd, lineEnd);
      count++;
      i = lineEnd;
      continue;
    }

    // Inline unquoted value: a single token-like run.
    if (!INLINE_TOKEN_CHAR_RE.test(valueChar)) {
      out += text[i++];
      continue;
    }
    let runEnd = q + 1;
    while (runEnd < text.length && INLINE_TOKEN_CHAR_RE.test(text[runEnd])) runEnd++;
    let coreEnd = runEnd;
    while (coreEnd > q && /[.,;:!?*]/.test(text[coreEnd - 1])) coreEnd--;
    const core = text.slice(q, coreEnd);
    if (
      core.length < 6 ||
      /^(?:bearer|basic)$/i.test(core) ||
      isPlaceholderValue(core) ||
      isAlreadyRedactedValue(core) ||
      isBooleanOrNullToken(core) ||
      isTypeAnnotationValue(core) ||
      core.includes('${') ||
      text.slice(q, runEnd + 1).includes('${') ||
      isCodeExpressionValue(core, text[runEnd] || '')
    ) {
      out += text[i++];
      continue;
    }
    out += text.slice(i, q) + REDACTED;
    count++;
    i = coreEnd;
  }
  return { text: out, count };
}

/* ---------------- standalone token patterns ---------------- */

const PEM_RE = /-----BEGIN[^-]*PRIVATE KEY-----[\s\S]*?(?:-----END[^-]*PRIVATE KEY-----|$)/g;
const URL_CREDENTIALS_RE = /\b([A-Za-z][A-Za-z0-9+.\-]*:\/\/)([^\s/:@]+):([^\s/@]+)@/g;
const JWT_RE = /\beyJ[A-Za-z0-9_\-]*\.eyJ[A-Za-z0-9_\-]*\.[A-Za-z0-9_\-]+={0,2}/g;
// No leading \b: bot tokens also appear glued to `bot` in API URLs
// (`https://api.telegram.org/bot<id>:<token>/sendMessage`).
const TELEGRAM_RE = /(?<![0-9])\d{8,10}:[A-Za-z0-9_\-]{35,}/g;
const AWS_RE = /\b(?:AKIA|ASIA)[0-9A-Z]{12,}\b/g;
const GOOGLE_RE = /\bAIza[0-9A-Za-z_\-]{10,}/g;
const GITHUB_RE = /\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{10,}\b|\bgithub_pat_[A-Za-z0-9_]{10,}\b/g;
const SLACK_RE = /\bxox[abpers]-[A-Za-z0-9_\-]{10,}\b/g;
const SK_RE = /\bsk-(?:ant-|proj-)?[A-Za-z0-9_\-]{10,}\b|\bsk_(?:live|test)_[A-Za-z0-9]{10,}\b/g;

/* ---------------- strict mode: compared literals ---------------- */

// `password === "hunter2-secret"` / `'s3cret-value' != user.apiKey`.
// Off by default (code comparing against a literal is usually a test
// fixture), on for Gemini Enterprise: its DLP policy flags these as
// credentials and blocks the whole prompt.
const IDENT = '[A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)*';
const LITERAL = '(["\'`])((?:\\\\.|(?!\\1)[^\\\\\\n])*)\\1';
const COMPARED_AFTER_RE = new RegExp(`(${IDENT})(\\s*(?:===?|!==?)\\s*)${LITERAL.replace(/\\1/g, '\\3')}`, 'g');
const COMPARED_BEFORE_RE = new RegExp(`${LITERAL}(\\s*(?:===?|!==?)\\s*)(${IDENT})`, 'g');

function isComparedSecret(ident, value) {
  const last = String(ident).split('.').pop();
  return (
    isSensitiveKey(last) &&
    value.length >= 6 &&
    !isPlaceholderValue(value) &&
    !isAlreadyRedactedValue(value) &&
    !value.includes('${')
  );
}

function redactComparedLiterals(input) {
  let count = 0;
  let text = String(input === undefined || input === null ? '' : input);
  text = text.replace(COMPARED_AFTER_RE, (full, ident, op, quote, value) => {
    if (!isComparedSecret(ident, value)) return full;
    count++;
    return `${ident}${op}${quote}${REDACTED}${quote}`;
  });
  text = text.replace(COMPARED_BEFORE_RE, (full, quote, value, op, ident) => {
    if (!isComparedSecret(ident, value)) return full;
    count++;
    return `${quote}${REDACTED}${quote}${op}${ident}`;
  });
  return { text, count };
}

// Strict mode, login pairs: every quoted value of a username/password-like
// key, whatever its length (`password: 'e2e-'`, `"username" => "admin"`).
// Enterprise DLP flags username+password pairs even in test fixtures.
const LOGIN_KEY_PARTS = ['password', 'passwd', 'pwd', 'passphrase', 'username', 'login'];
const LOGIN_PAIR_RE = /(["'`]?)([A-Za-z_$][\w$-]*)\1(\s*(?:=>|:|=)\s*)(["'`])((?:\\.|(?!\4)[^\\\n])*)\4/g;

function isLoginKey(key) {
  const k = normalizeKey(key);
  return k === 'user' || LOGIN_KEY_PARTS.some((part) => k === part || k.endsWith(part));
}

function redactLoginValues(input) {
  let count = 0;
  const text = String(input === undefined || input === null ? '' : input).replace(
    LOGIN_PAIR_RE,
    (full, keyQuote, key, sep, quote, value) => {
      if (!isLoginKey(key) || !value || isPlaceholderValue(value) || isAlreadyRedactedValue(value) || value.includes('${')) {
        return full;
      }
      count++;
      return `${keyQuote}${key}${keyQuote}${sep}${quote}${REDACTED}${quote}`;
    }
  );
  return { text, count };
}

/**
 * Redacts secrets in `text`. Returns { text, count } where count is the
 * number of values/tokens replaced. `options.comparisons` also redacts
 * string literals compared against a sensitive identifier;
 * `options.logins` every quoted username/password value.
 */
function redactSecrets(input, options) {
  let text = input === undefined || input === null ? '' : String(input);
  let count = 0;
  const run = (result) => {
    text = result.text;
    count += result.count;
  };

  // PEM private key blocks first: they span lines and contain base64 that
  // key/value patterns should never see piecemeal.
  run(applyPattern(text, PEM_RE, () => REDACTED));

  // `scheme://user:password@host` -> keep scheme and user, drop the password.
  run(
    applyPattern(text, URL_CREDENTIALS_RE, (full, scheme, user, pass) => {
      if (isPlaceholderValue(pass) || isPlaceholderValue(user)) return full;
      return `${scheme}${user}:${REDACTED}@`;
    })
  );

  // Well-known token shapes, wherever they appear.
  for (const re of [JWT_RE, TELEGRAM_RE, AWS_RE, GOOGLE_RE, GITHUB_RE, SLACK_RE, SK_RE]) {
    run(applyPattern(text, re, () => REDACTED));
  }

  // `Bearer <token>` with a real-looking token (not `<token>` and friends).
  run(
    applyPattern(text, /\b(Bearer)[ \t]+([A-Za-z0-9._~+\/=\-]+)/gi, (full, word, token) => {
      if (!isRealBearerToken(token)) return full;
      return `${word} ${REDACTED}`;
    })
  );

  // Key/value pairs: quoted values, whole-line env/YAML multi-word values
  // and inline token values, found wherever they appear — including
  // nested inside other string literals.
  run(redactKeyValues(text));

  if (options && options.comparisons) run(redactComparedLiterals(text));
  if (options && options.logins) run(redactLoginValues(text));

  return { text, count };
}

/**
 * Whether redaction is on. Default ON; `BRIDGE_REDACT_SECRETS=0` (or an
 * explicit boolean in an options object) turns it off. Read fresh on every
 * call so tests and long-running processes see env changes immediately.
 */
function isRedactEnabled(arg) {
  if (typeof arg === 'boolean') return arg;
  let env = process.env;
  if (arg && typeof arg === 'object') {
    if (typeof arg.redactSecrets === 'boolean') return arg.redactSecrets;
    if (typeof arg.redact === 'boolean') return arg.redact;
    if (typeof arg.enabled === 'boolean') return arg.enabled;
    if (arg.env && typeof arg.env === 'object') env = arg.env;
  }
  const v = env ? env.BRIDGE_REDACT_SECRETS : undefined;
  if (v === undefined || v === null) return true;
  return String(v).trim() !== '0';
}

/* ---------------- Gemini Enterprise policy refusal ---------------- */

const POLICY_REFUSAL_PHRASE = 'security policy violation';

const POLICY_REFUSAL_MESSAGE =
  'The prompt was blocked by the Gemini Enterprise security policy: Gemini Enterprise cannot reply ' +
  'because the input prompt is a security policy violation, likely because tool output contained ' +
  'credentials or personal data. Remove credentials or personal data from tool results and try again.' +
  ' (Thai ID and bank numbers are already masked for Gemini Enterprise unless BRIDGE_MASK_PII=0.)';

const POLICY_REFUSAL_THAI_PHRASE = 'ละเมิดนโยบายความปลอดภัย';

function isPolicyRefusal(text) {
  if (typeof text !== 'string') return false;
  return text.toLowerCase().includes(POLICY_REFUSAL_PHRASE) || text.includes(POLICY_REFUSAL_THAI_PHRASE);
}

/* ---------------- Gemini Enterprise daily quota ---------------- */

// The Enterprise usage-limit card (ucs-usage-limit-card) is shown, in the
// page's UI language, when the user's daily quota is used up. Match both
// the Thai card text and the English equivalents so an untagged extension
// error carrying the card text still maps to HTTP 429 quota_exceeded
// instead of a generic 502 the harness would retry verbatim.
const QUOTA_MESSAGE_RE = /ขีดจำกัดโควต้า|ขีดจำกัดการใช้งาน|quota|usage limit|daily limit/i;

function isQuotaMessage(text) {
  if (typeof text !== 'string') return false;
  return QUOTA_MESSAGE_RE.test(text);
}

/**
 * How a Gemini Enterprise policy block is reported to the caller.
 * Default (`reply`): the block becomes a normal assistant reply (OpenAI
 * `content_filter` / Anthropic `refusal`) so the agent's model can change
 * approach. `BRIDGE_POLICY_BLOCK=error` keeps the original behaviour: the
 * request fails with an HTTP 400 `content_policy` error. Read fresh from
 * `env` on every call so tests and long-running processes see changes.
 */
function policyBlockMode(env = process.env) {
  const raw = env && typeof env === 'object' ? env.BRIDGE_POLICY_BLOCK : undefined;
  return String(raw === undefined || raw === null ? '' : raw).trim().toLowerCase() === 'error' ? 'error' : 'reply';
}

/**
 * The assistant-visible notice sent in place of a policy-blocked reply.
 * Includes the extension's `answerSkippedReasons` (e.g.
 * CUSTOMER_POLICY_VIOLATION) when the error carries them.
 */
/**
 * Retry settings for Enterprise policy blocks that look like a block on the
 * model's own reply. Model Armor screens the prompt before Gemini starts
 * (an input block comes back within seconds and repeats on every resend)
 * and screens the reply after Gemini has written it (the block comes back
 * only after a full generation, and a fresh generation usually passes).
 * BRIDGE_POLICY_RETRY=0 turns the retry off; BRIDGE_POLICY_RETRY_MIN_MS
 * (default 10000) is how long after sending a block must arrive to count
 * as a reply block.
 */
function policyRetrySettings(env = process.env) {
  const raw = env && env.BRIDGE_POLICY_RETRY !== undefined ? String(env.BRIDGE_POLICY_RETRY).trim() : '';
  const enabled = !/^(0|off|false|no|none)$/i.test(raw);
  const n = Number.parseInt(env && env.BRIDGE_POLICY_RETRY_MIN_MS, 10);
  const minMs = Number.isFinite(n) && n >= 0 ? n : 10000;
  return { enabled, minMs };
}

/** True when a policy block arriving `elapsedMs` after sending is likely a block on the reply. */
function isLikelyReplyBlock(elapsedMs, settings = policyRetrySettings()) {
  return Number.isFinite(elapsedMs) && elapsedMs >= settings.minMs;
}

function policyBlockNotice(err) {
  let reasons = [];
  if (err && typeof err === 'object') {
    let raw = err.answerSkippedReasons;
    if (raw === undefined || raw === null || (Array.isArray(raw) && raw.length === 0)) raw = err.reasons;
    if (Array.isArray(raw)) {
      reasons = raw.map((r) => (typeof r === 'string' ? r.trim() : '')).filter((r) => r.length > 0);
    } else if (typeof raw === 'string' && raw.trim()) {
      reasons = [raw.trim()];
    }
  }
  const label = reasons.length ? `content_policy: ${reasons.join(', ')}` : 'content_policy';
  if (err && typeof err === 'object' && err.leftOutRetry) {
    return (
      `[gemini-bridge] BLOCKED BY GEMINI ENTERPRISE POLICY (${label}). ` +
      'This message comes from the bridge, not the model: ' +
      'the bridge already retried in a new thread without the latest command outputs and it was still blocked, so the organization\'s security policy most likely rejects something else: the user\'s message, the instructions or an earlier part of this conversation. ' +
      'If the next message is blocked too, ask the user to start a new session with a short summary of the work so far.'
    );
  }
  if (err && typeof err === 'object' && err.withheldRetry) {
    return (
      `[gemini-bridge] BLOCKED BY GEMINI ENTERPRISE POLICY (${label}). ` +
      'This message comes from the bridge, not the model: ' +
      'the bridge already retried once in a new thread with policy-sensitive lines withheld (credentials and access-control function names) and it was still blocked, so the organization\'s security policy rejected the prompt even without those lines. ' +
      'Continue without re-reading files that handle credentials or access-control functions; do not repeat the same request or re-read the same content, and ask the user how to proceed without that code.'
    );
  }
  if (err && typeof err === 'object' && err.likelyReplyBlock) {
    const tries = err.policyRetried ? 'twice (the bridge already retried once)' : 'once';
    return (
      `[gemini-bridge] BLOCKED BY GEMINI ENTERPRISE POLICY (${label}). ` +
      'This message comes from the bridge, not the model: ' +
      `the block came only after the model had written its reply, ${tries}, so the organization's security policy most likely rejected the model's own reply rather than your prompt. ` +
      'Your tool results were probably fine; do not avoid them. ' +
      'Take the next step in smaller pieces, and do not write literal personal data in the reply (13-digit national/tax IDs, card or bank account numbers, real names with salaries): keep the existing placeholders, or build test values in code.'
    );
  }
  return (
    `[gemini-bridge] BLOCKED BY GEMINI ENTERPRISE POLICY (${label}). ` +
    'This message comes from the bridge, not the model: ' +
    "the organization's security policy rejected the prompt, so no answer was produced. " +
    'Most likely a tool result in this conversation contains personal data (national/tax ID or bank numbers, names with salaries) or credentials. ' +
    'Do not repeat the same request or re-read the same content; read narrower ranges, search for only the lines you need, or ask the user how to proceed without that data.'
  );
}

const api = redactSecrets;
api.redactSecrets = redactSecrets;
api.isRedactEnabled = isRedactEnabled;
api.redactEnabled = isRedactEnabled;
api.isSensitiveKey = isSensitiveKey;
api.redactComparedLiterals = redactComparedLiterals;
api.redactLoginValues = redactLoginValues;
api.isPlaceholderValue = isPlaceholderValue;
api.isPolicyRefusal = isPolicyRefusal;
api.isSecurityPolicyViolation = isPolicyRefusal;
api.isQuotaMessage = isQuotaMessage;
api.policyBlockMode = policyBlockMode;
api.policyBlockNotice = policyBlockNotice;
api.POLICY_REFUSAL_MESSAGE = POLICY_REFUSAL_MESSAGE;
api.policyRetrySettings = policyRetrySettings;
api.isLikelyReplyBlock = isLikelyReplyBlock;
api.POLICY_MESSAGE = POLICY_REFUSAL_MESSAGE;
api.REDACTED = REDACTED;
api.default = redactSecrets;

module.exports = api;
module.exports.default = api;
