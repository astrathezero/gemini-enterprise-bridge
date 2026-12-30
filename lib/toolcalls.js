'use strict';

/**
 * Tool-call extraction for webchat replies.
 *
 * A webchat model has no native function calling, so the bridge asks it to
 * write each call as a fenced ```tool_call block holding one JSON object.
 * Long text (a file, a plan) may follow the JSON as raw sections, where
 * nothing has to be escaped:
 *
 *   {"name": "write", "arguments": {"path": "a.js"}}
 *   <<<content
 *   const digits = /\d+/;
 *   >>>content
 *
 * This module turns the reply text back into OpenAI-style tool calls:
 *
 *   parseToolCalls(text, tools) -> { calls, content, problems }
 *
 *   calls    [{ name, arguments }]  only tools the harness offered
 *   content  the reply with the tool-call blocks removed
 *   problems what was wrong with blocks that were meant as tool calls
 *            (bad JSON, unknown tool, missing required arguments); the
 *            caller can send these back to the model and ask again
 */

// Fence languages that mean "this block is a tool call".
const CALL_LANGS = new Set([
  'tool_call',
  'tool_calls',
  'tool-call',
  'toolcall',
  'function_call',
  'functioncall',
  'tool_code',
  'tool_use'
]);

// Fence languages whose JSON may hold a tool call when it names an offered tool.
const JSON_LANGS = new Set(['', 'json', 'jsonc', 'json5']);

// Label lines that the rendered page leaves above a code block when the fence itself is lost.
const LABEL_LINE = /^[ \t]*(?:tool_call|tool_calls|tool-call|function_call|tool_code|json|jsonc|code snippet)[ \t]*$/i;

function toolList(tools) {
  if (!Array.isArray(tools)) return [];
  const out = [];
  for (const t of tools) {
    if (!t || typeof t !== 'object') continue;
    const fn = t.function && typeof t.function === 'object' ? t.function : t;
    if (typeof fn.name !== 'string' || !fn.name) continue;
    out.push({
      name: fn.name,
      description: typeof fn.description === 'string' ? fn.description : '',
      parameters: fn.parameters || fn.input_schema || fn.inputSchema || null
    });
  }
  return out;
}

function toolNames(tools) {
  return toolList(tools).map((t) => t.name);
}

// Raw text under the JSON of a tool_call block: <<<name ... >>>name, or
// <<<name:tag ... >>>name:tag when the text itself has a >>>name line.
const RAW_OPEN = /^[ \t]*<<<(([A-Za-z_][\w-]*)(?::\w+)?)[ \t]*$/;
const RAW_CLOSE = /^[ \t]*>>>([\w-]+(?::\w+)?)[ \t]*(`{3,}|~{3,})?[ \t]*$/;

/** Index just past the first complete {...} or [...] in text, or -1. Braces inside strings do not count. */
function jsonEnd(text) {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') depth++;
    else if ((ch === '}' || ch === ']') && --depth <= 0) return i + 1;
  }
  return -1;
}

/**
 * Splits text into fenced code blocks, CommonMark style (fence at line start,
 * closing fence at least as long). A tool_call block differs in two ways:
 * its closing fence may also sit right behind the JSON, and raw sections are
 * taken out of `body` into `raw` ({ argument: text }), so nothing inside them
 * can end the block. `cutOff` names a section that never ends.
 */
function findFencedBlocks(text) {
  const lines = text.split('\n');
  const starts = [];
  let pos = 0;
  for (const line of lines) {
    starts.push(pos);
    pos += line.length + 1;
  }

  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    const open = lines[i].match(/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*([^\s`]*)[^`]*$/);
    if (!open) continue;
    const isClosing = (run) => Boolean(run) && run[0] === open[1][0] && run.length >= open[1].length;
    const lang = open[2].toLowerCase();
    const isCall = CALL_LANGS.has(lang);
    let body = [];
    const raw = {};
    let section = null;
    let closed = false;
    let rest = 0; // characters behind the closing fence on its line
    let j = i;
    while (!closed && ++j < lines.length) {
      const line = lines[j];
      if (section) {
        const end = line.match(RAW_CLOSE);
        if (!end || end[1] !== section.marker) {
          section.lines.push(line);
          continue;
        }
        // A file ends with a newline; any other argument is used exactly as written.
        const isFile = section.name === 'content' && section.lines.length > 0;
        raw[section.name] = section.lines.join('\n') + (isFile ? '\n' : '');
        section = null;
        closed = isClosing(end[2]);
        continue;
      }
      const start = isCall && line.match(RAW_OPEN);
      if (start) {
        section = { marker: start[1], name: start[2], lines: [] };
        continue;
      }
      const fence = line.match(/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/);
      closed = isClosing(fence && fence[1]);
      if (closed) continue;
      body.push(line);
      if (isCall && line.includes(open[1])) {
        const json = body.join('\n');
        const end = jsonEnd(json);
        const tail = end === -1 ? null : json.slice(end).match(/^[\s}\]]*(`{3,}|~{3,})/);
        if (tail && isClosing(tail[1])) {
          closed = true;
          rest = json.length - end - tail[0].length;
          body = [json.slice(0, end)];
        }
      }
    }
    blocks.push({
      lang,
      body: body.join('\n'),
      raw,
      cutOff: section,
      start: starts[i],
      end: closed ? starts[j] + lines[j].length - rest : text.length,
      closed
    });
    i = j;
  }
  return blocks;
}

