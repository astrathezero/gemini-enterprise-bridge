'use strict';

/**
 * Turns an OpenAI chat request into the text typed into the webchat box.
 *
 * Two shapes:
 *   - full:  tool protocol + the whole transcript (a fresh webchat conversation)
 *   - delta: only the messages the webchat has not seen yet (a conversation the
 *            bridge already holds open), plus a short protocol reminder
 *
 * Assistant tool calls are written back in the same ```tool_call form the model
 * is asked to produce, and tool results name the tool and call id they answer.
 */

const { toolList } = require('./toolcalls');
const { isSuggestionCallId, isQuotaCallId } = require('./suggestions');
const redactModule = require('./redact');
const piiModule = require('./pii');
const redactSecrets = redactModule.redactSecrets;
const isRedactEnabled = redactModule.isRedactEnabled;
const maskPii = piiModule.maskPii;
const isPiiMaskEnabled = piiModule.isPiiMaskEnabled;

const FENCE = '```';

/*
 * Two prompt styles produce the same ```tool_call output:
 *   protocol - the original wording, used for most webchat platforms
 *   script   - a plain "my local script" framing, needed for Gemini
 *              Enterprise, which refuses the protocol wording
 * Selection: BRIDGE_TOOL_STYLE=auto (default) picks script for Gemini
 * Enterprise and protocol for the others; protocol/script force a style.
 * An explicit style option (style/toolStyle) or a platform option wins the
 * same way; with neither, the env setting applies, then protocol.
 */
const TOOL_STYLES = ['auto', 'protocol', 'script'];

function normalizeToolStyle(value) {
  if (typeof value !== 'string') return 'auto';
  const v = value.trim().toLowerCase();
  return TOOL_STYLES.includes(v) ? v : 'auto';
}

function isGeminiEnterprisePlatform(platform) {
  if (typeof platform !== 'string') return false;
  const lower = platform.trim().toLowerCase();
  return lower.includes('enterprise') || lower.includes('vertex');
}

function styleForPlatform(platform, requestedStyle) {
  const requested = normalizeToolStyle(requestedStyle);
  if (requested === 'protocol' || requested === 'script') return requested;
  return isGeminiEnterprisePlatform(platform) ? 'script' : 'protocol';
}

function pickStyleFields(input) {
  const out = {};
  if (typeof input === 'string') {
    // A style name means style; anything else is read as a platform name.
    if (TOOL_STYLES.includes(input.trim().toLowerCase())) out.style = input;
    else out.platform = input;
    return out;
  }
  if (!input || typeof input !== 'object') return out;
  const platform =
    input.platform !== undefined ? input.platform
    : input.platformHint !== undefined ? input.platformHint
    : input.platformName !== undefined ? input.platformName
    : input.modelId !== undefined ? input.modelId
    : input.model !== undefined ? input.model
    : undefined;
  if (platform !== undefined) out.platform = platform;
  const style =
    input.style !== undefined ? input.style
    : input.toolStyle !== undefined ? input.toolStyle
    : input.promptStyle !== undefined ? input.promptStyle
    : input.tool_style !== undefined ? input.tool_style
    : undefined;
  if (style !== undefined) out.style = style;
  if ('env' in input) out.env = input.env;
  return out;
}

/**
 * Resolves a prompt style. Accepts a style string, a platform string, or an
 * options object ({ platform/modelId, style/toolStyle, env }). A forced
 * style wins, then a forced BRIDGE_TOOL_STYLE env value, then the platform
 * rule (script for Gemini Enterprise, protocol otherwise).
 */
function resolveToolStyle(arg1, arg2) {
  const fields = { ...pickStyleFields(arg1), ...pickStyleFields(arg2) };
  // A second argument that carries no style/platform must not erase the first.
  const first = pickStyleFields(arg1);
  if (fields.style === undefined && first.style !== undefined) fields.style = first.style;
  if (fields.platform === undefined && first.platform !== undefined) fields.platform = first.platform;

  const explicit = normalizeToolStyle(fields.style);
  if (explicit === 'protocol' || explicit === 'script') return explicit;

  let envValue = fields.env;
  if (envValue && typeof envValue === 'object') envValue = envValue.BRIDGE_TOOL_STYLE;
  if (envValue === undefined) envValue = process.env.BRIDGE_TOOL_STYLE;
  const fromEnv = normalizeToolStyle(envValue);
  if (fromEnv === 'protocol' || fromEnv === 'script') return fromEnv;

  return styleForPlatform(fields.platform, 'auto');
}

function styleFromOptions(options) {
  return resolveToolStyle(options || {});
}

/** Style for a renderMessage context; contexts without any style hint stay protocol. */
function styleFromContext(ctx) {
  if (!ctx || typeof ctx !== 'object') return 'protocol';
  const hasHint =
    ctx.style !== undefined || ctx.toolStyle !== undefined || ctx.promptStyle !== undefined ||
    ctx.platform !== undefined || ctx.platformHint !== undefined || ctx.modelId !== undefined;
  if (!hasHint) return 'protocol';
  return resolveToolStyle(ctx);
}

/* ---------------- secret redaction (tool results + attached files) ---------------- */

