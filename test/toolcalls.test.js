'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseToolCalls, canonicalCallKey } = require('../lib/toolcalls');

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a file',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
    }
  },
  {
    type: 'function',
    function: { name: 'exec', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } }
  }
];

const WRITE_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'write',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' } },
        required: ['path', 'content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'edit',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, oldString: { type: 'string' }, newString: { type: 'string' } },
        required: ['path', 'oldString', 'newString']
      }
    }
  }
];

test('fenced tool_call block becomes a call and leaves the prose as content', () => {
  const r = parseToolCalls("I'll read it.\n\n```tool_call\n{\"name\": \"read_file\", \"arguments\": {\"path\": \"notes.txt\"}}\n```", TOOLS);
  assert.deepEqual(r.calls, [{ name: 'read_file', arguments: { path: 'notes.txt' } }]);
  assert.equal(r.content, "I'll read it.");
  assert.deepEqual(r.problems, []);
});

test('Windows paths survive inside a fence', () => {
  const r = parseToolCalls('```tool_call\n{"name":"read_file","arguments":{"path":"C:\\\\Users\\\\me\\\\notes.txt"}}\n```', TOOLS);
  assert.equal(r.calls[0].arguments.path, 'C:\\Users\\me\\notes.txt');
});

test('accepts the shapes models write: tool/args, name/parameters, function wrapper, arrays', () => {
  const shapes = [
    '{"tool": "read_file", "args": {"path": "a"}}',
    '{"name": "read_file", "parameters": {"path": "a"}}',
    '{"name": "read_file", "arguments": "{\\"path\\": \\"a\\"}"}',
    '{"type": "function", "function": {"name": "read_file", "arguments": {"path": "a"}}}',
    '{"functionCall": {"name": "read_file", "args": {"path": "a"}}}',
    '[{"name": "read_file", "arguments": {"path": "a"}}]'
  ];
  for (const body of shapes) {
    const r = parseToolCalls('```tool_call\n' + body + '\n```', TOOLS);
    assert.deepEqual(r.calls, [{ name: 'read_file', arguments: { path: 'a' } }], body);
  }
});

test('several blocks give several calls', () => {
  const text = '```tool_call\n{"name":"read_file","arguments":{"path":"a"}}\n```\n```tool_call\n{"name":"exec","arguments":{"command":"ls"}}\n```';
  const r = parseToolCalls(text, TOOLS);
  assert.deepEqual(
    r.calls.map((c) => c.name),
    ['read_file', 'exec']
  );
  assert.equal(r.content, '');
});

test('a closing fence inside a JSON string does not end the block', () => {
  const args = { command: 'printf "```js\\ncode\\n```"' };
  const text = '```tool_call\n' + JSON.stringify({ name: 'exec', arguments: args }) + '\n```';
  const r = parseToolCalls(text, TOOLS);
  assert.deepEqual(r.calls[0].arguments, args);
});

test('innerText-style reply (label line, no backticks) still parses and the label is removed', () => {
  const r = parseToolCalls('Checking.\n\ntool_call\n{ "tool": "read_file", "args": { "path": "notes.txt" } }', TOOLS);
  assert.equal(r.calls.length, 1);
  assert.equal(r.content, 'Checking.');
});

test('JSON in a final answer that names no offered tool is left alone', () => {
  const text = 'Here you go:\n\n```json\n{ "name": "my-app", "arguments": { "port": 3000 } }\n```';
  const r = parseToolCalls(text, TOOLS);
  assert.deepEqual(r.calls, []);
  assert.deepEqual(r.problems, []);
  assert.equal(r.content, text);
});

test('no tools offered means no parsing at all', () => {
  const r = parseToolCalls('```tool_call\n{"name":"read_file","arguments":{"path":"a"}}\n```', []);
  assert.deepEqual(r.calls, []);
});

test('unknown tool in a tool_call block is reported, not returned', () => {
  const r = parseToolCalls('```tool_call\n{"name":"run_command","arguments":{"command":"ls"}}\n```', TOOLS);
  assert.deepEqual(r.calls, []);
  assert.match(r.problems[0], /run_command/);
});

test('markdown-eaten backslashes are reported instead of silently ending the loop', () => {
  // What the page shows when the JSON sat in a paragraph: "C:\\Users" became "C:\Users".
  const r = parseToolCalls('Reading: {"tool":"read_file","args":{"path":"C:\\Users\\me\\notes.txt"}}', TOOLS);
  assert.deepEqual(r.calls, []);
  assert.match(r.problems[0], /read_file.*not valid JSON/);
});

test('broken JSON in a tool_call block is reported', () => {
  const r = parseToolCalls('```tool_call\n{"name": "read_file", "arguments": {"path": }\n```', TOOLS);
  assert.deepEqual(r.calls, []);
  assert.equal(r.problems.length, 1);
});

