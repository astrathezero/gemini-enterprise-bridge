'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { parseEnvFile, defaultEnvFile, stampConsole, rotateLog } = require('../scripts/service/launch.js');

// Requiring scripts/service/launch.js above must not start the bridge: if it
// did, this test process would never finish.

test('parseEnvFile: comments and blank lines are ignored', () => {
  const warnings = [];
  const parsed = parseEnvFile(
    '# a comment\n\n   \nPORT=8765\n#BRIDGE_HOST=127.0.0.1\n  # indented comment\nBRIDGE_FAST=1\n',
    (m) => warnings.push(m)
  );
  assert.deepEqual(parsed, { PORT: '8765', BRIDGE_FAST: '1' });
  assert.deepEqual(warnings, []);
});

test('parseEnvFile: export prefix and surrounding whitespace are trimmed', () => {
  const parsed = parseEnvFile('export PORT = 9000 \n  export BRIDGE_HOST=127.0.0.1\n');
  assert.deepEqual(parsed, { PORT: '9000', BRIDGE_HOST: '127.0.0.1' });
});

test('parseEnvFile: one pair of matching surrounding quotes is stripped', () => {
  const parsed = parseEnvFile('DOUBLE="hello world"\nSINGLE=\'hello\'\nMISMATCH="hello\'\nINNER="\'x\'"\nEMPTY=""\n');
  assert.equal(parsed.DOUBLE, 'hello world');
  assert.equal(parsed.SINGLE, 'hello');
  assert.equal(parsed.MISMATCH, '"hello\'');
  assert.equal(parsed.INNER, "'x'");
  assert.equal(parsed.EMPTY, '');
});

test('parseEnvFile: "=" inside a value is preserved', () => {
  const parsed = parseEnvFile('TOKEN=a=b=c\nURL=http://x.test/?a=1&b=2\n');
  assert.equal(parsed.TOKEN, 'a=b=c');
  assert.equal(parsed.URL, 'http://x.test/?a=1&b=2');
});

test('parseEnvFile: invalid keys and lines without "=" are skipped with a warning', () => {
  const warnings = [];
  const parsed = parseEnvFile('1PORT=8765\nBAD-KEY=x\nNO_EQUALS_HERE\n=orphan\nGOOD=yes\n', (m) => warnings.push(m));
  assert.deepEqual(parsed, { GOOD: 'yes' });
  assert.equal(warnings.length, 4);
  // Warnings must never leak values.
  assert.ok(warnings.every((m) => !m.includes('8765') && !m.includes('orphan')), warnings.join('\n'));
});

test('parseEnvFile: CRLF line endings', () => {
  const parsed = parseEnvFile('PORT=8765\r\nBRIDGE_MASK_PII="1"\r\n\r\n# comment\r\n');
  assert.deepEqual(parsed, { PORT: '8765', BRIDGE_MASK_PII: '1' });
});

test('parseEnvFile: later keys overwrite earlier ones', () => {
  const parsed = parseEnvFile('PORT=1111\nPORT=2222\n');
  assert.deepEqual(parsed, { PORT: '2222' });
});

test('defaultEnvFile: honours GEMINI_BRIDGE_ENV_FILE', () => {
  const prev = process.env.GEMINI_BRIDGE_ENV_FILE;
  const custom = '/tmp/somewhere-else/service.env';
  process.env.GEMINI_BRIDGE_ENV_FILE = custom;
  try {
    assert.equal(defaultEnvFile(), custom);
  } finally {
    if (prev === undefined) delete process.env.GEMINI_BRIDGE_ENV_FILE;
    else process.env.GEMINI_BRIDGE_ENV_FILE = prev;
  }
});

test('stampConsole: local time in front, format arguments and objects kept', () => {
  const lines = [];
  const fake = {};
  for (const name of ['log', 'info', 'warn', 'error']) fake[name] = (...args) => lines.push([name, ...args]);
  stampConsole(fake, () => new Date(2026, 0, 5, 7, 8, 9, 40));

  fake.log('\x1b[36m[Bridge] %s\x1b[0m', 'ready');
  fake.warn('\n[Bridge Connected]');
  fake.error({ code: 1 });
  fake.log();
  assert.deepEqual(lines, [
    ['log', '2026-01-05 07:08:09.040 \x1b[36m[Bridge] %s\x1b[0m', 'ready'],
    ['warn', '\n2026-01-05 07:08:09.040 [Bridge Connected]'],
    ['error', '2026-01-05 07:08:09.040', { code: 1 }],
    ['log', '2026-01-05 07:08:09.040 ']
  ]);
});

test('rotateLog: a big log is emptied in place, so an open append handle goes on in the same file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-log-'));
  const file = path.join(dir, 'bridge.log');
  try {
    assert.equal(rotateLog(file, 10), false, 'no log yet');
    fs.writeFileSync(file, 'short');
    assert.equal(rotateLog(file, 10), false, 'under the limit');

    const open = fs.openSync(file, 'a'); // as launchd holds it
    fs.writeSync(open, ' and then some');
    assert.equal(rotateLog(file, 10), true);
    fs.writeSync(open, 'next line');
    fs.closeSync(open);
    assert.equal(fs.readFileSync(`${file}.1`, 'utf8'), 'short and then some');
    assert.equal(fs.readFileSync(file, 'utf8'), 'next line');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
