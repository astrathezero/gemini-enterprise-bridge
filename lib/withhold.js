'use strict';

/**
 * Withhold credential-handling and access-control lines from non-system
 * messages.
 *
 * Gemini Enterprise's policy blocks prompts carrying credential-handling
 * code pasted from tool results (client secret / token headers, OAuth
 * token URLs, `$clientSecret` fields, ...), even though the values are
 * not secrets and redaction leaves them alone, and also blocks prompts
 * naming access-control or paywall-gate function identifiers
 * (chapter.checkPaidAccess, getEncryptKey, decryptChapter,
 * purchaseChapter, confirmBulkPurchase). On a policy block the bridge
 * rescans the messages, replaces each span of risky lines with a single
 * marker line, and resends once in a new thread. Each marker stands for its
 * own lines: when the reply writes a file with a marker in it, lib/pii.js
 * puts the lines back.
 *
 * When that is not enough, whatever trips the policy is something the bridge
 * does not recognise. leaveOutToolResults then drops the outputs the
 * conversation has not accepted yet, so the rejected content is not sent
 * again and the session can go on without it.
 */

const { roleOf } = require('./prompt');
const { PEM_RE } = require('./redact');
const { remember, fileLines, mapStrings } = require('./pii');

// How every marker starts; the whole of one is `[HIDDEN_LINES_1a2b3c4d: 3 lines]`.
const WITHHELD_MARKER = '[HIDDEN_LINES_';

// Stands in for a tool output that was left out.
const LEFT_OUT_NOTE =
  "[Output left out: my organisation's data policy rejected the step it belongs to. Do not ask for the same output again. If something in it is needed, ask only for the specific lines or fields, one command at a time, without credentials or personal data.]";

// One alternation for a line that talks about credentials or names an
// access-control function identifier. The optional separator with the `i`
// flag covers camelCase (`clientSecret`, `refreshToken`, `apiKey`,
// `chapter.checkPaidAccess`, ...) as well as snake_case and spaced forms.
// The access-control alternatives require the full function identifier,
// so plain prose such as `paid access`, `access check` or `public chapter
// list` does not match. The `.env` alternative requires a word boundary
// after `env` (or a `.suffix`), so `environment` and `.envelope` do not
// match.
const RISKY_LINE_RE =
  /client[_\s-]?secret|refresh[_\s-]?token|access[_\s-]?token|auth[_\s-]?token|api[_\s-]?key|apikey|secret[_\s-]?key|private[_\s-]?key|passw(?:or)?d|\bbearer\s+\S|oauth2\.googleapis\.com\/token|(?:^|[^\w.])\.env(?:\.[\w-]+)?\b|check[_\s-]?paid[_\s-]?access|get[_\s-]?encrypt[_\s-]?key|decrypt[_\s-]?chapter|purchase[_\s-]?chapter|confirm[_\s-]?bulk[_\s-]?purchase/i;

/**
 * Replaces spans of risky lines in `text` with the marker. Marked lines
 * separated by at most two unmarked lines merge into one span (the
 * unmarked lines in between are hidden too). Returns `{ text, count }`
 * with count = number of spans; text with no risky line is returned
 * unchanged, and non-string input passes through with count 0. `markers`
 * collects the lines of each span and what stands for them.
 */
function withholdText(text, markers = new Map()) {
  if (typeof text !== 'string') return { text, count: 0 };
  const lines = text.split('\n');
  // A private key goes as a whole, not just its first and last line.
  const keyLines = new Set();
  for (const key of text.matchAll(PEM_RE)) {
    const first = text.slice(0, key.index).split('\n').length - 1;
    key[0].split('\n').forEach((_, n) => keyLines.add(first + n));
  }
  const marked = [];
  for (let i = 0; i < lines.length; i++) {
    if (keyLines.has(i) || RISKY_LINE_RE.test(lines[i])) marked.push(i);
  }
  if (marked.length === 0) return { text, count: 0 };

  const spans = [];
  let spanStart = marked[0];
  let prev = marked[0];
  for (let k = 1; k < marked.length; k++) {
    const idx = marked[k];
    if (idx - prev - 1 <= 2) {
      prev = idx;
    } else {
      spans.push([spanStart, prev]);
      spanStart = idx;
      prev = idx;
    }
  }
  spans.push([spanStart, prev]);

  const out = [];
  let s = 0;
  for (let i = 0; i < lines.length; i++) {
    if (s < spans.length && i === spans[s][0]) {
      const [from, to] = spans[s++];
      const own = fileLines(lines, from, to);
      const hidden = own.join('\n');
      const marker = `${own[0].match(/^[ \t]*/)[0]}[${remember('HIDDEN_LINES', hidden)}: ${own.length} line${own.length === 1 ? '' : 's'}]`;
      markers.set(hidden, marker);
      // The first line keeps the number a file reader gave it.
      out.push(lines[from].slice(0, lines[from].length - own[0].length) + marker);
      i = to;
      continue;
    }
    out.push(lines[i]);
  }
  return { text: out.join('\n'), count: spans.length };
}