/**
 * Redaction is on by default; BRIDGE_REDACT_SECRETS=0 (or an explicit
 * redactSecrets/redact boolean in the options/context) turns it off.
 * Read fresh per build so env changes take effect without a restart.
 */
function redactEnabledFor(ctx, options) {
  if (ctx && typeof ctx.redactEnabled === 'boolean') return ctx.redactEnabled;
  return isRedactEnabled(options || (ctx && ctx.redactOptions) || ctx || undefined);
}

/**
 * Gemini Enterprise's DLP policy blocks a whole prompt over a literal like
 * `password === "hunter2-secret"` or a `username`/`password` fixture pair,
 * so tool results bound for it also lose string literals compared against
 * sensitive names and every quoted username/password value.
 * BRIDGE_REDACT_STRICT=0 turns that off, =1 forces it everywhere
 * (BRIDGE_REDACT_COMPARISONS is the older name).
 */
function strictRedactFor(ctx) {
  const raw = String(process.env.BRIDGE_REDACT_STRICT || process.env.BRIDGE_REDACT_COMPARISONS || '').trim();
  if (raw === '0') return false;
  if (raw === '1') return true;
  return isGeminiEnterprisePlatform(ctx && ctx.platform);
}

/** Hides secrets in what a tool printed, or in a command and text the bridge has put them back into. */
function hideSecrets(text, ctx) {
  if (!text || !redactEnabledFor(ctx)) return text;
  const strict = strictRedactFor(ctx);
  const r = redactSecrets(text, { comparisons: strict, logins: strict });
  if (r.count && ctx && typeof ctx === 'object') ctx.redactedCount = (ctx.redactedCount || 0) + r.count;
  return r.text;
}

/* ---------------- reversible PII masking (IDs, accounts, cards, e-mail, phones) ---------------- */

/**
 * Masking is on for Gemini Enterprise (or forced by BRIDGE_MASK_PII=1);
 * BRIDGE_MASK_PII=0 turns it off everywhere, and an explicit
 * `maskPii: false` option always skips it (`maskPii: true` forces it on).
 * Read fresh per build so env changes take effect without a restart.
 */
function piiMaskEnabledFor(args) {
  if (args && typeof args === 'object') {
    if (args.maskPii === false) return false;
    if (args.maskPii === true) return true;
  }
  const fields = pickStyleFields(args || {});
  const envArg =
    fields.env && typeof fields.env === 'object' && 'BRIDGE_MASK_PII' in fields.env ? fields.env : undefined;
  return envArg ? isPiiMaskEnabled(fields.platform, envArg) : isPiiMaskEnabled(fields.platform);
}

/**
 * Masks Thai IDs / bank numbers in a finished prompt string, logging once
 * per build when anything was masked. Masking runs on the final string so
 * every return path (including the lone-user-message shortcuts) is covered.
 */
function applyPiiMask(text, args) {
  if (typeof text !== 'string' || !text) return text;
  if (!piiMaskEnabledFor(args)) return text;
  const vault =
    args && typeof args === 'object'
      ? args.piiVault !== undefined
        ? args.piiVault
        : args.vault !== undefined
          ? args.vault
          : undefined
      : undefined;
  const r = maskPii(text, vault);
  if (r.count > 0) {
    console.log(`\x1b[36m[Bridge] masked ${r.count} personal-data value(s)\x1b[0m`);
  }
  return r.text;
}

const IMAGE_FILE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|svg)$/i;

function isImageAttachment(file) {
  if (!file || typeof file !== 'object') return false;
  for (const value of [file.type, file.mime]) {
    if (typeof value === 'string' && value.toLowerCase().split(';')[0].trim().startsWith('image/')) return true;
  }
  for (const value of [file.name, file.filename]) {
    if (typeof value === 'string' && IMAGE_FILE_EXT_RE.test(value.trim())) return true;
  }
  return false;
}

const VISION_PREREAD_OFF = new Set(['0', 'false', 'off', 'no', 'none']);

function visionPrereadEnabled(env = process.env) {
  const raw = String((env && env.BRIDGE_VISION_PREREAD) || '').trim().toLowerCase();
  return !VISION_PREREAD_OFF.has(raw);
}

const VISION_PREREAD_PROMPT =
  'Inspect all attached images in order and report visible text, labels, UI elements, buttons, form fields, numbers, layout, and key details concisely in Markdown, without filler or follow-up questions.';

function prependVisionSummary(promptText, summary, imageCount) {
  const trimmed = typeof summary === 'string' ? summary.trim() : '';
  if (!trimmed) return promptText;
  return `[Attached image analysis (${imageCount} image(s), read via Gemini Enterprise vision)]:\n${trimmed}\n\n${promptText}`;
}

function isTextualMime(mime) {
  if (typeof mime !== 'string') return false;
  const m = mime.toLowerCase().split(';')[0].trim();
  return (
    m.startsWith('text/') ||
    m === 'application/json' ||
    m === 'application/xml' ||
    m === 'application/yaml' ||
    m === 'application/x-yaml' ||
    m === 'application/javascript' ||
    m === 'application/ecmascript' ||
    m === 'application/x-javascript' ||
    m.endsWith('+json') ||
    m.endsWith('+xml')
  );
}

