'use strict';

/**
 * Anthropic Messages API <-> the bridge's internal OpenAI-shaped requests.
 * Pure functions only (cli.js owns HTTP, tabs, queueing and threads).
 *
 * translateRequest(anthropicReq) -> { payload, skippedServerTools, warnings }
 *   payload is the OpenAI-shaped request completeChat() consumes:
 *   { model, messages, tools?, tool_choice?, stop? } where assistant
 *   tool_use blocks became tool_calls (ids kept) and user tool_result
 *   blocks became role:"tool" messages, in the original order.
 *
 * toAnthropicResponse(result, context) -> Anthropic message object.
 *   result may be completeChat()'s result or an OpenAI chat.completion.
 *
 * estimateInputTokens(reqOrText) -> chars/4 estimate, the same estimate
 * used for usage.input_tokens and /v1/messages/count_tokens.
 *
 * Server-side Anthropic tools (web_search_*, bash_*, text_editor_*, ...)
 * have no input_schema and are skipped, reported in skippedServerTools.
 */

function makeId(prefix) {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}
function newMessageId() { return makeId('msg_'); }
function newToolId() { return makeId('toolu_'); }

function invalidRequest(message) {
  const err = new Error(message);
  err.status = 400;
  err.type = 'invalid_request_error';
  err.errorType = 'invalid_request_error';
  return err;
}

function isRealAnthropicModelId(modelId) {
  if (typeof modelId !== 'string') return false;
  const id = modelId.trim().toLowerCase();
  // claude-web is this bridge's own routing id (explicit, like the OpenAI
  // endpoint); real Anthropic ids such as claude-sonnet-4-20250514 are the
  // ones Anthropic clients send by default.
  return id.startsWith('claude-') && id !== 'claude-web';
}

function systemToText(system) {
  if (typeof system === 'string') return system;
  if (Array.isArray(system)) {
    let out = '';
    for (const block of system) {
      if (!block) continue; // cache_control and friends are ignored
      if (typeof block === 'string') out += block;
      else if (typeof block.text === 'string') out += block.text;
    }
    return out;
  }
  if (system && typeof system === 'object' && typeof system.text === 'string') return system.text;
  return '';
}

function imageBlockToPart(block) {
  const source = (block && block.source) || {};
  if (source.type === 'base64' && typeof source.data === 'string') {
    const media = source.media_type || source.mime_type || 'image/png';
    return { type: 'image_url', image_url: { url: `data:${media};base64,${source.data}` } };
  }
  if (source.type === 'url' && typeof source.url === 'string') {
    return { type: 'image_url', image_url: { url: source.url } };
  }
  if (source.type === 'file' && source.file_id) {
    return { type: 'input_image', file_id: source.file_id };
  }
  if (block && typeof block.url === 'string') {
    return { type: 'image_url', image_url: { url: block.url } };
  }
  return { type: 'text', text: '[image attached: unsupported image source]' };
}

function documentBlockToPart(block) {
  const source = (block && block.source) || {};
  if (source.type === 'base64' && typeof source.data === 'string') {
    const media = source.media_type || source.mime_type || 'application/pdf';
    const ext = media.includes('pdf') ? 'pdf' : 'bin';
    // Part of the conversation's fingerprint: the same block gives the same name every turn.
    return { type: 'file', file: { name: `document.${ext}`, type: media, data: source.data } };
  }
  return { type: 'text', text: '[document attached]' };
}

function partsToContent(parts) {
  if (!parts.length) return '';
  if (parts.every((p) => p && p.type === 'text')) return parts.map((p) => p.text).join('');
  return parts;
}

