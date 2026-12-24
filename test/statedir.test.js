'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const { stateDir, statePath } = require('../lib/statedir');

const repo = path.join(__dirname, '..');

test('stateDir: outside the checkout by default, so a synced folder does not upload it', () => {
  const dir = stateDir({});
  assert.ok(path.isAbsolute(dir));
  assert.ok(path.relative(repo, dir).startsWith('..'), dir);
  assert.ok(dir.startsWith(os.homedir()), dir);
});

test('stateDir: BRIDGE_STATE_DIR wins; blank means the default', () => {
  assert.equal(stateDir({ BRIDGE_STATE_DIR: '/tmp/somewhere' }), path.resolve('/tmp/somewhere'));
  assert.equal(stateDir({ BRIDGE_STATE_DIR: '  ' }), stateDir({}));
});

test('stateDir: tests, and the bridges they start, stay out of the real folder', () => {
  assert.ok(process.env.NODE_TEST_CONTEXT, 'set by node --test');
  assert.notEqual(stateDir(), stateDir({}));
  assert.equal(statePath('mask.key'), path.join(stateDir(), 'mask.key'));
});