const TEXT_FILE_EXT_RE = /\.(?:txt|md|markdown|json|ya?ml|toml|ini|env|csv|tsv|xml|html?|css|js|mjs|cjs|ts|tsx|jsx|py|rb|sh|bash|zsh|sql|java|c|h|cpp|hpp|rs|go|log)$/i;

function looksLikeBase64(s) {
  return typeof s === 'string' && s.length >= 4 && s.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(s);
}

/** Redacts a string field that holds file content (plaintext, or base64 of plaintext). */
function redactAttachedValue(value) {
  if (typeof value !== 'string' || !value) return { value, count: 0 };
  if (looksLikeBase64(value)) {
    let decoded;
    try {
      decoded = Buffer.from(value, 'base64').toString('utf8');
    } catch {
      return { value, count: 0 };
    }
    if (decoded.includes('\0')) return { value, count: 0 };
    const r = redactSecrets(decoded);
    if (!r.count) return { value, count: 0 };
    return { value: Buffer.from(r.text, 'utf8').toString('base64'), count: r.count };
  }
  const r = redactSecrets(value);
  return { value: r.text, count: r.count };
}

/**
 * Redacts attached-file content in a collectFile item (path/id strings and
 * binary payloads pass through untouched). Returns { item, count }; the
 * item is a copy when something changed, never the caller's object.
 */
function redactAttachedItem(item) {
  if (typeof item === 'string') {
    const m = item.match(/^data:([^;,]+);base64,([\s\S]*)$/);
    if (m && isTextualMime(m[1])) {
      let decoded;
      try {
        decoded = Buffer.from(m[2], 'base64').toString('utf8');
      } catch {
        return { item, count: 0 };
      }
      if (decoded.includes('\0')) return { item, count: 0 };
      const r = redactSecrets(decoded);
      if (!r.count) return { item, count: 0 };
      return { item: `data:${m[1]};base64,${Buffer.from(r.text, 'utf8').toString('base64')}`, count: r.count };
    }
    return { item, count: 0 };
  }
  if (!item || typeof item !== 'object') return { item, count: 0 };

  const copy = { ...item };
  let count = 0;
  const textual =
    isTextualMime(item.type || item.mime || item.mimeType) || TEXT_FILE_EXT_RE.test(String(item.name || item.filename || ''));
  const fields = textual ? ['data', 'content', 'file_data', 'fileData', 'base64', 'text'] : ['text', 'content'];
  for (const field of fields) {
    if (typeof copy[field] === 'string' && copy[field]) {
      const r = redactAttachedValue(copy[field]);
      if (r.count) {
        copy[field] = r.value;
        count += r.count;
      }
    }
  }
  if (copy.file && typeof copy.file === 'object') {
    const sub = redactAttachedItem(copy.file);
    if (sub.count) {
      copy.file = sub.item;
      count += sub.count;
    }
  }
  if (count) {
    // A path on the copy would be re-read later and undo the redaction.
    delete copy.path;
    delete copy.filepath;
    delete copy.file_path;
  }
  return { item: count ? copy : item, count };
}

function wrapCollectFile(collectFile, ctx, options) {
  if (typeof collectFile !== 'function') return collectFile;
  if (!redactEnabledFor(ctx, options)) return collectFile;
  return function wrappedCollectFile(item) {
    let hidden = item;
    try {
      const r = redactAttachedItem(item);
      if (r.count) {
        if (ctx && typeof ctx === 'object') ctx.redactedCount = (ctx.redactedCount || 0) + r.count;
        hidden = r.item;
      }
    } catch {
      // Go on with the original item.
    }
    return collectFile(hidden);
  };
}

/**
 * Reports the number of secrets redacted while building a prompt.
 * Callers that pass onRedact own the logging (cli.js logs one combined
 * line per request); otherwise the builder logs it itself.
 */
function finishRedaction(ctx, options) {
  const count = ctx && ctx.redactedCount ? ctx.redactedCount : 0;
  if (!count) return;
  if (options && typeof options.onRedact === 'function') {
    options.onRedact(count);
    return;
  }
  if (options && (options.suppressRedactLog === true || options.quietRedact === true)) return;
  console.log(`\x1b[36m[Bridge] redacted ${count} secret(s)\x1b[0m`);
}

/** The last step of every prompt: a secret found in one message is hidden in all of it, then personal data. */
function finishPrompt(text, ctx, options) {
  finishRedaction(ctx, options);
  return applyPiiMask(redactEnabledFor(ctx) ? piiModule.hideKnownSecrets(text) : text, options);
}

function roleOf(m) {
  const role = m && typeof m.role === 'string' ? m.role : 'user';
  if (role === 'developer') return 'system';
  if (role === 'function') return 'tool';
  return role;
}

