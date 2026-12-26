'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const NEON = { providerID: 'gemini-bridge', id: 'gemini-enterprise-neon' };
const EMBER = { providerID: 'opencode-go', id: 'muse-ember-1.1' };
const FREE = { providerID: 'opencode', id: 'deepseek-v4.1-flash-free' };
const BLOCK = 'provider.content-filter';

async function session(model) {
  const { default: plugin } = await import('../scripts/opencode-block-fallback/index.js');
  const hooks = {};
  const s = { model };
  await plugin.setup({
    session: {
      hook: async (name, fn) => { hooks[name] = fn; },
      get: async () => ({ model: s.model }),
      switchModel: async (input) => { s.model = input.model; }
    }
  });
  s.fail = async (type, retry = false) => {
    const event = { sessionID: 's1', model: s.model, error: { type }, decision: { retry } };
    await hooks.retry(event);
    return event.decision.retry;
  };
  s.prompt = () => hooks.prompt({ sessionID: 's1' });
  return s;
}

test('a blocked step goes on with Ember, and the next message returns to Gemini', async () => {
  const s = await session(NEON);
  assert.equal(await s.fail(BLOCK), true);
  assert.deepEqual(s.model, EMBER);
  await s.prompt();
  assert.deepEqual(s.model, NEON);
});

test('a fallback that is out of quota hands over to the next one, then stops', async () => {
  const s = await session(NEON);
  await s.fail(BLOCK);
  assert.equal(await s.fail('provider.go-limit'), true);
  assert.deepEqual(s.model, FREE);
  assert.equal(await s.fail('provider.free-limit'), false);
  assert.deepEqual(s.model, FREE);
  await s.prompt();
  assert.deepEqual(s.model, NEON);
});

test('a passing error of the fallback is left to opencode\'s own retry', async () => {
  const s = await session(NEON);
  await s.fail(BLOCK);
  assert.equal(await s.fail('provider.rate-limit', true), true);
  assert.deepEqual(s.model, EMBER);
});

test('other Gemini errors and sessions on other models are left alone', async () => {
  const gemini = await session(NEON);
  assert.equal(await gemini.fail('provider.quota'), false);
  assert.deepEqual(gemini.model, NEON);
  const ember = await session(EMBER);
  assert.equal(await ember.fail(BLOCK), false);
  assert.deepEqual(ember.model, EMBER);
});

test('a model the user picked after the switch is kept', async () => {
  const s = await session(NEON);
  await s.fail(BLOCK);
  s.model = FREE;
  await s.prompt();
  assert.deepEqual(s.model, FREE);
});