function toolResultContent(content) {
  if (content === null || content === undefined) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) {
    if (typeof content === 'object' && typeof content.text === 'string') return content.text;
    return JSON.stringify(content);
  }
  const parts = [];
  for (const block of content) {
    if (!block) continue;
    if (typeof block === 'string') parts.push({ type: 'text', text: block });
    else if (block.type === 'text' && typeof block.text === 'string') parts.push({ type: 'text', text: block.text });
    else if (block.type === 'image') parts.push(imageBlockToPart(block));
    else if (block.type === 'document') parts.push(documentBlockToPart(block));
    else if (typeof block.text === 'string') parts.push({ type: 'text', text: block.text });
  }
  return partsToContent(parts);
}
function translateUserMessage(msg, out) {
  const content = msg.content;
  if (typeof content === 'string') {
    out.push({ role: 'user', content });
    return;
  }
  if (!Array.isArray(content)) {
    out.push({ role: 'user', content: content === null || content === undefined ? '' : toolResultContent(content) });
    return;
  }
  let pending = [];
  const flush = () => {
    if (pending.length) out.push({ role: 'user', content: partsToContent(pending) });
    pending = [];
  };
  for (const block of content) {
    if (!block) continue;
    if (typeof block === 'string') {
      pending.push({ type: 'text', text: block });
    } else if (block.type === 'tool_result') {
      flush();
      const toolMsg = {
        role: 'tool',
        tool_call_id: block.tool_use_id || block.toolCallId || block.id || '',
        content: toolResultContent(block.content)
      };
      if (block.is_error) toolMsg.is_error = true;
      out.push(toolMsg);
    } else if (block.type === 'thinking' || block.type === 'redacted_thinking') {
      // dropped
    } else if (block.type === 'text' && typeof block.text === 'string') {
      if (block.text) pending.push({ type: 'text', text: block.text });
    } else if (block.type === 'image') {
      pending.push(imageBlockToPart(block));
    } else if (block.type === 'document') {
      pending.push(documentBlockToPart(block));
    } else if (typeof block.text === 'string') {
      pending.push({ type: 'text', text: block.text });
    }
  }
  flush();
}

function translateAssistantMessage(msg, out) {
  const texts = [];
  const toolCalls = [];
  const content = msg.content;
  if (typeof content === 'string') {
    if (content) texts.push(content);
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (!block) continue;
      if (typeof block === 'string') {
        texts.push(block);
      } else if (block.type === 'tool_use') {
        toolCalls.push({
          id: block.id || newToolId(),
          type: 'function',
          function: { name: block.name || '', arguments: JSON.stringify(block.input === undefined ? {} : block.input) }
        });
      } else if (block.type === 'thinking' || block.type === 'redacted_thinking') {
        // dropped
      } else if (typeof block.text === 'string') {
        if (block.text) texts.push(block.text);
      }
    }
  }
  if (Array.isArray(msg.tool_calls)) toolCalls.push(...msg.tool_calls);
  const text = texts.join('');
  if (!text && !toolCalls.length) return;
  const message = { role: 'assistant', content: text ? text : null };
  if (toolCalls.length) message.tool_calls = toolCalls;
  out.push(message);
}

function translateTools(tools) {
  const converted = [];
  const skippedServerTools = [];
  if (!Array.isArray(tools)) return { tools: converted, skippedServerTools };
  for (const tool of tools) {
    if (!tool || typeof tool !== 'object') continue;
    if (tool.function && typeof tool.function === 'object' && typeof tool.function.name === 'string') {
      converted.push({
        type: 'function',
        function: {
          name: tool.function.name,
          description: tool.function.description || '',
          parameters: tool.function.parameters || tool.function.input_schema || null
        }
      });
      continue;
    }
    const schema = tool.input_schema || tool.parameters || null;
    if (typeof tool.name === 'string' && tool.name && schema && typeof schema === 'object') {
      converted.push({
        type: 'function',
        function: { name: tool.name, description: typeof tool.description === 'string' ? tool.description : '', parameters: schema }
      });
      continue;
    }
    skippedServerTools.push({
      type: typeof tool.type === 'string' ? tool.type : null,
      name: typeof tool.name === 'string' ? tool.name : null,
      reason: 'server tool or tool without input_schema; cannot be offered through the webchat tool protocol'
    });
  }
  return { tools: converted, skippedServerTools };
}