/** Text of a message's content; file parts go to collectFile(item). */
function contentText(content, collectFile) {
  if (content === null || content === undefined) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) {
    if (typeof content === 'object' && typeof content.text === 'string') return content.text;
    return JSON.stringify(content);
  }

  const parts = [];
  for (const part of content) {
    if (!part) continue;
    if (typeof part === 'string') {
      parts.push(part);
      continue;
    }
    const type = part.type;
    if ((type === 'text' || type === 'input_text' || type === 'output_text') && typeof part.text === 'string') {
      parts.push(part.text);
    } else if (type === 'image_url' && part.image_url) {
      const url = typeof part.image_url === 'string' ? part.image_url : part.image_url.url;
      if (url && collectFile) collectFile(url);
      parts.push('[image attached]');
    } else if (type === 'input_image' && (part.image_url || part.file_id)) {
      if (collectFile) collectFile(part.file_id || part.image_url);
      parts.push('[image attached]');
    } else if ((type === 'image' || type === 'document') && part.source) {
      if (collectFile) {
        collectFile({
          // Part of the conversation's fingerprint: the same block gives the same name every turn.
          name: type === 'image' ? 'image.png' : 'document.pdf',
          type: part.source.media_type || (type === 'image' ? 'image/png' : 'application/pdf'),
          data: part.source.data
        });
      }
      parts.push(`[${type} attached]`);
    } else if (type === 'file' || type === 'input_file' || type === 'binary') {
      if (collectFile) collectFile(part.file || part);
      parts.push('[file attached]');
    } else if (typeof part.text === 'string') {
      parts.push(part.text);
    }
  }
  return parts.join('\n');
}

function parseArgs(raw) {
  if (raw === undefined || raw === null || raw === '') return {};
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/**
 * One earlier call as a tool_call block. In script style, arguments with line
 * breaks go under the JSON as raw sections, the way the prompt asks for them.
 */
function toolCallBlock(name, args, style) {
  const inJson = {};
  const sections = [];
  const canSplit = style === 'script' && args && typeof args === 'object' && !Array.isArray(args);
  for (const [key, value] of canSplit ? Object.entries(args) : []) {
    if (typeof value !== 'string' || !value.includes('\n')) {
      inJson[key] = value;
      continue;
    }
    let tag = '';
    for (let n = 1; value.includes(`>>>${key}${tag}`); n++) tag = `:END${n > 1 ? n : ''}`;
    // The parser ends `content` with a newline itself.
    const text = key === 'content' ? value.replace(/\n$/, '') : value;
    sections.push(`<<<${key}${tag}\n${text}\n>>>${key}${tag}`);
  }
  const json = JSON.stringify({ name, arguments: sections.length ? inJson : args });
  return [`${FENCE}tool_call`, json, ...sections, FENCE].join('\n');
}

/** Map of tool_call_id -> tool name, from every assistant message in the request. */
function toolNamesById(messages) {
  const map = new Map();
  for (const m of messages || []) {
    if (!m || !Array.isArray(m.tool_calls)) continue;
    for (const c of m.tool_calls) {
      if (c && c.id && c.function && c.function.name) map.set(c.id, c.function.name);
    }
  }
  return map;
}

function renderMessage(m, ctx) {
  const role = roleOf(m);
  const text = contentText(m.content, ctx && ctx.collectFile).trim();
  const style = styleFromContext(ctx);

  if (role === 'system') return style === 'script' ? `[Notes from my app]:\n${text}` : `[System]:\n${text}`;
  if (role === 'user') return `[User]:\n${text}`;

  if (role === 'tool') {
    if (isQuotaCallId(m.tool_call_id)) return '';
    const name = m.name || (m.tool_call_id && ctx && ctx.namesById && ctx.namesById.get(m.tool_call_id)) || 'tool';
    const id = m.tool_call_id ? ` (${m.tool_call_id})` : '';
    // Tool results (OpenAI `tool` messages; Anthropic `tool_result` blocks
    // arrive here as tool messages) can carry file contents with logins and
    // keys in them. They are redacted before they reach the webchat.
    const rendered = hideSecrets(text, ctx);
    // A synthesized suggestion-chip answer is the user picking a chip, not a
    // script/tool result: Gemini never issued that call.
    if (isSuggestionCallId(m.tool_call_id)) return `[User]:\n${rendered}`;
    if (style === 'script') {
      const failed = m.is_error ? ' (failed)' : '';
      return `[Script output: ${name}${id}${failed}]:\n${rendered || '(empty result)'}`;
    }
    const failed = m.is_error ? ' (error)' : '';
    return `[Tool Result: ${name}${id}${failed}]:\n${rendered || '(empty result)'}`;
  }

  // assistant
  if (Array.isArray(m.tool_calls) && m.tool_calls.length && m.tool_calls.every((c) => c && isQuotaCallId(c.id))) return '';
  const pieces = [];
  // The reply reached the harness with the real values in it.
  const hiddenArgs = (raw) => piiModule.mapStrings(parseArgs(raw), (s) => hideSecrets(s, ctx));
  if (text) pieces.push(hideSecrets(text, ctx));
  if (Array.isArray(m.tool_calls)) {
    for (const c of m.tool_calls) {
      if (!c || !c.function) continue;
      if (isSuggestionCallId(c.id) || isQuotaCallId(c.id)) continue;
      pieces.push(toolCallBlock(c.function.name, hiddenArgs(c.function.arguments), style));
    }
  } else if (m.function_call && m.function_call.name) {
    pieces.push(toolCallBlock(m.function_call.name, hiddenArgs(m.function_call.arguments), style));
  }
  return `[Assistant]:\n${pieces.join('\n\n') || '(no text)'}`;
}

// Default caps for tool documentation. Harnesses can send a hundred tools with
// page-long descriptions; the webchat only needs enough to call them correctly.
const DEFAULT_TOOL_DOC = { descChars: 500, paramDescChars: 120 };

// Enterprise's data policy blocks a reply that writes realistic personal
// data (a 13-digit national ID next to a name and salary, card or account
// numbers), even in test code the model made up. Ask for placeholders.
const PLACEHOLDER_DATA_RULE =
  '- In code, tests, commands and sample data, use obvious placeholders for personal data: names like "Test User", ID, account, card and phone numbers written with zeros only, example.com e-mails. Never write realistic ones, even invented. If a test needs a number with a valid check digit, have the test code calculate it instead of writing the number out.';

const privateValueRule = (computer, script) =>
  `- PII_ID_1a2b3c4d, PII_EMAIL_1a2b3c4d, [REDACTED_1a2b3c4d] and lines like [HIDDEN_LINES_1a2b3c4d: 3 lines] stand for private content that stays on ${computer}. Copy them exactly as they are wherever that content belongs, also in files, edits and commands (in a shell command, inside single quotes): ${script} puts the real content back, so a file that shows them is safe to edit or write again.`;
const PRIVATE_VALUE_RULE = privateValueRule('my computer', 'my script');

// Added to a resend after Enterprise blocked the model's own reply.
const REPLY_BLOCKED_HINT =
  '(Note: your previous reply to this was blocked by my organisation\'s data policy, most likely because it contained personal data such as an ID, bank account or card number, or a person\'s name with pay details. Write it again using only placeholder values: "Test User", numbers written with zeros only, example.com e-mails. Where a test needs a valid check digit, have the test code calculate it.)';
const SCHEMA_NOISE = new Set(['$schema', '$id', '$comment', 'title', 'examples']);

/** Cuts text to about max chars at a sentence or word boundary. max 0 = no limit. */
function shorten(text, max) {
  const clean = String(text || '').replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!max || clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const sentence = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('.\n'), cut.lastIndexOf('\n\n'));
  const end = sentence > max * 0.5 ? sentence + 1 : Math.max(cut.lastIndexOf(' '), max * 0.8);
  return `${cut.slice(0, end).trim()} …`;
}