test('missing required argument is reported but the call is kept', () => {
  const r = parseToolCalls('```tool_call\n{"name":"read_file","arguments":{}}\n```', TOOLS);
  assert.equal(r.calls.length, 1);
  assert.match(r.problems[0], /missing required argument\(s\): path/);
});

test('trailing commas are repaired', () => {
  const r = parseToolCalls('```tool_call\n{"name":"read_file","arguments":{"path":"a",},}\n```', TOOLS);
  assert.deepEqual(r.calls, [{ name: 'read_file', arguments: { path: 'a' } }]);
});

test('functions.<name> and case differences resolve to the offered name', () => {
  const r = parseToolCalls('```tool_call\n{"name":"functions.Read_File","arguments":{"path":"a"}}\n```', TOOLS);
  assert.equal(r.calls[0].name, 'read_file');
});

test('slip: closing fence on the same line as the JSON, followed by prose', () => {
  const text = ['```tool_call', '{"name":"exec","arguments":{"command":"ls"}}```', 'Done.'].join('\n');
  const r = parseToolCalls(text, TOOLS);
  assert.deepEqual(r.calls, [{ name: 'exec', arguments: { command: 'ls' } }]);
  assert.equal(r.content, 'Done.');
  assert.deepEqual(r.problems, []);
});

test('slip: closing fence on the same line as the JSON, followed by a second block', () => {
  const text = [
    '```tool_call',
    '{"name":"exec","arguments":{"command":"ls"}}```',
    '```tool_call',
    '{"name":"read_file","arguments":{"path":"a"}}',
    '```'
  ].join('\n');
  const r = parseToolCalls(text, TOOLS);
  assert.deepEqual(
    r.calls.map((c) => c.name),
    ['exec', 'read_file']
  );
  assert.equal(r.content, '');
  assert.deepEqual(r.problems, []);
});

test('slip: a fence inside a JSON string on that line does not end the block', () => {
  const args = { command: 'echo ```hi```' };
  const text = '```tool_call\n' + JSON.stringify({ name: 'exec', arguments: args }) + '```\nAfter';
  const r = parseToolCalls(text, TOOLS);
  assert.deepEqual(r.calls[0].arguments, args);
  assert.equal(r.content, 'After');
  assert.deepEqual(r.problems, []);
});

test('slip: real line breaks, CR, tab and other control characters inside JSON strings', () => {
  const values = ['line1\nline2', 'a\rb', 'a\tb', 'a\u0001b'];
  for (const value of values) {
    const body = '{"name":"exec","arguments":{"command":"' + value + '"}}';
    const r = parseToolCalls('```tool_call\n' + body + '\n```', TOOLS);
    assert.equal(r.calls[0].arguments.command, value, JSON.stringify(value));
    assert.deepEqual(r.problems, [], JSON.stringify(value));
  }
});

test('slip: extra closing braces or brackets after a complete object are ignored', () => {
  const json = '{"name":"exec","arguments":{"command":"ls"}}';
  for (const extra of ['}', '}}', ']']) {
    const r = parseToolCalls('```tool_call\n' + json + extra + '\n```', TOOLS);
    assert.deepEqual(r.calls, [{ name: 'exec', arguments: { command: 'ls' } }], extra);
    assert.deepEqual(r.problems, [], extra);
  }
});

test('slip: missing closing braces at the end of a fence-closed block are added', () => {
  const bodies = ['{"name":"exec","arguments":{"command":"ls"}', '{"name":"exec","arguments":{"command":"ls"'];
  for (const body of bodies) {
    const r = parseToolCalls('```tool_call\n' + body + '\n```', TOOLS);
    assert.deepEqual(r.calls, [{ name: 'exec', arguments: { command: 'ls' } }], body);
    assert.deepEqual(r.problems, [], body);
  }
});

test('invalid escapes in a JSON string are still reported and return no call', () => {
  const bodies = [
    '{"name":"exec","arguments":{"command":"\\d+"}}',
    '{"name":"exec","arguments":{"command":"\\$var"}}',
    "{\"name\":\"exec\",\"arguments\":{\"command\":\"\\'x\"}}"
  ];
  for (const body of bodies) {
    const r = parseToolCalls('```tool_call\n' + body + '\n```', TOOLS);
    assert.deepEqual(r.calls, [], body);
    assert.equal(r.problems.length, 1, body);
    assert.match(r.problems[0], /not valid JSON.*Bad escaped character/, body);
  }
});

test('a string cut off in the middle is still reported and returns no call', () => {
  const text = ['```tool_call', '{"name":"exec","arguments":{"command":"ls}', '```'].join('\n');
  const r = parseToolCalls(text, TOOLS);
  assert.deepEqual(r.calls, []);
  assert.equal(r.problems[0], 'the "exec" tool call block is not valid JSON: Unterminated string.');
});