function translateToolChoice(toolChoice) {
  if (toolChoice === null || toolChoice === undefined) return undefined;
  if (typeof toolChoice === 'string') {
    if (toolChoice === 'auto') return 'auto';
    if (toolChoice === 'any' || toolChoice === 'required') return 'required';
    if (toolChoice === 'none') return 'none';
    return toolChoice;
  }
  if (typeof toolChoice === 'object') {
    if (toolChoice.function && toolChoice.function.name) return toolChoice;
    const name = toolChoice.name || (toolChoice.function && toolChoice.function.name);
    if (toolChoice.type === 'tool' && name) return { type: 'function', function: { name } };
    if (toolChoice.type === 'auto') return 'auto';
    if (toolChoice.type === 'any') return 'required';
    if (toolChoice.type === 'none') return 'none';
    if (name) return { type: 'function', function: { name } };
  }
  return undefined;
}
function translateRequest(req) {
  if (!req || typeof req !== 'object' || Array.isArray(req)) {
    throw invalidRequest('request body must be a JSON object');
  }
  if (!Array.isArray(req.messages)) {
    throw invalidRequest('messages must be an array of messages');
  }
  const warnings = [];
  const messages = [];
  const sys = systemToText(req.system);
  if (sys) messages.push({ role: 'system', content: sys });

  for (const msg of req.messages) {
    if (!msg || typeof msg !== 'object') continue;
    if (msg.role === 'assistant') translateAssistantMessage(msg, messages);
    else if (msg.role === 'system') {
      const text = typeof msg.content === 'string' ? msg.content : toolResultContent(msg.content);
      if (text) messages.push({ role: 'system', content: text });
    } else if (msg.role === 'tool') {
      messages.push(msg);
    } else {
      translateUserMessage(msg, messages);
    }
  }

  const { tools, skippedServerTools } = translateTools(req.tools);
  const payload = { model: req.model, messages };
  if (tools.length) payload.tools = tools;
  const toolChoice = translateToolChoice(req.tool_choice);
  if (toolChoice !== undefined) payload.tool_choice = toolChoice;
  const stop = req.stop_sequences !== undefined ? req.stop_sequences : req.stop;
  if (Array.isArray(stop) && stop.length) payload.stop = stop;
  else if (typeof stop === 'string' && stop) payload.stop = [stop];
  // max_tokens, temperature, top_p, metadata: accepted and ignored (the
  // webchat chooses its own length and sampling).
  return { payload, request: payload, openAIRequest: payload, skippedServerTools, warnings };
}

function anthropicToOpenAI(req) {
  return translateRequest(req).payload;
}

/* ---------------- token estimation ---------------- */

function textLengthOfContent(content) {
  if (typeof content === 'string') return content.length;
  if (!Array.isArray(content)) return content ? JSON.stringify(content).length : 0;
  let len = 0;
  for (const part of content) {
    if (typeof part === 'string') len += part.length;
    else if (!part) continue;
    else if (typeof part.text === 'string') len += part.text.length;
    else if (part.type === 'image_url' || part.type === 'input_image' || part.type === 'image') len += '[image attached]'.length;
    else if (part.type === 'file' || part.type === 'input_file' || part.type === 'document') len += '[document attached]'.length;
  }
  return len;
}

function openAIMessageLength(m) {
  let len = textLengthOfContent(m && m.content);
  const calls = (m && (m.tool_calls || (m.function_call ? [m.function_call] : []))) || [];
  for (const c of calls) {
    if (!c) continue;
    const fn = c.function || c;
    if (fn.name) len += String(fn.name).length;
    const args = fn.arguments !== undefined ? fn.arguments : fn.input;
    if (typeof args === 'string') len += args.length;
    else if (args && typeof args === 'object') len += JSON.stringify(args).length;
  }
  return len;
}

function looksAnthropic(input) {
  if (!input || typeof input !== 'object') return false;
  if ('system' in input) return true;
  if (Array.isArray(input.tools) && input.tools.some((t) => t && (t.input_schema || (typeof t.type === 'string' && t.type !== 'function' && !t.function)))) return true;
  if (!Array.isArray(input.messages)) return false;
  return input.messages.some(
    (m) =>
      m &&
      Array.isArray(m.content) &&
      m.content.some((b) => b && ['tool_use', 'tool_result', 'thinking', 'redacted_thinking', 'image', 'document'].includes(b.type))
  );
}

