'use strict';

/**
 * Follow-up suggestion chips shown by Gemini Enterprise after an answer,
 * and the quota-cooldown question, turned into harness-shaped tool calls
 * or plain text. Pure helpers shared by cli.js and lib/prompt.js.
 */

const SUGGESTION_ID_TAG = 'sugg';
const QUOTA_ID_TAG = 'quota';

function suggestionsMode(env = process.env) {
  const raw = env && typeof env === 'object' ? env.BRIDGE_SUGGESTIONS : undefined;
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return v === 'question' || v === 'text' || v === 'off' ? v : 'question';
}

function suggestionsWaitMs(env = process.env) {
  const raw = env && typeof env === 'object' ? parseInt(env.BRIDGE_SUGGESTIONS_WAIT_MS || '', 10) : NaN;
  if (!Number.isFinite(raw)) return 2500;
  return Math.min(10000, Math.max(0, raw));
}

function parseMaybeJson(value) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function findQuestionTool(tools) {
  if (!Array.isArray(tools)) return false;
  for (const tool of tools) {
    if (!tool || typeof tool !== 'object') continue;
    const fn = tool.function && typeof tool.function === 'object' ? tool.function : null;
    const name = (fn && fn.name) || tool.name;
    if (name !== 'question') continue;
    let paramsRaw;
    if (fn && fn.parameters !== undefined) paramsRaw = fn.parameters;
    else if (fn && fn.input_schema !== undefined) paramsRaw = fn.input_schema;
    else if (tool.parameters !== undefined) paramsRaw = tool.parameters;
    else paramsRaw = tool.input_schema;
    const params = parseMaybeJson(paramsRaw);
    if (params && typeof params === 'object' && params.properties && typeof params.properties === 'object' && params.properties.questions) {
      return true;
    }
  }
  return false;
}

function isSuggestionCallId(id) {
  return typeof id === 'string' && /^(call_|toolu_)sugg/.test(id);
}

function isQuotaCallId(id) {
  return typeof id === 'string' && /^(call_|toolu_)quota/.test(id);
}

function shortLabel(text) {
  const clean = String(text == null ? '' : text).trim();
  if (clean.length <= 40) return clean;
  const cut = clean.slice(0, 40);
  const boundary = cut.lastIndexOf(' ');
  const base = (boundary > 0 ? cut.slice(0, boundary) : cut).trim();
  return `${base}…`;
}

function uniqueLabels(suggestions) {
  const seen = new Set();
  const labels = [];
  for (const s of suggestions || []) {
    let label = shortLabel(s);
    if (!label) label = String(s == null ? '' : s).trim();
    let candidate = label;
    let n = 2;
    while (seen.has(candidate)) {
      candidate = `${label} (${n})`;
      n += 1;
    }
    seen.add(candidate);
    labels.push(candidate);
  }
  return labels;
}

function buildQuestionArgs(suggestions) {
  const list = Array.isArray(suggestions) ? suggestions : [];
  const labels = uniqueLabels(list);
  return {
    questions: [
      {
        question: 'Gemini ถามต่อ: เลือกขั้นต่อไป',
        header: 'Next step',
        options: list.map((s, i) => ({ label: labels[i], description: s })),
        multiple: false
      }
    ]
  };
}

function appendSuggestionsText(content, suggestions) {
  const list = (Array.isArray(suggestions) ? suggestions : []).filter((s) => typeof s === 'string' && s.trim());
  if (!list.length) return content == null ? '' : String(content);
  const body = `**คำแนะนำต่อจาก Gemini:**\n${list.map((s) => `- ${s}`).join('\n')}`;
  const base = content == null ? '' : String(content);
  return base ? `${base}\n\n${body}` : body;
}

/* ---------------- quota cooldown question ---------------- */

const QUOTA_RESET_LABEL = 'Reset & retry now';
const QUOTA_WAIT_LABEL = 'Keep waiting';
const QUOTA_SWITCH_LABEL = 'Move to the other account';