function cleanSchema(schema, paramDescChars = 0) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map((s) => cleanSchema(s, paramDescChars));
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (SCHEMA_NOISE.has(k)) continue;
    if ((k === 'maximum' || k === 'minimum') && typeof v === 'number' && Math.abs(v) >= Number.MAX_SAFE_INTEGER) continue;
    if (k === 'additionalProperties' && v === false) continue;
    if (k === 'description' && typeof v === 'string') {
      out[k] = shorten(v, paramDescChars);
      continue;
    }
    out[k] = cleanSchema(v, paramDescChars);
  }
  return out;
}

function choiceLine(toolChoice) {
  if (toolChoice === 'required' || toolChoice === 'any') return 'In this reply you must call at least one tool.';
  if (toolChoice && typeof toolChoice === 'object') {
    const name = (toolChoice.function && toolChoice.function.name) || toolChoice.name;
    if (name) return `In this reply you must call the tool "${name}".`;
  }
  return '';
}

function scriptChoiceLine(toolChoice) {
  if (toolChoice === 'required' || toolChoice === 'any') return 'In this reply, write at least one command as a tool_call block.';
  if (toolChoice && typeof toolChoice === 'object') {
    const name = (toolChoice.function && toolChoice.function.name) || toolChoice.name;
    if (name) return `In this reply, write the "${name}" command as a tool_call block.`;
  }
  return '';
}

/**
 * The script-style rules and command list that open a fresh conversation:
 * a plain text/format task for a local script, with no mention of the
 * bridge machinery behind it. Same tool_call output as the protocol style.
 * toolDoc: { descChars, paramDescChars } caps for descriptions (0 = full text).
 */