function estimateInputTokens(input) {
  if (typeof input === 'string') return Math.ceil(input.length / 4);
  if (Array.isArray(input)) input = { messages: input };
  if (!input || typeof input !== 'object') return 0;
  let messages = [];
  let tools = [];
  if (Array.isArray(input.messages)) {
    if (looksAnthropic(input)) {
      try {
        const translated = translateRequest(input).payload;
        messages = translated.messages;
        tools = translated.tools || [];
      } catch {
        return Math.ceil(JSON.stringify(input).length / 4);
      }
    } else {
      messages = input.messages;
      tools = Array.isArray(input.tools) ? input.tools : [];
    }
  }
  let total = 0;
  for (const m of messages) if (m) total += openAIMessageLength(m);
  if (tools.length) total += JSON.stringify(tools).length;
  return Math.ceil(total / 4);
}
/* ---------------- response translation ---------------- */

function normalizeStopSequences(stopSequences) {
  if (typeof stopSequences === 'string' && stopSequences) return [stopSequences];
  if (Array.isArray(stopSequences)) return stopSequences.filter((s) => typeof s === 'string' && s);
  return [];
}

function applyStopSequences(text, stopSequences) {
  const seqs = normalizeStopSequences(stopSequences);
  if (!seqs.length || !text) return { text: text || '', stopSequence: null };
  let bestIndex = -1;
  let bestSeq = null;
  for (const seq of seqs) {
    const idx = text.indexOf(seq);
    if (idx !== -1 && (bestIndex === -1 || idx < bestIndex)) {
      bestIndex = idx;
      bestSeq = seq;
    }
  }
  if (bestIndex === -1) return { text, stopSequence: null };
  return { text: text.slice(0, bestIndex), stopSequence: bestSeq };
}

function parseToolInput(raw) {
  if (raw === undefined || raw === null || raw === '') return {};
  if (typeof raw === 'object') return Array.isArray(raw) ? {} : raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function toAnthropicToolId(id) {
  if (!id || typeof id !== 'string') return newToolId();
  if (id.startsWith('toolu_')) return id;
  if (id.startsWith('call_')) return `toolu_${id.slice('call_'.length)}`;
  return id;
}

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === 'string' ? p : p && typeof p.text === 'string' ? p.text : ''))
      .join('');
  }
  return '';
}

function extractResultParts(result) {
  const source = result && typeof result === 'object' ? result : {};
  let content = '';
  let toolCalls = [];
  let finishReason = null;
  let usage = source.usage || null;
  if (Array.isArray(source.choices) && source.choices[0]) {
    const choice = source.choices[0];
    const message = choice.message || choice.delta || {};
    content = contentToText(message.content);
    toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    finishReason = choice.finish_reason || null;
  } else {
    content = contentToText(source.content) || (typeof source.text === 'string' ? source.text : '');
    toolCalls = Array.isArray(source.toolCalls) ? source.toolCalls : Array.isArray(source.tool_calls) ? source.tool_calls : [];
    finishReason = source.finishReason || source.finish_reason || null;
  }
  return { source, content, toolCalls, finishReason, usage };
}

function intToken(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.ceil(n) : fallback;
}