/** `otherAccount` names an account with quota left that can take the conversation over. */
function buildQuotaQuestionArgs(message, { otherAccount = null } = {}) {
  return {
    questions: [
      {
        question: `${message == null ? '' : String(message)}\n\n${
          otherAccount ? 'ให้ทำอย่างไรกับบทสนทนานี้?' : 'ล้าง cooldown แล้วส่งใหม่เลยไหม?'
        }`,
        header: 'Quota cooldown',
        options: [
          ...(otherAccount
            ? [
                {
                  label: QUOTA_SWITCH_LABEL,
                  description: `เปิดแชตใหม่ในบัญชี ${otherAccount} แล้วส่งบทสนทนานี้ไปทั้งหมดหนึ่งครั้ง จากนั้นคุยต่อในบัญชีนั้น`
                }
              ]
            : []),
          {
            label: QUOTA_RESET_LABEL,
            description: 'ล้าง cooldown ของ bridge แล้วส่งคำขอเดิมไปที่ Gemini ทันที (ถ้า quota ยังหมดจะเจอการ์ด quota อีกครั้ง)'
          },
          {
            label: QUOTA_WAIT_LABEL,
            description: 'ไม่ส่งอะไร รอจนหมด cooldown'
          }
        ],
        multiple: false
      }
    ]
  };
}

function messageText(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (part == null) return '';
        if (typeof part === 'string') return part;
        if (typeof part === 'object') {
          if (typeof part.text === 'string') return part.text;
          if (typeof part.content === 'string') return part.content;
          if (part.content != null) return messageText(part.content);
        }
        return '';
      })
      .join('\n');
  }
  if (typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    if (typeof content.content === 'string') return content.content;
    if (content.content != null) return messageText(content.content);
  }
  return String(content);
}

function quotaAnswer(messages) {
  if (!Array.isArray(messages) || !messages.length) return null;
  const last = messages[messages.length - 1];
  if (!last || typeof last !== 'object') return null;
  const role = typeof last.role === 'string' ? last.role : '';
  if (role !== 'tool' && role !== 'function') return null;
  if (!isQuotaCallId(last.tool_call_id)) return null;
  const text = messageText(last.content).toLowerCase();
  // Exact option labels win; the answer text may also echo the question.
  if (text.includes(QUOTA_SWITCH_LABEL.toLowerCase())) return 'switch';
  if (text.includes(QUOTA_RESET_LABEL.toLowerCase())) return 'reset';
  if (text.includes(QUOTA_WAIT_LABEL.toLowerCase())) return 'wait';
  return /\breset\b/.test(text) ? 'reset' : 'wait';
}

function stripQuotaMessages(messages) {
  if (!Array.isArray(messages)) return [];
  const out = [];
  for (const m of messages) {
    if (!m || typeof m !== 'object') {
      out.push(m);
      continue;
    }
    const role = m.role;
    if ((role === 'tool' || role === 'function') && isQuotaCallId(m.tool_call_id)) continue;
    if (role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const quotaCount = m.tool_calls.filter((c) => c && isQuotaCallId(c.id)).length;
      if (quotaCount === m.tool_calls.length) continue;
      if (quotaCount > 0) {
        out.push({ ...m, tool_calls: m.tool_calls.filter((c) => !(c && isQuotaCallId(c.id))) });
        continue;
      }
    }
    out.push(m);
  }
  return out;
}

module.exports = {
  SUGGESTION_ID_TAG,
  QUOTA_ID_TAG,
  QUOTA_RESET_LABEL,
  QUOTA_WAIT_LABEL,
  QUOTA_SWITCH_LABEL,
  suggestionsMode,
  suggestionsWaitMs,
  findQuestionTool,
  isSuggestionCallId,
  isQuotaCallId,
  shortLabel,
  buildQuestionArgs,
  buildQuotaQuestionArgs,
  appendSuggestionsText,
  quotaAnswer,
  stripQuotaMessages
};