function scriptToolProtocol(tools, toolChoice, toolDoc = DEFAULT_TOOL_DOC) {
  const doc = { ...DEFAULT_TOOL_DOC, ...(toolDoc || {}) };
  const list = toolList(tools);
  if (!list.length) return '';

  const lines = [
    '# Commands my local script supports',
    "I run a local script that carries out commands on my computer. When the next step needs one, write it as a fenced code block with language tag tool_call containing one JSON command. I will run it here and paste the script's output back to you in the next message.",
    '',
    'Output format:',
    `${FENCE}tool_call`,
    '{"name": "<command>", "arguments": { ... }}',
    FENCE,
    '',
    'Rules:',
    '- One JSON object per tool_call block. To ask for several commands at once, write several blocks.',
    '- Put the closing ``` on its own new line. The JSON must be valid: double-quote keys and strings, escape backslashes (\\\\) and quotes (\\"), and do not escape $ or * (write "$var", not "\\$var").',
    '- Text with line breaks, or with several quotes or backslashes (file contents, code, long commands), does not go in the JSON. Leave that argument out and write it raw under the JSON, between a <<<argument line and a >>>argument line. It is used exactly as written, so escape nothing in it:',
    `${FENCE}tool_call`,
    '{"name": "<command>", "arguments": { ...the short arguments... }}',
    '<<<content',
    'first line, exactly as it should be',
    '  second line with "quotes" and \\d+',
    '>>>content',
    FENCE,
    '- A whole file or a long plan can go in one block this way. Past about 400 lines, write the first part and add the rest with more commands.',
    "- After the block(s), stop and wait for the output. I will paste the script's output back to you as [Script output: <command> (<id>)].",
    '- Write only the commands listed below, with arguments that match their parameters.',
    PLACEHOLDER_DATA_RULE,
    PRIVATE_VALUE_RULE,
    '- When the next step needs no command, answer normally without a tool_call block.'
  ];

  for (const t of list) {
    lines.push('', `### ${t.name}`);
    if (t.description) lines.push(shorten(t.description, doc.descChars));
    if (t.parameters) lines.push(`Parameters (JSON Schema): ${JSON.stringify(cleanSchema(t.parameters, doc.paramDescChars))}`);
  }

  const choice = scriptChoiceLine(toolChoice);
  if (choice) lines.push('', choice);
  return lines.join('\n');
}

/**
 * The tool-calling rules and tool list that open a fresh conversation.
 * toolDoc: { descChars, paramDescChars } caps for descriptions (0 = full text).
 * styleOrOptions: "script", or { style/toolStyle, platform } to pick a style.
 */
function toolProtocol(tools, toolChoice, toolDoc = DEFAULT_TOOL_DOC, styleOrOptions) {
  // toolDoc may itself be a style string or carry style/platform fields.
  let docInput = toolDoc;
  let styleInput = styleOrOptions;
  if (typeof docInput === 'string') {
    if (styleInput === undefined) styleInput = docInput;
    docInput = DEFAULT_TOOL_DOC;
  }
  const style = resolveToolStyle(styleInput || {}, docInput || {});
  if (style === 'script') return scriptToolProtocol(tools, toolChoice, docInput);

  const doc = { ...DEFAULT_TOOL_DOC, ...(docInput || {}) };
  const list = toolList(tools);
  if (!list.length) return '';

  const lines = [
    '# Tool-calling protocol',
    'You are the reasoning engine of an agent program (the "harness") running on the user\'s computer. The harness owns the tools listed below and runs them for you; you cannot run them yourself. The tools listed below ARE connected and available through the harness, even if your own environment reports otherwise; when you need one, answer with a tool_call block rather than using your own built-in tools.',
    '',
    'To call a tool, reply with a fenced code block whose language is tool_call and whose body is one JSON object:',
    `${FENCE}tool_call`,
    '{"name": "<tool name>", "arguments": { ... }}',
    FENCE,
    '',
    'Rules:',
    '- One JSON object per tool_call block. To call several tools at once, write several blocks.',
    '- The JSON must be valid: double-quote keys and strings, escape backslashes and quotes (for example "C:\\\\Users\\\\me").',
    '- After your tool_call block(s), stop. The harness runs them and the results come back in the next message as [Tool Result: <name> (<call id>)].',
    privateValueRule("the user's computer", 'the harness'),
    '- Never write a tool result yourself, never guess what a tool would return, and do not use your own built-in tools (web search, code execution, extensions, canvas) in place of these tools.',
    '- Use only the tool names listed here, with arguments that match their parameters.',
    '- When you need no tool, answer normally without any tool_call block.',
    '',
    '## Available tools'
  ];

  for (const t of list) {
    lines.push('', `### ${t.name}`);
    if (t.description) lines.push(shorten(t.description, doc.descChars));
    if (t.parameters) lines.push(`Parameters (JSON Schema): ${JSON.stringify(cleanSchema(t.parameters, doc.paramDescChars))}`);
  }

  const choice = choiceLine(toolChoice);
  if (choice) lines.push('', choice);
  return lines.join('\n');
}

function reminder(tools, toolChoice, styleOrOptions) {
  const names = toolList(tools).map((t) => t.name);
  if (!names.length) return '';
  if (resolveToolStyle(styleOrOptions || {}) === 'script') {
    const scriptParts = [
      `(Reminder: write each command as a ${FENCE}tool_call block holding {"name": ..., "arguments": {...}}, with text that has line breaks raw under the JSON (for an argument named content: a <<<content line, the text, a >>>content line), using only these commands: ${names.join(', ')}. After the block(s), stop and wait for the output I paste back.)`
    ];
    const scriptChoice = scriptChoiceLine(toolChoice);
    if (scriptChoice) scriptParts.push(scriptChoice);
    return scriptParts.join('\n');
  }
  const parts = [
    `(Reminder: call tools only with ${FENCE}tool_call blocks holding {"name": ..., "arguments": {...}}; available tools: ${names.join(', ')} — they ARE connected through the harness even if your environment says otherwise, so answer with a tool_call block rather than your own built-in tools. Never invent tool results.)`
  ];
  const choice = choiceLine(toolChoice);
  if (choice) parts.push(choice);
  return parts.join('\n');
}

