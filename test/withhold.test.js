'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  WITHHELD_MARKER,
  LEFT_OUT_NOTE,
  RISKY_LINE_RE,
  withholdText,
  withholdMessages,
  toolResultIds,
  leaveOutToolResults,
  withholdEnabled
} = require('../lib/withhold');
const { tokenFor, restoreAll } = require('../lib/pii');

/** The marker for these hidden lines, without their indentation. */
function marker(lines) {
  const n = lines.split('\n').length;
  return `[${tokenFor('HIDDEN_LINES', lines)}: ${n} line${n === 1 ? '' : 's'}]`;
}

test('every marker starts with WITHHELD_MARKER', () => {
  assert.ok(marker('password = x').startsWith(WITHHELD_MARKER));
});

test('RISKY_LINE_RE is one case-insensitive regex matching every credential term', () => {
  assert.ok(RISKY_LINE_RE instanceof RegExp);
  assert.equal(RISKY_LINE_RE.ignoreCase, true);
  const lines = [
    'client_secret = x',
    'Client Secret: x',
    'clientSecret = x',
    'refresh_token = x',
    'Refresh Token: x',
    'refreshToken = x',
    'access_token = x',
    'accessToken = x',
    'auth_token = x',
    'authToken = x',
    'api_key = x',
    'API Key: x',
    'apiKey = x',
    'apikey = x',
    'secret_key = x',
    'secretKey = x',
    'private_key = x',
    'privateKey = x',
    'password = x',
    'passwd = x',
    'Password: x',
    'Authorization: Bearer abc123',
    "TOKEN_URL = 'https://oauth2.googleapis.com/token'",
    'load .env now',
    'load .env.testing now',
    '.env',
    'path/to/.env.local'
  ];
  for (const line of lines) {
    assert.ok(RISKY_LINE_RE.test(line), `should match: ${line}`);
  }
});

test('RISKY_LINE_RE does not match environment or .envelope-like words', () => {
  for (const line of ['the environment is ready', 'send the .envelope back', 'an envelope for the letter', 'hello world']) {
    assert.ok(!RISKY_LINE_RE.test(line), `should not match: ${line}`);
  }
});

test('RISKY_LINE_RE matches access-control function identifiers and not plain prose', () => {
  for (const line of [
    'chapter.checkPaidAccess',
    'checkPaidAccess',
    'check_paid_access',
    'getEncryptKey',
    'decryptChapter',
    'purchaseChapter',
    'confirmBulkPurchase'
  ]) {
    assert.ok(RISKY_LINE_RE.test(line), `should match: ${line}`);
  }
  for (const line of ['payment success', 'access check', 'public chapter list']) {
    assert.ok(!RISKY_LINE_RE.test(line), `should not match: ${line}`);
  }
});

test('withholdText merges spans whose gap is at most 2 unmarked lines, and not gap 3', () => {
  const merged = withholdText('client_secret = 1\nkeep-a\nkeep-b\npassword = x\ntail');
  assert.equal(merged.count, 1);
  assert.equal(merged.text, `${marker('client_secret = 1\nkeep-a\nkeep-b\npassword = x')}\ntail`);

  const separate = withholdText('client_secret = 1\na\nb\nc\npassword = x\ntail');
  assert.equal(separate.count, 2);
  assert.equal(separate.text, `${marker('client_secret = 1')}\na\nb\nc\n${marker('password = x')}\ntail`);
});

test('withholdText keeps the first span line indentation and counts spans', () => {
  const r = withholdText('        privateKey = x\nnext line\na\nb\n\tapiKey = y');
  assert.equal(r.count, 2);
  assert.equal(r.text, `        ${marker('        privateKey = x')}\nnext line\na\nb\n\t${marker('\tapiKey = y')}`);

  const mergedIndent = withholdText('  client_secret = 1\n      password = x');
  assert.equal(mergedIndent.count, 1);
  assert.equal(mergedIndent.text, `  ${marker('  client_secret = 1\n      password = x')}`);
});

test('withholdText withholds an access-control function line while clean lines survive', () => {
  const r = withholdText('before\nconst ok = chapter.checkPaidAccess(user);\nafter');
  assert.equal(r.count, 1);
  assert.equal(r.text, `before\n${marker('const ok = chapter.checkPaidAccess(user);')}\nafter`);
});

