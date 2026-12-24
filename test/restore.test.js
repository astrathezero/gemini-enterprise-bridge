'use strict';

// Whatever the bridge hides from the webchat has to come back whole: the
// harness gets the same files and commands as if nothing had been hidden.
// Every "secret" here is made up.

const test = require('node:test');
const assert = require('node:assert/strict');
const { maskPii, unmaskPii, restoreAll, hideKnownSecrets, tokenFor } = require('../lib/pii');
const { redactSecrets } = require('../lib/redact');
const { withholdText, withholdMessages } = require('../lib/withhold');
const { buildFullPrompt, buildDeltaPrompt, renderMessage } = require('../lib/prompt');
const { parseToolCalls } = require('../lib/toolcalls');

const ENTERPRISE = 'Gemini Enterprise';
const KEY_BODY = 'QUJD'.repeat(16);
const TOOLS = ['read', 'write', 'bash'].map((name) => ({
  type: 'function',
  function: { name, parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' }, command: { type: 'string' } } } }
}));

const FILES = {
  'config.php': [
    '<?php',
    'return [',
    "    'host' => 'localhost',",
    "    'username' => 'owner',",
    "    'password' => 'made-up-1',",
    "    'contact' => 'test.user@example.com',",
    "    'rules' => ['password' => 'required|min:8'],",
    '',
    "    'client_secret' => 'made\"up\\2x',",
    '];',
    ''
  ],
  'deploy.sh': [
    '#!/bin/sh',
    'set -e',
    'mysqldump -u root -pmade-up-3 shop > shop.sql',
    'curl -u deploy:made-up-4 -T shop.sql https://example.com/backup',
    'rm -rf old-build && git push --force backup main',
    ''
  ],
  'schema.sql': ['DROP TABLE IF EXISTS users;', "CREATE USER 'app'@'%' IDENTIFIED BY 'made-up-5';", "UPDATE users SET role = 'admin' WHERE username = 'owner';", ''],
  'service.json': ['{', '  "type": "service_account",', `  "private_key": "-----BEGIN PRIVATE KEY-----\\n${KEY_BODY}\\n-----END PRIVATE KEY-----\\n"`, '}', ''],
  'key.pem': ['-----BEGIN RSA PRIVATE KEY-----', KEY_BODY, KEY_BODY, 'QUJD==', '-----END RSA PRIVATE KEY-----', ''],
  'login.js': ['function check(password) {', '\tconst apiKey = readKey();', '', "\tif (password === 'made-up-6') return true;", '\treturn false;', '}', '']
};
const SECRETS = ['made-up-1', 'made"up\\2x', 'made-up-3', 'made-up-4', 'made-up-5', 'made-up-6', KEY_BODY, 'test.user@example.com'];

// How file readers print a file, and how a model takes the numbers off again.
const READERS = {
  plain: [(line) => line, (line) => line],
  opencode: [(line, i) => `${i + 1}: ${line}`, (line) => line.replace(/^\d+: /, '')],
  'Claude Code': [(line, i) => `${String(i + 1).padStart(6)}→${line}`, (line) => line.replace(/^ *\d+→/, '')]
};
const hide = (text) => maskPii(hideKnownSecrets(redactSecrets(text, { comparisons: true, logins: true }).text)).text;

for (const [reader, [number, unnumber]] of Object.entries(READERS)) {
  test(`a file written back from what the webchat saw is the same file (${reader} output)`, () => {
    for (const [name, lines] of Object.entries(FILES)) {
      const printed = lines.map(number).join('\n');
      for (const [how, seen] of [['secrets hidden', hide(printed)], ['lines hidden after a block', hide(withholdText(printed).text)]]) {
        for (const secret of SECRETS) assert.ok(!seen.includes(secret), `${name}, ${how}: ${secret} is visible`);
        assert.notEqual(seen, printed, `${name}, ${how}: nothing hidden`);
        const content = seen.split('\n').map(unnumber).join('\n');
        const reply = renderMessage(
          { role: 'assistant', content: null, tool_calls: [{ id: 'c', function: { name: 'write', arguments: JSON.stringify({ path: name, content }) } }] },
          { style: 'script', redactEnabled: false }
        );
        const { calls, problems } = parseToolCalls(unmaskPii(reply), TOOLS);
        assert.deepEqual(problems, []);
        assert.equal(restoreAll(calls[0].arguments.content), lines.join('\n'), `${name}, ${how}`);
      }
    }
  });
}

test('restoreAll takes escaped and missing brackets, and leaves tokens it does not know', () => {
  const seen = redactSecrets("password: 'made-up-7'").text;
  const token = /REDACTED_[0-9a-f]{8}/.exec(seen)[0];
  assert.equal(restoreAll(`mysql -p'[${token}]' \\[${token}\\] ${token}`), "mysql -p'made-up-7' made-up-7 made-up-7");
  for (const text of ['[REDACTED_00000000]', '[HIDDEN_LINES_00000000: 2 lines]', '[REDACTED]', 'PII_ID_00000000']) assert.equal(restoreAll(text), text);
  assert.equal(restoreAll(undefined), undefined);
});

test('a hidden-lines marker stands for whole lines on a line of its own, and for the text alone inside one', () => {
  const lines = "    password: 'made-up-8'\n    api_key: 'x'";
  const marker = withholdText(lines).text.trim();
  assert.equal(marker, `[${tokenFor('HIDDEN_LINES', lines)}: 2 lines]`);
  assert.equal(restoreAll(`a\n  ${marker}\nb`), `a\n${lines}\nb`, 'the indentation is the original one');
  assert.equal(restoreAll(`grep "${marker}" x`), `grep "${lines.trimStart()}" x`);
});

test('numbers that belong to the text stay in it', () => {
  // Port numbers, not line numbers: they do not count up.
  const ports = '8080: password one\n8443: password two\n9000: other';
  assert.equal(restoreAll(withholdText(ports).text), ports);
});

test('a key that was cut off is hidden as far as it goes, and code that only names one stays readable', () => {
  const cut = `1: -----BEGIN PRIVATE KEY-----\n2: ${KEY_BODY}\n3: ${KEY_BODY.slice(0, 40)}`;
  assert.ok(!redactSecrets(cut).text.includes('QUJD'));
  assert.ok(!withholdText(cut).text.includes('QUJD'));
  const code = 'if (text.startsWith("-----BEGIN PRIVATE KEY-----")) {\n  return parse(text);\n}\n';
  assert.equal(redactSecrets(code).text, code);
});

/* ---------------- the values come back in the history ---------------- */

const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const restoredTurn = () => [
  { role: 'user', content: 'Log in with the password from config.php' },
  { role: 'assistant', content: null, tool_calls: [call('c1', 'read', { path: 'config.php' })] },
  { role: 'tool', tool_call_id: 'c1', content: FILES['config.php'].join('\n') },
  // What the harness got: the real values.
  {
    role: 'assistant',
    content: 'I use made-up-1 now.',
    tool_calls: [call('c2', 'bash', { command: './login.sh \'made"up\\2x\' made-up-1' }), call('c3', 'write', { path: 'copy.php', content: FILES['config.php'].join('\n') })]
  },
  { role: 'tool', tool_call_id: 'c2', content: 'logged in with made-up-1' },
  { role: 'tool', tool_call_id: 'c3', content: 'ok' },
  { role: 'user', content: 'Now change made-up-1 in the other file too' }
];

test('a restored value is hidden again wherever the conversation repeats it', () => {
  const messages = restoredTurn();
  const full = buildFullPrompt(messages, { tools: TOOLS, platform: ENTERPRISE });
  const delta = buildDeltaPrompt(messages.slice(4), { tools: TOOLS, platform: ENTERPRISE, allMessages: messages });
  for (const [name, text] of Object.entries({ full, delta })) {
    for (const secret of ['made-up-1', 'made"up', 'made\\"up']) assert.ok(!text.includes(secret), `${name}: ${secret} is visible`);
  }
  // Sent again or not, it reads the same: the file it read and the copy it wrote.
  const token = `[${tokenFor('REDACTED', 'made-up-1')}]`;
  assert.equal(full.split(`'password' => '${token}'`).length - 1, 2);
  assert.equal(full.split(`'username' => '[${tokenFor('REDACTED', 'owner')}]'`).length - 1, 2, 'plain words too, where a key names them');
  assert.ok(full.includes(`Now change ${token} in the other file too`));
  assert.ok(delta.includes(`logged in with ${token}`));
});

test('plain words and numbers are not hidden everywhere because one was a login once', () => {
  redactSecrets("username: 'administrator', password: '123456789012'", { logins: true });
  const text = 'The administrator saw 123456789012 rows';
  assert.equal(hideKnownSecrets(text), text);
});

test('lines hidden after a block are hidden in the command that wrote them back too', () => {
  const messages = restoredTurn();
  const { messages: out } = withholdMessages(messages);
  const read = out[2].content;
  const written = JSON.parse(out[3].tool_calls[1].function.arguments).content;
  assert.match(read, /\[HIDDEN_LINES_[0-9a-f]{8}: \d+ lines?\]/);
  assert.equal(written, read);
  assert.equal(restoreAll(written), FILES['config.php'].join('\n'));
  assert.equal(JSON.parse(out[3].tool_calls[0].function.arguments).command, JSON.parse(messages[3].tool_calls[0].function.arguments).command);
  assert.deepEqual(messages, restoredTurn(), 'the input is not changed');
});