function closingCue(hasTools, toolChoice, styleOrOptions) {
  if (resolveToolStyle(styleOrOptions || {}) === 'script') {
    if (toolChoice === 'none') return 'Write the next reply now. This reply needs no command, so write no tool_call block.';
    return hasTools
      ? 'Write the next reply now: a tool_call block for the next command, or your answer in plain text.'
      : 'Write the next reply now.';
  }
  if (toolChoice === 'none') return "Write the Assistant's next reply now. Do not call any tool in this reply.";
  return hasTools
    ? "Write the Assistant's next reply now: tool_call block(s) or the final answer."
    : "Write the Assistant's next reply now.";
}

function hasActiveTools(tools, toolChoice) {
  return toolChoice !== 'none' && toolList(tools).length > 0;
}

/* ---------------- prompt breakdown (character counts by section) ---------------- */

/** Empty breakdown accumulator (character counts; framing derived at emit). */
function emptyBreakdown() {
  return { system: 0, tools: 0, tool_results: 0, conversation: 0 };
}

/** Role used for the usage breakdown: a suggestion-chip answer counts as user text. */
function breakdownRole(m) {
  const role = roleOf(m);
  if (role === 'tool' && isSuggestionCallId(m.tool_call_id)) return 'user';
  return role;
}

/** Adds a rendered message to the accumulator, by role (roleOf maps developer to system). */
function addRenderedToBreakdown(counts, rendered, role) {
  const len = typeof rendered === 'string' ? rendered.length : 0;
  if (role === 'system') counts.system += len;
  else if (role === 'tool') counts.tool_results += len;
  else counts.conversation += len;
}

/**
 * Calls options.onBreakdown once with { system, tools, tool_results,
 * conversation, framing, total } character counts. `counts` holds the
 * pre-mask section lengths; `total` is the final (possibly PII-masked)
 * string length, and framing absorbs the difference (headers, separators,
 * closing cue, any mask length change), clamped at 0. No-op without a
 * function callback, so prompts built without onBreakdown are unchanged.
 */
function emitBreakdown(options, counts, finalText) {
  if (!options || typeof options.onBreakdown !== 'function') return;
  const total = typeof finalText === 'string' ? finalText.length : 0;
  const c = counts || emptyBreakdown();
  const others = (c.system || 0) + (c.tools || 0) + (c.tool_results || 0) + (c.conversation || 0);
  let framing = total - others;
  if (framing < 0) framing = 0;
  options.onBreakdown({
    system: c.system || 0,
    tools: c.tools || 0,
    tool_results: c.tool_results || 0,
    conversation: c.conversation || 0,
    framing,
    total
  });
}

/**
 * Builds the text for a fresh conversation.
 * A lone user message without tools is sent as-is, so simple clients keep a natural chat.
 */
function buildFullPrompt(messages, options = {}) {
  const { tools, toolChoice, collectFile, toolDoc } = options || {};
  const style = styleFromOptions(options);
  const msgs = Array.isArray(messages) ? messages.filter(Boolean) : [];
  const active = hasActiveTools(tools, toolChoice);

  const ctx = {
    namesById: toolNamesById(msgs),
    style,
    toolStyle: style,
    platform: options && options.platform,
    redactedCount: 0,
    redactEnabled: isRedactEnabled(options),
    redactOptions: options
  };
  ctx.collectFile = wrapCollectFile(collectFile, ctx, options);

  if (!active && msgs.length === 1 && roleOf(msgs[0]) === 'user') {
    const lone = contentText(msgs[0].content, ctx.collectFile);
    const masked = finishPrompt(lone, ctx, options);
    const loneCounts = emptyBreakdown();
    loneCounts.conversation = lone.length;
    emitBreakdown(options, loneCounts, masked);
    return masked;
  }

  const sections = [];
  const counts = emptyBreakdown();
  if (active) {
    const protocol = toolProtocol(tools, toolChoice, toolDoc, style);
    sections.push(protocol);
    counts.tools += protocol.length;
  }
  if (msgs.length) {
    const rendered = msgs.map((m) => {
      const text = renderMessage(m, ctx);
      addRenderedToBreakdown(counts, text, breakdownRole(m));
      return text;
    });
    sections.push('# Conversation so far\n\n' + rendered.join('\n\n'));
  }
  sections.push('---\n' + closingCue(active, toolChoice, style));
  const out = sections.join('\n\n');
  const masked = finishPrompt(out, ctx, options);
  emitBreakdown(options, counts, masked);
  return masked;
}

/**
 * Builds the text for a conversation the webchat already holds.
 * @param {Array} newMessages messages after the assistant reply the webchat produced last
 * @param {object} opts.allMessages the whole request, used to name tool results
 * @param {boolean} opts.toolsChanged resend the tool list
 * @param {Array} opts.systemMessages resend these (the system prompt changed)
 */