/** Finds top-level {...} spans, skipping braces inside JSON strings. */
function findJsonObjects(text) {
  const spans = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '{') continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let j = i; j < text.length; j++) {
      const ch = text[j];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          end = j + 1;
          break;
        }
      }
    }
    if (end === -1) break;
    spans.push({ start: i, end, body: text.slice(i, end) });
    i = end - 1;
  }
  return spans;
}

/**
 * Fixes slips that leave only one way to read the JSON: raw line breaks and
 * tabs inside strings, trailing commas, too many closing braces and, when the
 * block was `closed`, missing ones at the very end. Text with any other
 * mistake comes back unchanged, for JSON.parse to reject.
 */
function repairJson(text, closed) {
  const open = [];
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') out += ch + text.charAt(++i);
      else out += ch < ' ' ? JSON.stringify(ch).slice(1, -1) : ch;
      inString = ch !== '"';
      continue;
    }
    if (ch === ',' && /^\s*(?:[}\]]|$)/.test(text.slice(i + 1))) continue;
    out += ch;
    if (ch === '"') inString = true;
    else if (ch === '{') open.push('}');
    else if (ch === '[') open.push(']');
    else if (ch === '}' || ch === ']') {
      if (open.pop() !== ch) return text;
      if (!open.length) return /^[\s}\]]*$/.test(text.slice(i + 1)) ? out : text;
    }
  }
  return closed && !inString ? out + open.reverse().join('') : text;
}