function toAnthropicResponse(result, context = {}) {
  if (typeof context === 'string') context = { model: context };
  if (!context || typeof context !== 'object') context = {};
  const { source, content: rawContent, toolCalls: rawCalls, finishReason, usage } = extractResultParts(result);
  const stopSequences = context.stopSequences !== undefined ? context.stopSequences : source.stop_sequences || context.stop;
  const stopped = applyStopSequences(rawContent || '', stopSequences);
  const text = stopped.text;

  const toolCalls = (rawCalls || []).map((call) => {
    const fn = (call && call.function) || call || {};
    const rawArgs = fn.arguments !== undefined ? fn.arguments : fn.input !== undefined ? fn.input : call.arguments !== undefined ? call.arguments : call.input;
    return { id: toAnthropicToolId(call && call.id), name: fn.name || call.name || '', input: parseToolInput(rawArgs), rawArgs };
  });

  let stopReason;
  let stopSequence = stopped.stopSequence;
  if (toolCalls.length || finishReason === 'tool_calls' || finishReason === 'tool_use') {
    stopReason = 'tool_use';
    stopSequence = null;
  } else if (finishReason === 'content_filter' || finishReason === 'refusal') {
    stopReason = 'refusal';
    stopSequence = null;
  } else if (finishReason === 'stop_sequence' || stopSequence) {
    stopReason = 'stop_sequence';
    if (!stopSequence) {
      const seqs = normalizeStopSequences(stopSequences);
      stopSequence = seqs.length ? seqs[0] : null;
    }
  } else if (finishReason === 'length' || finishReason === 'max_tokens') {
    stopReason = 'max_tokens';
    stopSequence = null;
  } else {
    stopReason = 'end_turn';
    stopSequence = null;
  }
  if (stopReason !== 'stop_sequence') stopSequence = null;

  const blocks = [];
  if (text) blocks.push({ type: 'text', text });
  for (const call of toolCalls) {
    blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.input });
  }

  const outputFallbackText = text + toolCalls.map((c) => JSON.stringify(c.input)).join('');
  const inputTokens =
    context.inputTokens !== undefined
      ? intToken(context.inputTokens, 0)
      : usage && usage.input_tokens !== undefined
        ? intToken(usage.input_tokens, 0)
        : usage && usage.prompt_tokens !== undefined
          ? intToken(usage.prompt_tokens, 0)
          : context.request
            ? estimateInputTokens(context.request)
            : 0;
  const outputTokens =
    context.outputTokens !== undefined
      ? intToken(context.outputTokens, 0)
      : usage && usage.output_tokens !== undefined
        ? intToken(usage.output_tokens, 0)
        : usage && usage.completion_tokens !== undefined
          ? intToken(usage.completion_tokens, 0)
          : Math.ceil(outputFallbackText.length / 4);

  let id = context.id || source.id;
  if (!id || typeof id !== 'string' || !id.startsWith('msg_')) id = id && !String(id).startsWith('chatcmpl-') && String(id).startsWith('msg_') ? id : newMessageId();

  return {
    id,
    type: 'message',
    role: 'assistant',
    model: context.model || source.model || 'claude-web',
    content: blocks,
    stop_reason: stopReason,
    stop_sequence: stopSequence,
    usage: { input_tokens: inputTokens, output_tokens: outputTokens }
  };
}
/* ---------------- models ---------------- */

function createdAtValue(entry, opts) {
  const raw =
    entry && typeof entry === 'object'
      ? entry.created_at !== undefined
        ? entry.created_at
        : entry.created !== undefined
          ? entry.created
          : opts.created_at !== undefined
            ? opts.created_at
            : opts.createdAt
      : opts.created_at !== undefined
        ? opts.created_at
        : opts.createdAt;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw < 1e11 ? raw * 1000 : raw;
    return new Date(ms).toISOString();
  }
  if (typeof raw === 'string' && raw) {
    if (/^\d+$/.test(raw)) return new Date(Number(raw) * 1000).toISOString();
    return raw;
  }
  return new Date(opts.now !== undefined ? opts.now : Date.now()).toISOString();
}

function toAnthropicModel(entry, opts = {}) {
  let id;
  let displayName;
  if (typeof entry === 'string') {
    id = entry;
  } else if (entry && typeof entry === 'object') {
    id = entry.id || entry.model || '';
    displayName = entry.display_name || entry.displayName || null;
  }
  return {
    type: 'model',
    id,
    display_name: displayName || id,
    created_at: createdAtValue(entry, opts)
  };
}

function toAnthropicModels(entries, opts = {}) {
  const list = Array.isArray(entries) ? entries : entries && Array.isArray(entries.data) ? entries.data : [];
  const data = list.map((e) => toAnthropicModel(e, opts));
  return {
    data,
    has_more: false,
    first_id: data.length ? data[0].id : null,
    last_id: data.length ? data[data.length - 1].id : null
  };
}

/* ---------------- errors ---------------- */

function anthropicError(type, message) {
  return { type: 'error', error: { type, message: String(message === undefined || message === null ? '' : message) } };
}

function errorTypeForStatus(status) {
  if (status === 400) return 'invalid_request_error';
  if (status === 404) return 'not_found_error';
  if (status === 429) return 'rate_limit_error';
  if (status === 503) return 'overloaded_error';
  return 'api_error';
}