test('incomplete JSON in a block that was not closed is still reported and returns no call', () => {
  const r = parseToolCalls('```tool_call\n{"name":"exec","arguments":{"command":', TOOLS);
  assert.deepEqual(r.calls, []);
  assert.match(r.problems[0], /the "exec" tool call block is not valid JSON \(the block was not closed\): Unexpected end of JSON input\./);
});

test('raw section keeps backslashes, quotes, fences, blank lines and indentation exactly', () => {
  const valueLines = ['', '  echo "hi" \\d+ $HOME', '```js', '\tnot a fence', '<<<other', ''];
  const text = [
    '```tool_call',
    '{"name":"exec","arguments":{}}',
    '  <<<command\t',
    ...valueLines,
    '\t>>>command ',
    '```'
  ].join('\n');
  const r = parseToolCalls(text, TOOLS);
  assert.equal(r.calls[0].arguments.command, valueLines.join('\n'));
  assert.deepEqual(r.problems, []);
});

test('two raw sections (oldString and newString) have no trailing newline', () => {
  const text = [
    '```tool_call',
    '{"name":"edit","arguments":{"path":"a.js"}}',
    '<<<oldString',
    'const a = 1;',
    'const b = 2;',
    '>>>oldString',
    '<<<newString',
    'const a = 10;',
    'const b = 20;',
    '>>>newString',
    '```'
  ].join('\n');
  const r = parseToolCalls(text, WRITE_TOOLS);
  assert.deepEqual(r.calls, [
    {
      name: 'edit',
      arguments: { path: 'a.js', oldString: 'const a = 1;\nconst b = 2;', newString: 'const a = 10;\nconst b = 20;' }
    }
  ]);
  assert.deepEqual(r.validCalls, r.calls);
  assert.deepEqual(r.problems, []);
});

test('content raw section ends with exactly one newline', () => {
  const text = [
    '```tool_call',
    '{"name":"write","arguments":{"path":"a.js"}}',
    '<<<content',
    'line1',
    'line2',
    '>>>content```'
  ].join('\n');
  const r = parseToolCalls(text, WRITE_TOOLS);
  assert.equal(r.calls[0].arguments.content, 'line1\nline2\n');
  assert.deepEqual(r.problems, []);
});

test('an empty content section is an empty file, one blank line is one newline', () => {
  const read = (...lines) =>
    parseToolCalls(['```tool_call', '{"name":"write","arguments":{"path":"a"}}', '<<<content', ...lines, '>>>content', '```'].join('\n'), WRITE_TOOLS);
  assert.equal(read().validCalls[0].arguments.content, '');
  assert.equal(read('').validCalls[0].arguments.content, '\n');
});

test('a tagged raw section closes only on its tagged closing line', () => {
  const text = [
    '```tool_call',
    '{"name":"write","arguments":{"path":"a.js"}}',
    '<<<content:END',
    'a',
    '>>>content',
    'b',
    '>>>content:END',
    '```'
  ].join('\n');
  const r = parseToolCalls(text, WRITE_TOOLS);
  assert.equal(r.calls[0].arguments.content, 'a\n>>>content\nb\n');
  assert.deepEqual(r.problems, []);
});

test('a raw section overrides a JSON value of the same name (args key)', () => {
  const text = [
    '```tool_call',
    '{"name":"exec","args":{"command":"old"}}',
    '<<<command',
    'echo new',
    '>>>command',
    '```'
  ].join('\n');
  const r = parseToolCalls(text, TOOLS);
  assert.deepEqual(r.calls, [{ name: 'exec', arguments: { command: 'echo new' } }]);
  assert.deepEqual(r.problems, []);
});

test('a cut-off raw section returns no call and reports the cut-off', () => {
  const text = [
    '```tool_call',
    '{"name":"write","arguments":{"path":"a.js"}}',
    '<<<content',
    'part of a file',
    '```'
  ].join('\n');
  const r = parseToolCalls(text, WRITE_TOOLS);
  assert.deepEqual(r.calls, []);
  assert.deepEqual(r.validCalls, []);
  assert.equal(r.problems[0], 'the "write" tool call was cut off inside "content" (there is no >>>content line).');
  assert.equal(r.content, '');
});

test('two calls in one block with a raw section are reported', () => {
  const text = [
    '```tool_call',
    '[{"name":"write","arguments":{"path":"a.js"}},{"name":"edit","arguments":{"path":"a.js","oldString":"x","newString":"y"}}]',
    '<<<content',
    'hello',
    '>>>content',
    '```'
  ].join('\n');
  const r = parseToolCalls(text, WRITE_TOOLS);
  assert.deepEqual(r.calls, []);
  assert.match(r.problems[0], /put each command that has raw text in its own tool_call block\./);
});