/** Parses JSON as written, then with repairJson. Returns { value }, or { reason } when both fail. */
function parseJson(raw, closed) {
  const text = String(raw).trim();
  let reason = '';
  for (const candidate of [text, repairJson(text, closed)]) {
    try {
      return { value: JSON.parse(candidate) };
    } catch (err) {
      // Only what went wrong: the rest of the message is a position or a piece of the text.
      reason = err.message.split(/ in JSON\b|, (?=["'.])/)[0];
    }
  }
  return { reason };
}

function tryParseJson(raw) {
  return parseJson(raw).value;
}

/** Accepts the call shapes models tend to write and returns [{ name, rawArgs, hasArgs }]. */
function normalizeCall(obj) {
  if (Array.isArray(obj)) return obj.flatMap(normalizeCall);
  if (!obj || typeof obj !== 'object') return [];

  if (Array.isArray(obj.tool_calls)) return obj.tool_calls.flatMap(normalizeCall);
  if (obj.functionCall && typeof obj.functionCall === 'object') return normalizeCall(obj.functionCall);
  if (obj.function_call && typeof obj.function_call === 'object') return normalizeCall(obj.function_call);
  if (obj.function && typeof obj.function === 'object' && !Array.isArray(obj.function)) {
    return normalizeCall({ ...obj.function, id: obj.id });
  }

  const name =
    [obj.name, obj.tool, obj.tool_name, obj.toolName, obj.function, obj.recipient_name].find(
      (v) => typeof v === 'string' && v.trim()
    ) || null;
  if (!name) return [];

  const argKeys = ['arguments', 'args', 'parameters', 'input', 'tool_input', 'params'];
  const key = argKeys.find((k) => Object.prototype.hasOwnProperty.call(obj, k));
  return [{ name: name.trim(), rawArgs: key ? obj[key] : undefined, hasArgs: !!key }];
}

function resolveName(name, names) {
  if (names.includes(name)) return name;
  const lower = name.toLowerCase();
  const stripped = lower.replace(/^(?:functions|tools|default_api)\./, '');
  return names.find((n) => n.toLowerCase() === lower) || names.find((n) => n.toLowerCase() === stripped) || null;
}

function coerceArgs(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: {} };
  if (typeof raw === 'string') {
    const parsed = tryParseJson(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { ok: true, value: parsed };
    return { ok: false };
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) return { ok: true, value: raw };
  return { ok: false };
}

function missingRequired(args, schema) {
  if (!schema || !Array.isArray(schema.required)) return [];
  return schema.required.filter((k) => args[k] === undefined);
}

/**
 * @param {string} text   reply text from the webchat (markdown, fences restored by the extension)
 * @param {Array}  tools  OpenAI `tools` from the request; no tools means no parsing
 */
function parseToolCalls(text, tools) {
  const source = typeof text === 'string' ? text.replace(/\r\n/g, '\n') : '';
  const list = toolList(tools);
  if (!list.length || !source.trim()) {
    return { calls: [], validCalls: [], content: source.trim(), problems: [] };
  }
  const names = list.map((t) => t.name);
  const schemas = new Map(list.map((t) => [t.name, t.parameters]));

  const calls = [];
  const validCalls = [];
  const seenCalls = new Set();
  const seenValidCalls = new Set();
  const problems = [];
  const removals = [];

  // Checks one candidate object. `intended` = it sat in a tool_call block, so mistakes are reported.
  const consider = (value, intended, raw = {}) => {
    const found = normalizeCall(value);
    if (found.length !== 1 && Object.keys(raw).length) {
      problems.push('put each command that has raw text in its own tool_call block.');
      return 0;
    }
    if (intended && !found.length) problems.push('the tool_call block does not say which command to run ("name").');
    let accepted = 0;
    for (const c of found) {
      const name = resolveName(c.name, names);
      if (!name) {
        if (intended) problems.push(`"${c.name}" is not one of the available tools (${names.join(', ')}).`);
        continue;
      }
      const args = coerceArgs(c.rawArgs);
      if (!args.ok) {
        problems.push(`the arguments for "${name}" must be a JSON object.`);
        continue;
      }
      const values = { ...args.value, ...raw };
      const missing = missingRequired(values, schemas.get(name));
      const call = { name, arguments: values };
      const key = canonicalCallKey(call);
      if (missing.length) {
        problems.push(`"${name}" is missing required argument(s): ${missing.join(', ')}.`);
      } else if (!seenValidCalls.has(key)) {
        seenValidCalls.add(key);
        validCalls.push(call);
      }
      if (!seenCalls.has(key)) {
        seenCalls.add(key);
        calls.push(call);
      }
      accepted++;
    }
    return accepted;
  };

  const mentionsTool = (body) => {
    const m = body.match(/"(?:name|tool|tool_name|function)"\s*:\s*"([^"]+)"/);
    return m && resolveName(m[1], names) ? resolveName(m[1], names) : null;
  };

  // 1. Fenced blocks.
  const blocks = findFencedBlocks(source);
  let sawIntendedBlock = false;
  for (const b of blocks) {
    const intended = CALL_LANGS.has(b.lang);
    if (!intended && !JSON_LANGS.has(b.lang)) continue;
    if (intended) sawIntendedBlock = true;
    const named = mentionsTool(b.body);
    const label = `the ${named ? `"${named}" ` : ''}tool call`;
    if (b.cutOff) {
      problems.push(`${label} was cut off inside "${b.cutOff.name}" (there is no >>>${b.cutOff.marker} line).`);
      removals.push(b);
      continue;
    }
    const { value, reason } = parseJson(b.body, b.closed);
    if (value === undefined) {
      if (intended || named) {
        problems.push(`${label} block is not valid JSON${b.closed ? '' : ' (the block was not closed)'}: ${reason}.`);
        removals.push(b);
      }
      continue;
    }
    if (consider(value, intended, b.raw) > 0 || intended) removals.push(b);
  }

  // 2. No usable fenced call: the page may have dropped the fences, so look for bare JSON objects.
  if (!calls.length && !sawIntendedBlock) {
    const masked = maskSpans(source, blocks);
    for (const span of findJsonObjects(masked)) {
      const body = source.slice(span.start, span.end);
      const value = tryParseJson(body);
      if (value === undefined) {
        const named = mentionsTool(body);
        if (named) {
          problems.push(`the "${named}" tool call is not valid JSON; put it in a \`\`\`tool_call block.`);
          removals.push(span);
        }
        continue;
      }
      if (consider(value, false) > 0) removals.push(span);
    }
  }

  return { calls, validCalls, content: removeSpans(source, removals), problems: dedupe(problems) };
}

function maskSpans(text, spans) {
  let out = text;
  for (const s of spans) {
    out = out.slice(0, s.start) + ' '.repeat(s.end - s.start) + out.slice(s.end);
  }
  return out;
}

function removeSpans(text, spans) {
  if (!spans.length) return tidy(text);
  const sorted = [...spans].sort((a, b) => b.start - a.start);
  let out = text;
  for (const s of sorted) {
    let start = s.start;
    // Drop a bare label line ("tool_call", "JSON") left above the block by the page.
    const before = out.slice(0, start);
    const lastBreak = before.replace(/\n+$/, '').lastIndexOf('\n');
    const prevLine = before.replace(/\n+$/, '').slice(lastBreak + 1);
    if (LABEL_LINE.test(prevLine)) start = lastBreak + 1;
    out = out.slice(0, start) + out.slice(s.end);
  }
  return tidy(out);
}

function tidy(text) {
  return text
    .split('\n')
    .map((l) => l.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function dedupe(items) {
  return Array.from(new Set(items));
}

function sortJsonValue(value) {
  if (Array.isArray(value)) return value.map(sortJsonValue);
  if (value && typeof value === 'object') {
    const sorted = {};
    for (const k of Object.keys(value).sort()) {
      sorted[k] = sortJsonValue(value[k]);
    }
    return sorted;
  }
  return value;
}

function canonicalCallKey(call) {
  const name = call && call.name ? call.name : '';
  const args = call && call.arguments !== undefined ? call.arguments : {};
  return `${name}\0${JSON.stringify(sortJsonValue(args))}`;
}

module.exports = {
  parseToolCalls,
  canonicalCallKey,
  toolList,
  toolNames,
  findFencedBlocks,
  findJsonObjects,
  normalizeCall,
  tryParseJson
};