function toAnthropicError(err, message) {
  if (err && typeof err === 'object' && err.type === 'error' && err.error) return err;
  const status = err && typeof err === 'object' ? err.status : undefined;
  const msg = message !== undefined ? message : err && err.message ? err.message : String(err || '');
  return anthropicError(errorTypeForStatus(status), msg);
}

/* ---------------- streaming events ---------------- */

function pingEvent() {
  return { type: 'ping' };
}

function messageStartEvent(responseOrContext = {}) {
  const ctx = responseOrContext || {};
  const usage = ctx.usage || {};
  const inputTokens =
    ctx.inputTokens !== undefined ? ctx.inputTokens : usage.input_tokens !== undefined ? usage.input_tokens : ctx.input_tokens || 0;
  const message =
    ctx.type === 'message'
      ? {
          id: ctx.id,
          type: 'message',
          role: 'assistant',
          model: ctx.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: inputTokens, output_tokens: 0 }
        }
      : {
          id: ctx.id || newMessageId(),
          type: 'message',
          role: 'assistant',
          model: ctx.model || 'claude-web',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: inputTokens, output_tokens: 0 }
        };
  return { type: 'message_start', message };
}

function contentBlockStartEvent(index, contentBlock) {
  return { type: 'content_block_start', index, content_block: contentBlock };
}
function contentBlockDeltaEvent(index, delta) {
  return { type: 'content_block_delta', index, delta };
}
function contentBlockStopEvent(index) {
  return { type: 'content_block_stop', index };
}
// message_delta carries the final usage; cache counts and input_tokens ride
// along when the response has them, so clients get the cache split at the end.
function messageDeltaUsage(usage, ctx) {
  const out = {};
  if (usage.cache_read_input_tokens !== undefined || usage.cache_creation_input_tokens !== undefined) {
    for (const key of ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']) {
      if (usage[key] !== undefined) out[key] = usage[key];
    }
  }
  out.output_tokens = usage.output_tokens !== undefined ? usage.output_tokens : ctx.outputTokens || 0;
  return out;
}
function messageDeltaEvent(responseOrContext = {}) {
  const ctx = responseOrContext || {};
  const usage = ctx.usage || {};
  return {
    type: 'message_delta',
    delta: { stop_reason: ctx.stop_reason || null, stop_sequence: ctx.stop_sequence || null },
    usage: messageDeltaUsage(usage, ctx)
  };
}
function messageStopEvent() {
  return { type: 'message_stop' };
}

function sse(eventName, data) {
  if (data === undefined && eventName && typeof eventName === 'object') {
    data = eventName;
    eventName = data.type;
  }
  return `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
}

function buildStreamEvents(response) {
  const events = [];
  events.push(messageStartEvent(response));
  events.push(pingEvent());
  const blocks = Array.isArray(response.content) ? response.content : [];
  blocks.forEach((block, index) => {
    if (block.type === 'text') {
      events.push(contentBlockStartEvent(index, { type: 'text', text: '' }));
      if (block.text) {
        events.push(contentBlockDeltaEvent(index, { type: 'text_delta', text: block.text }));
      }
      events.push(contentBlockStopEvent(index));
    } else if (block.type === 'tool_use') {
      events.push(contentBlockStartEvent(index, { type: 'tool_use', id: block.id, name: block.name, input: {} }));
      events.push(
        contentBlockDeltaEvent(index, { type: 'input_json_delta', partial_json: JSON.stringify(block.input || {}) })
      );
      events.push(contentBlockStopEvent(index));
    }
  });
  events.push(messageDeltaEvent(response));
  events.push(messageStopEvent());
  return events;
}

module.exports = {
  translateRequest,
  anthropicToOpenAI,
  toAnthropicResponse,
  estimateInputTokens,
  isRealAnthropicModelId,
  toAnthropicModel,
  toAnthropicModels,
  anthropicError,
  toAnthropicError,
  errorTypeForStatus,
  newMessageId,
  newToolId,
  systemToText,
  translateToolChoice,
  pingEvent,
  messageStartEvent,
  contentBlockStartEvent,
  contentBlockDeltaEvent,
  contentBlockStopEvent,
  messageDeltaEvent,
  messageStopEvent,
  buildStreamEvents,
  sse,
};