test('text around a raw section that does not belong to the JSON is reported', () => {
  const text = [
    '```tool_call',
    '{"name":"write","arguments":{"path":"a.js"}}',
    '<<<content',
    'hello',
    '>>>content',
    'oops',
    '```'
  ].join('\n');
  const r = parseToolCalls(text, WRITE_TOOLS);
  assert.deepEqual(r.calls, []);
  assert.match(r.problems[0], /^the "write" tool call block is not valid JSON: /);
});

test('slip: a raw section written inside the braces of the JSON', () => {
  const text = ['```tool_call', '{"name":"write","arguments":{"path":"a.js",', '<<<content', 'x', '>>>content', '}}', '```'].join('\n');
  const r = parseToolCalls(text, WRITE_TOOLS);
  assert.deepEqual(r.validCalls, [{ name: 'write', arguments: { path: 'a.js', content: 'x\n' } }]);
  assert.deepEqual(r.problems, []);
});

test('repairing the JSON never touches the text inside its strings', () => {
  const content = 'const a = [1, 2, ];\ncall({ b: 1, });';
  const text = `\`\`\`tool_call\n{"name":"write","arguments":{"path":"a.js","content":${JSON.stringify(content)},},}\n\`\`\``;
  const r = parseToolCalls(text, WRITE_TOOLS);
  assert.deepEqual(r.validCalls, [{ name: 'write', arguments: { path: 'a.js', content } }]);
});

test('text behind a closing fence that shares its line with the JSON is kept', () => {
  const r = parseToolCalls('```tool_call\n{"name":"exec","arguments":{"command":"ls"}}``` Then I wait.\nBye.', TOOLS);
  assert.equal(r.validCalls.length, 1);
  assert.equal(r.content, 'Then I wait.\nBye.');
});

test('a tool_call block that names no command is reported instead of silently ending the loop', () => {
  for (const body of ['{"command":"ls"}', '{}', '[]']) {
    const r = parseToolCalls('```tool_call\n' + body + '\n```', TOOLS);
    assert.deepEqual(r.calls, [], body);
    assert.deepEqual(r.problems, ['the tool_call block does not say which command to run ("name").'], body);
  }
});

test('the reason for broken JSON is complete and quotes none of the text', () => {
  const missingComma = parseToolCalls('```tool_call\n{"name":"exec" "arguments":{}}\n```', TOOLS);
  assert.equal(missingComma.problems[0], `the "exec" tool call block is not valid JSON: Expected ',' or '}' after property value.`);
  const prose = parseToolCalls('```tool_call\nplease run ls\n```', TOOLS);
  assert.equal(prose.problems[0], "the tool call block is not valid JSON: Unexpected token 'p'.");
});

test('a long file full of code fences in one JSON string is read in one pass', () => {
  const content = 'text ``` text\n'.repeat(8000);
  const text = '```tool_call\n' + JSON.stringify({ name: 'write', arguments: { path: 'a.md', content } }) + '\n```';
  const started = Date.now();
  const r = parseToolCalls(text, WRITE_TOOLS);
  assert.equal(r.validCalls[0].arguments.content, content);
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
});

test('parseToolCalls deduplicates identical repeated tool_call blocks regardless of key order', () => {
  const text = [
    'Starting now.',
    '',
    '```tool_call',
    '{"name":"edit","arguments":{"path":"a.js","oldString":"x","newString":"y"}}',
    '```',
    '',
    '```tool_call',
    '{"name":"read_file","arguments":{"path":"b.js"}}',
    '```',
    '',
    '```tool_call',
    '{"name":"edit","arguments":{"newString":"y","path":"a.js","oldString":"x"}}',
    '```',
    '',
    '```tool_call',
    '{"name":"edit","arguments":{"path":"a.js","oldString":"x","newString":"y"}}',
    '```',
    '',
    'Done.'
  ].join('\n');
  const r = parseToolCalls(text, [...TOOLS, ...WRITE_TOOLS]);
  assert.deepEqual(r.calls, [
    { name: 'edit', arguments: { path: 'a.js', oldString: 'x', newString: 'y' } },
    { name: 'read_file', arguments: { path: 'b.js' } }
  ]);
  assert.deepEqual(r.validCalls, r.calls);
  assert.equal(r.content, 'Starting now.\n\nDone.');
  assert.deepEqual(r.problems, []);
  assert.equal(
    canonicalCallKey({ name: 'edit', arguments: { a: { y: 2, x: 1 }, b: 3 } }),
    canonicalCallKey({ name: 'edit', arguments: { b: 3, a: { x: 1, y: 2 } } })
  );
});