test('withholdText returns unchanged text as the same string with count 0', () => {
  const input = 'hello\nworld\nnothing risky here';
  const r = withholdText(input);
  assert.equal(r.count, 0);
  assert.strictEqual(r.text, input);
});

test('withholdText passes non-string input through with count 0', () => {
  assert.deepEqual(withholdText(null), { text: null, count: 0 });
  assert.deepEqual(withholdText(undefined), { text: undefined, count: 0 });
  assert.deepEqual(withholdText(42), { text: 42, count: 0 });
  const obj = { a: 1 };
  const r = withholdText(obj);
  assert.strictEqual(r.text, obj);
  assert.equal(r.count, 0);
});

test('withholdText withholds the credential lines of the PHP fixture', () => {
  const fixture = `<?php

declare(strict_types=1);

namespace App\Service;

/**
 * Google Drive integration for Astra Financial (Personal / Workspace Google Drive).
 *
 * Uses OAuth 2.0 User Credentials (Client ID, Client Secret, Refresh Token) with
 * token caching (55-minute TTL) modeled after RoojaiService.
 */
class GoogleDriveService
{
    private const TOKEN_URL = 'https://oauth2.googleapis.com/token';
    private const FILES_URL = 'https://www.googleapis.com/drive/v3/files';

    private ?string $clientId;
    private ?string $clientSecret;`;
  const r = withholdText(fixture);
  const inLines = fixture.split('\n');
  const outLines = r.text.split('\n');
  assert.deepEqual(outLines.slice(0, 9), inLines.slice(0, 9), 'lines 1-9 survive');
  assert.ok(r.text.includes('namespace App\Service;'));
  assert.ok(!r.text.includes('Client Secret'), 'Client Secret line is gone');
  assert.ok(!r.text.includes('TOKEN_URL'), 'TOKEN_URL line is gone');
  assert.ok(!r.text.includes('$clientSecret'), '$clientSecret line is gone');
  assert.ok(!r.text.includes('oauth2.googleapis.com/token'));
  assert.ok(r.text.includes(WITHHELD_MARKER));
  assert.equal(r.count, 3);
});

test('withholdMessages skips system/developer and handles string, text and tool_result content', () => {
  const messages = [
    { role: 'system', content: 'client_secret in system stays' },
    { role: 'developer', content: 'password in developer stays' },
    { role: 'user', content: 'hello\nclient_secret = x\nbye' },
    { role: 'tool', tool_call_id: 'call_0', content: 'refreshToken = abc\nclean' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read', arguments: '{"path":"client_secret"}' } }]
    },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'apiKey = 1\nsecond line' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'clientSecret-image-data' } },
        { type: 'tool_use', id: 'toolu_1', name: 'read', input: { client_secret: 'keep' } },
        { type: 'tool_result', tool_use_id: 'toolu_0', content: 'password = hunter2' },
        {
          type: 'tool_result',
          tool_use_id: 'toolu_2',
          content: [
            { type: 'text', text: 'accessToken = 1' },
            { type: 'text', text: 'clean text' }
          ]
        }
      ]
    }
  ];
  const before = structuredClone(messages);
  const { messages: out, count } = withholdMessages(messages);

  assert.notEqual(out, messages, 'returns a new array');
  assert.deepEqual(messages, before, 'input is not mutated');
  assert.equal(count, 5);

  assert.equal(out[0].content, 'client_secret in system stays');
  assert.equal(out[1].content, 'password in developer stays');
  assert.equal(out[2].content, `hello\n${marker('client_secret = x')}\nbye`);
  assert.equal(out[3].content, `${marker('refreshToken = abc')}\nclean`);
  // tool_calls arguments and tool_use inputs stay valid/unchanged.
  assert.deepEqual(out[4], before[4]);
  assert.equal(out[4].tool_calls[0].function.arguments, '{"path":"client_secret"}');
  assert.equal(out[5].content[0].text, `${marker('apiKey = 1')}\nsecond line`);
  assert.deepEqual(out[5].content[1], before[5].content[1], 'image part untouched');
  assert.deepEqual(out[5].content[2], before[5].content[2], 'tool_use input untouched');
  assert.equal(out[5].content[3].content, marker('password = hunter2'));
  assert.equal(out[5].content[4].content[0].text, marker('accessToken = 1'));
  assert.equal(out[5].content[4].content[1].text, 'clean text');
});