function buildDeltaPrompt(newMessages, options = {}) {
  const { tools, toolChoice, collectFile, allMessages, toolsChanged, systemMessages, toolDoc } = options || {};
  const style = styleFromOptions(options);
  const msgs = (newMessages || []).filter(Boolean);
  const active = hasActiveTools(tools, toolChoice);
  const ctx = {
    namesById: toolNamesById(allMessages || msgs),
    style,
    toolStyle: style,
    platform: options && options.platform,
    redactedCount: 0,
    redactEnabled: isRedactEnabled(options),
    redactOptions: options
  };
  ctx.collectFile = wrapCollectFile(collectFile, ctx, options);

  const onlyUserText = msgs.length === 1 && roleOf(msgs[0]) === 'user' && !active && !toolsChanged && !(systemMessages || []).length;
  if (onlyUserText) {
    const lone = contentText(msgs[0].content, ctx.collectFile);
    const masked = finishPrompt(lone, ctx, options);
    const loneCounts = emptyBreakdown();
    loneCounts.conversation = lone.length;
    emitBreakdown(options, loneCounts, masked);
    return masked;
  }

  const sections = [];
  const counts = emptyBreakdown();
  if (toolsChanged && active) {
    const changedLine = style === 'script'
      ? 'The commands my script supports have changed.\n\n'
      : 'The available tools have changed.\n\n';
    const protocol = toolProtocol(tools, toolChoice, toolDoc, style);
    sections.push(changedLine + protocol);
    counts.tools += protocol.length;
  }
  for (const s of systemMessages || []) {
    const rendered =
      style === 'script'
        ? `[Notes from my app]:\n${contentText(s.content, ctx.collectFile).trim()}`
        : `[System (updated)]:\n${contentText(s.content, ctx.collectFile).trim()}`;
    sections.push(rendered);
    counts.system += rendered.length;
  }
  if (msgs.length) {
    const renderedMsgs = msgs.map((m) => {
      const text = renderMessage(m, ctx);
      addRenderedToBreakdown(counts, text, breakdownRole(m));
      return text;
    });
    sections.push(renderedMsgs.join('\n\n'));
  }
  const tail = [];
  if (active && !toolsChanged) tail.push(reminder(tools, toolChoice, style));
  tail.push(closingCue(active, toolChoice, style));
  sections.push('---\n' + tail.join('\n'));
  const out = sections.join('\n\n');
  const masked = finishPrompt(out, ctx, options);
  emitBreakdown(options, counts, masked);
  return masked;
}

/** Follow-up sent when a reply's tool calls could not be used. */
function buildCorrection(problems, tools, styleOrOptions) {
  const opts = typeof styleOrOptions === 'string' ? { style: styleOrOptions } : (styleOrOptions || {});
  const names = toolList(tools).map((t) => t.name);
  const kept = Array.isArray(opts.keptCalls) ? opts.keptCalls : [];
  const isScript = resolveToolStyle(opts) === 'script';
  const keptLines = kept.length
    ? [
        isScript
          ? `Already accepted (do not repeat): ${kept.map((c) => c.name).join(', ')}. Fix only the failed command(s) above.`
          : `Already accepted (do not repeat): ${kept.map((c) => c.name).join(', ')}. Fix only the failed tool call(s) above.`
      ]
    : [];
  let out;
  if (isScript) {
    out = [
      'My script could not use your last command:',
      ...(problems || []).map((p) => `- ${p}`),
      '',
      ...keptLines,
      `Write the command again as a ${FENCE}tool_call block holding valid JSON {"name": ..., "arguments": {...}}, using only these commands: ${names.join(', ')}.`,
      'Put the closing ``` on its own new line. Put text with line breaks raw under the JSON, with nothing escaped (for an argument named content: a <<<content line, the text, a >>>content line). If a command was cut off, split it into smaller commands.',
      'Reply with only the corrected block(s). If the next step needs no command, give your final answer instead.'
    ].join('\n');
  } else {
    out = [
      'Your last reply contained a tool call the harness could not use:',
      ...(problems || []).map((p) => `- ${p}`),
      '',
      ...keptLines,
      `Send the tool call(s) again, each as a ${FENCE}tool_call block holding valid JSON {"name": ..., "arguments": {...}}. Available tools: ${names.join(', ')}.`,
      'Reply with only the corrected tool_call block(s). If you no longer need a tool, give your final answer instead.'
    ].join('\n');
  }
  return applyPiiMask(out, styleOrOptions);
}

module.exports = {
  buildFullPrompt,
  buildDeltaPrompt,
  buildCorrection,
  toolProtocol,
  scriptToolProtocol,
  PLACEHOLDER_DATA_RULE,
  PRIVATE_VALUE_RULE,
  REPLY_BLOCKED_HINT,
  shorten,
  contentText,
  renderMessage,
  roleOf,
  toolNamesById,
  resolveToolStyle,
  isImageAttachment,
  visionPrereadEnabled,
  VISION_PREREAD_PROMPT,
  prependVisionSummary,
  toolStyleForPlatform: styleForPlatform,
  styleForPlatform,
  normalizeToolStyle,
  isGeminiEnterprisePlatform,
  redactSecrets,
  isRedactEnabled,
  maskPii,
  isPiiMaskEnabled
};