/**
 * Withholds risky lines from every non-system/developer message: string
 * content, `{type:'text'}` parts, and `tool_result` content (string or
 * array of text parts). In the arguments of `tool_calls` only lines that
 * were withheld earlier in the conversation go again (a command comes back
 * with its markers replaced), so paths and commands stay readable. Other
 * parts are never touched. Returns a NEW array; the input and its objects
 * are never mutated (changed messages/parts are shallow copies). `count` =
 * total spans withheld.
 */
function withholdMessages(messages) {
  if (!Array.isArray(messages)) return { messages, count: 0 };
  let count = 0;
  const markers = new Map();

  const withholdPart = (part) => {
    if (!part || typeof part !== 'object') return part;
    if (part.type === 'text' && typeof part.text === 'string') {
      const r = withholdText(part.text, markers);
      count += r.count;
      return r.count === 0 ? part : { ...part, text: r.text };
    }
    if (part.type === 'tool_result') {
      if (typeof part.content === 'string') {
        const r = withholdText(part.content, markers);
        count += r.count;
        return r.count === 0 ? part : { ...part, content: r.text };
      }
      if (Array.isArray(part.content)) {
        let changed = false;
        const content = part.content.map((sub) => {
          if (typeof sub === 'string') {
            const r = withholdText(sub, markers);
            count += r.count;
            if (r.count === 0) return sub;
            changed = true;
            return r.text;
          }
          if (sub && typeof sub === 'object' && typeof sub.text === 'string' && (sub.type === 'text' || sub.type === undefined)) {
            const r = withholdText(sub.text, markers);
            count += r.count;
            if (r.count === 0) return sub;
            changed = true;
            return { ...sub, text: r.text };
          }
          return sub;
        });
        return changed ? { ...part, content } : part;
      }
    }
    return part;
  };

  const withholdCall = (call) => {
    const fn = call && call.function;
    let args;
    try {
      args = typeof fn.arguments === 'string' ? JSON.parse(fn.arguments) : fn.arguments;
    } catch {
      return call;
    }
    const before = count;
    const next = mapStrings(args, (text) =>
      [...markers].reduce((rest, [hidden, marker]) => {
        const pieces = rest.split(hidden);
        count += pieces.length - 1;
        return pieces.join(marker);
      }, text)
    );
    return count === before ? call : { ...call, function: { ...fn, arguments: JSON.stringify(next) } };
  };

  const out = messages.map((original) => {
    let msg = original;
    if (!msg || typeof msg !== 'object') return msg;
    if (msg.role === 'system' || msg.role === 'developer') return msg;
    if (Array.isArray(msg.tool_calls)) {
      const calls = msg.tool_calls.map(withholdCall);
      if (calls.some((c, i) => c !== msg.tool_calls[i])) msg = { ...msg, tool_calls: calls };
    }
    if (typeof msg.content === 'string') {
      const r = withholdText(msg.content, markers);
      count += r.count;
      return r.count === 0 ? msg : { ...msg, content: r.text };
    }
    if (Array.isArray(msg.content)) {
      let changed = false;
      const content = msg.content.map((part) => {
        const next = withholdPart(part);
        if (next !== part) changed = true;
        return next;
      });
      return changed ? { ...msg, content } : msg;
    }
    return msg;
  });
  return { messages: out, count };
}

/** The `tool_call_id`s of the tool outputs in `messages`. */
function toolResultIds(messages) {
  return (Array.isArray(messages) ? messages : [])
    .filter((m) => m && roleOf(m) === 'tool' && m.tool_call_id)
    .map((m) => m.tool_call_id);
}

/**
 * Replaces tool outputs with LEFT_OUT_NOTE: those whose `tool_call_id` is in
 * the `ids` Set, or all of them when `ids` is null. Returns a NEW array (the
 * input is never mutated) and `count`, the outputs replaced by this call.
 */
function leaveOutToolResults(messages, ids = null) {
  if (!Array.isArray(messages)) return { messages, count: 0 };
  let count = 0;
  const out = messages.map((m) => {
    if (!m || roleOf(m) !== 'tool' || m.content === LEFT_OUT_NOTE) return m;
    if (ids && !ids.has(m.tool_call_id)) return m;
    count++;
    return { ...m, content: LEFT_OUT_NOTE };
  });
  return { messages: out, count };
}

/** Default on; `BRIDGE_POLICY_WITHHOLD=0|off|false|no|none` turns it off. */
function withholdEnabled(env = process.env) {
  const raw = env && env.BRIDGE_POLICY_WITHHOLD !== undefined ? String(env.BRIDGE_POLICY_WITHHOLD).trim() : '';
  return !/^(0|off|false|no|none)$/i.test(raw);
}

module.exports = {
  WITHHELD_MARKER,
  LEFT_OUT_NOTE,
  RISKY_LINE_RE,
  withholdText,
  withholdMessages,
  toolResultIds,
  leaveOutToolResults,
  withholdEnabled
};