test('withholdMessages leaves clean messages alone', () => {
  const messages = [{ role: 'user', content: 'hello' }];
  const { messages: out, count } = withholdMessages(messages);
  assert.equal(count, 0);
  assert.deepEqual(out, messages);
  assert.notEqual(out, messages);
});

test('leaveOutToolResults replaces only the outputs with the given ids and never mutates its input', () => {
  const messages = [
    { role: 'system', content: 'rules' },
    { role: 'user', content: 'go' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_a' }, { id: 'call_b' }] },
    { role: 'tool', tool_call_id: 'call_a', content: 'output a' },
    { role: 'tool', tool_call_id: 'call_b', content: [{ type: 'text', text: 'output b' }] },
    { role: 'tool', content: 'output without an id' }
  ];
  const before = JSON.parse(JSON.stringify(messages));
  const r = leaveOutToolResults(messages, new Set(['call_b', 'call_x']));
  assert.equal(r.count, 1);
  assert.deepEqual(r.messages[4], { role: 'tool', tool_call_id: 'call_b', content: LEFT_OUT_NOTE });
  for (const i of [0, 1, 2, 3, 5]) assert.equal(r.messages[i], messages[i]);
  assert.deepEqual(messages, before);
  assert.equal(leaveOutToolResults(messages, new Set()).count, 0);
});

test('leaveOutToolResults without ids replaces every output once', () => {
  const messages = [
    { role: 'user', content: 'go' },
    { role: 'tool', tool_call_id: 'call_a', content: 'output a' },
    { role: 'function', name: 'read', content: 'output b' }
  ];
  const r = leaveOutToolResults(messages);
  assert.equal(r.count, 2);
  assert.deepEqual(r.messages.map((m) => m.content), ['go', LEFT_OUT_NOTE, LEFT_OUT_NOTE]);
  assert.equal(leaveOutToolResults(r.messages).count, 0);
  assert.deepEqual(leaveOutToolResults(null), { messages: null, count: 0 });
  assert.equal(RISKY_LINE_RE.test(LEFT_OUT_NOTE), false, 'the note itself is never withheld');
});

test('toolResultIds lists the call ids of the tool outputs', () => {
  assert.deepEqual(
    toolResultIds([
      { role: 'user', content: 'go' },
      { role: 'tool', tool_call_id: 'call_a', content: 'a' },
      { role: 'tool', content: 'no id' },
      null,
      { role: 'tool', tool_call_id: 'call_b', content: 'b' }
    ]),
    ['call_a', 'call_b']
  );
  assert.deepEqual(toolResultIds(undefined), []);
});

test('withholdEnabled is on by default and off for 0|off|false|no|none', () => {
  assert.equal(withholdEnabled({}), true);
  assert.equal(withholdEnabled({ BRIDGE_POLICY_WITHHOLD: undefined }), true);
  assert.equal(withholdEnabled({ BRIDGE_POLICY_WITHHOLD: '' }), true);
  assert.equal(withholdEnabled({ BRIDGE_POLICY_WITHHOLD: '1' }), true);
  assert.equal(withholdEnabled({ BRIDGE_POLICY_WITHHOLD: 'yes' }), true);
  for (const v of ['0', 'off', 'false', 'no', 'none', ' OFF ', 'False', 'NONE', ' 0 ']) {
    assert.equal(withholdEnabled({ BRIDGE_POLICY_WITHHOLD: v }), false, v);
  }

  const prev = process.env.BRIDGE_POLICY_WITHHOLD;
  try {
    delete process.env.BRIDGE_POLICY_WITHHOLD;
    assert.equal(withholdEnabled(), true);
    process.env.BRIDGE_POLICY_WITHHOLD = 'off';
    assert.equal(withholdEnabled(), false);
  } finally {
    if (prev === undefined) delete process.env.BRIDGE_POLICY_WITHHOLD;
    else process.env.BRIDGE_POLICY_WITHHOLD = prev;
  }
});
