'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { maskPii, unmaskPii, hasUnknownToken, isPiiMaskEnabled, isCardNumber, tokenFor } = require('../lib/pii');
const { buildFullPrompt, buildDeltaPrompt, buildCorrection } = require('../lib/prompt');

const expectedToken = tokenFor;

/** Runs fn with BRIDGE_MASK_PII set to value (deleted when undefined), restoring the old value after. */
function withMaskEnv(value, fn) {
  const prev = process.env.BRIDGE_MASK_PII;
  if (value === undefined) delete process.env.BRIDGE_MASK_PII;
  else process.env.BRIDGE_MASK_PII = value;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.BRIDGE_MASK_PII;
    else process.env.BRIDGE_MASK_PII = prev;
  }
}

/* ---------------- maskPii: matching values ---------------- */

test('masks a standalone 13-digit Thai ID with a deterministic token', () => {
  const vault = new Map();
  const { text, count } = maskPii(`'1100500123456'`, vault);
  assert.equal(count, 1);
  assert.equal(text, `'${expectedToken('PII_ID', '1100500123456')}'`);
  assert.match(text, /PII_ID_[0-9a-f]{8}/);
  assert.ok(!text.includes('1100500123456'));
  assert.equal(vault.get(expectedToken('PII_ID', '1100500123456')), '1100500123456');
});

test('masks a dashed Thai ID', () => {
  const vault = new Map();
  const { text, count } = maskPii('id 1-1005-00123-45-6 end', vault);
  assert.equal(count, 1);
  assert.equal(text, `id ${expectedToken('PII_ID', '1-1005-00123-45-6')} end`);
});

test('masks a Thai bank account number', () => {
  const vault = new Map();
  const { text, count } = maskPii(`'123-4-56789-0'`, vault);
  assert.equal(count, 1);
  assert.equal(text, `'${expectedToken('PII_ACCT', '123-4-56789-0')}'`);
  assert.match(text, /PII_ACCT_[0-9a-f]{8}/);
});

test('masks a Luhn-valid card number in a PHP test line and restores it', () => {
  const vault = new Map();
  const line = "['kind' => 'credit_card', 'name' => 'บัตร', 'card_last4' => '4111111111111111']";
  const { text, count } = maskPii(line, vault);
  assert.equal(count, 1);
  const token = expectedToken('PII_CARD', '4111111111111111');
  assert.ok(text.includes(`'card_last4' => '${token}'`));
  assert.ok(!text.includes('4111111111111111'));
  assert.equal(unmaskPii(text, vault), line);
});

test('masks grouped card numbers, Amex included', () => {
  const vault = new Map();
  for (const card of ['4111 1111 1111 1111', '5555-5555-5555-4444', '3782 822463 10005']) {
    const { text, count } = maskPii(`card ${card} end`, vault);
    assert.equal(count, 1, card);
    assert.equal(text, `card ${expectedToken('PII_CARD', card)} end`);
  }
});

test('leaves long digit runs that fail the Luhn check alone', () => {
  assert.equal(isCardNumber('4111111111111112'), false);
  assert.equal(isCardNumber('0000000000000000'), false);
  assert.equal(isCardNumber('4111111111111111'), true);
  const { text, count } = maskPii('order 4111111111111112 and last4 1111', new Map());
  assert.equal(count, 0);
  assert.equal(text, 'order 4111111111111112 and last4 1111');
});

test('masks a card number grouped with dots', () => {
  const vault = new Map();
  const { text, count } = maskPii('card 4111.1111.1111.1111 end', vault);
  assert.equal(count, 1);
  assert.equal(text, `card ${expectedToken('PII_CARD', '4111.1111.1111.1111')} end`);
  assert.equal(unmaskPii(text, vault), 'card 4111.1111.1111.1111 end');
});

test('a quota percentage that reads as a Visa number keeps its first decimals only', () => {
  // The two lines Gemini Enterprise blocked on 2026-12-24: without its dot,
  // 45.44065068333333 is a Luhn-valid 16-digit number starting with 4.
  assert.equal(isCardNumber('4544065068333333'), true);
  const vault = new Map();
  const json = '"usedPct": 54.55934931666667,\n"remainingPct": 45.44065068333333,';
  const { text, count } = maskPii(json, vault);
  assert.equal(count, 2);
  assert.equal(
    text,
    `"usedPct": 54.5593${expectedToken('PII_NUM', '4931666667')},\n"remainingPct": 45.4406${expectedToken('PII_NUM', '5068333333')},`
  );
  assert.ok(!text.includes('PII_CARD'));
  assert.equal(unmaskPii(text, vault), json);
});

test('a decimal keeps its exponent, and digits after the dot are not masked as an ID', () => {
  const vault = new Map();
  const line = 'p=4.111111111111111e-05 total 100.4567890123456.';
  const { text, count } = maskPii(line, vault);
  assert.equal(count, 2);
  assert.equal(text, `p=4.1111${expectedToken('PII_NUM', '11111111111')}e-05 total 100.4567${expectedToken('PII_NUM', '890123456')}.`);
  assert.equal(unmaskPii(text, vault), line);
});

test('leaves other decimals, versions, IP addresses and numeric e-mail names alone', () => {
  const line = 'pct 10.213363083333334 32.2502545 3.14159, v1.2.3, 192.168.10.254, took 51.709s';
  assert.deepEqual(maskPii(line, new Map()), { text: line, count: 0 });

  const vault = new Map();
  const mail = 'to 45.44065068333333@example.com';
  const { text } = maskPii(mail, vault);
  assert.equal(text, `to ${expectedToken('PII_EMAIL', '45.44065068333333@example.com')}`);
  assert.equal(unmaskPii(text, vault), mail);
});

test('no decimal reads as an ID or card number after masking, and every one is restored', () => {
  let seed = 20261224;
  const random = () => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  let masked = 0;
  for (let i = 0; i < 20000; i++) {
    const value = String(random() * 10 ** Math.floor(random() * 12));
    const vault = new Map();
    const { text, count } = maskPii(`"v": ${value},`, vault);
    masked += count;
    assert.equal(unmaskPii(text, vault), `"v": ${value},`);
    const [, int, frac = ''] = /^"v": (\d+)(?:\.(\d+))?/.exec(text) || [null, '', ''];
    for (const digits of [int + frac, frac]) {
      assert.ok(digits.length !== 13 && !isCardNumber(digits), `${value} -> ${text}`);
    }
  }
  assert.ok(masked > 1000, `only ${masked} masked`);
});

test('a 13-digit Thai ID is still masked as an ID, not a card', () => {
  const { text } = maskPii('1100500123456', new Map());
  assert.equal(text, expectedToken('PII_ID', '1100500123456'));
});

test('masks e-mail addresses from a PHP test and restores them', () => {
  const vault = new Map();
  const line = "['to' => 'payee@vendor.test, boss@vendor.test'], replyTo 'acc@seller.test'.";
  const { text, count } = maskPii(line, vault);
  assert.equal(count, 3);
  assert.ok(text.includes(expectedToken('PII_EMAIL', 'payee@vendor.test')));
  assert.ok(!text.includes('@'));
  assert.equal(unmaskPii(text, vault), line);
});

test('leaves SSH remotes, noreply trailers and npm scopes alone', () => {
  const line = 'git@github.com:owner/repo.git <noreply@anthropic.com> @types/node user@localhost';
  assert.deepEqual(maskPii(line, new Map()), { text: line, count: 0 });
});

test('masks Thai phone numbers in dashed, +66 and plain mobile forms', () => {
  const vault = new Map();
  const line = "['phone' => '02-111-2222'] 081-234-5678, +66 81 234 5678, 0812345678";
  const { text, count } = maskPii(line, vault);
  assert.equal(count, 4);
  for (const phone of ['02-111-2222', '081-234-5678', '+66 81 234 5678', '0812345678']) assert.ok(!text.includes(phone), phone);
  assert.equal(unmaskPii(text, vault), line);
});

test('masks a US SSN but not unissued numbers or dates', () => {
  const { text, count } = maskPii('ssn 123-45-6789 vs 000-12-3456 vs 2026-12-07', new Map());
  assert.equal(count, 1);
  assert.equal(text, `ssn ${expectedToken('PII_SSN', '123-45-6789')} vs 000-12-3456 vs 2026-12-07`);
});

test('masks undashed account numbers only under an account key', () => {
  const vault = new Map();
  const line = `'account_no' => '1234567890', bankAccount: "123 456 7890", 'payment_account_id' => '5', ts 1733990000`;
  const { text, count } = maskPii(line, vault);
  assert.equal(count, 2);
  assert.ok(text.includes(`'account_no' => '${expectedToken('PII_ACCT', '1234567890')}'`));
  assert.ok(text.includes("'payment_account_id' => '5'"));
  assert.ok(text.includes('ts 1733990000'));
  assert.equal(unmaskPii(text, vault), line);
});

test('the same value always gets the same token, across vaults and occurrences', () => {
  const first = maskPii('1100500123456 and 1100500123456', new Map());
  assert.equal(first.count, 2);
  const token = expectedToken('PII_ID', '1100500123456');
  assert.equal(first.text, `${token} and ${token}`);

  const second = maskPii('1100500123456', new Map());
  assert.equal(second.text, token);
});

test('round-trip restores the original text exactly', () => {
  const vault = new Map();
  const input = `php: $id = '1100500123456'; $tax = "0105565001560"; $acct = '123-4-56789-0'; $dashed = 1-1005-00123-45-6;`;
  const { text, count } = maskPii(input, vault);
  assert.equal(count, 4);
  assert.ok(!text.includes('1100500123456'));
  assert.ok(!text.includes('0105565001560'));
  assert.ok(!text.includes('123-4-56789-0'));
  assert.ok(!text.includes('1-1005-00123-45-6'));
  assert.equal(unmaskPii(text, vault), input);
});

test('uses the module-level default vault when none is passed', () => {
  const { text, count } = maskPii('id 1100500123456');
  assert.equal(count, 1);
  assert.equal(unmaskPii(text), 'id 1100500123456');
});

test('unknown tokens are left as-is by unmaskPii', () => {
  assert.equal(unmaskPii('token PII_ID_deadbeef here', new Map()), 'token PII_ID_deadbeef here');
  assert.equal(unmaskPii('plain text, nothing to restore', new Map()), 'plain text, nothing to restore');
});

/* ---------------- maskPii: values that must not be masked ---------------- */

test('does not mask digit runs of the wrong length or glued to letters', () => {
  const vault = new Map();
  const cases = [
    '123456789012', // 12 digits
    '12345678901234', // 14 digits
    '70319820', // 8 digits
    '2026-09-18', // a date, not a dashed ID/account
    '0105565001560abc', // 13 digits glued to letters
    'abc1100500123456', // 13 digits glued to a letter in front
    '1123-4-56789-0', // bank shape inside a longer dashed run
    '123-4-56789-01' // bank shape as the head of a longer dashed run
  ];
  for (const input of cases) {
    assert.deepEqual(maskPii(input, vault), { text: input, count: 0 }, input);
  }
  // Note: a millisecond timestamp such as 1733990000000 is a standalone
  // 13-digit run, so it WILL be masked. That is acceptable (it round-trips
  // through the vault), so it is deliberately not asserted here.
});

/* ---------------- unmaskPii inside JSON tool calls ---------------- */

test('unmaskPii restores tokens inside a JSON tool-call arguments string', () => {
  const vault = new Map();
  const { text: maskedPrompt } = maskPii(`$row = ['id' => '1100500123456'];`, vault);
  const token = maskedPrompt.match(/PII_ID_[0-9a-f]{8}/)[0];

  const reply = JSON.stringify({
    name: 'edit_file',
    arguments: { old_string: `$row = ['id' => '${token}'];`, new_string: `$row = ['id' => '${token}', 'ok' => true];` }
  });
  const restored = unmaskPii(reply, vault);
  const parsed = JSON.parse(restored);
  assert.equal(parsed.arguments.old_string, `$row = ['id' => '1100500123456'];`);
  assert.equal(parsed.arguments.new_string, `$row = ['id' => '1100500123456', 'ok' => true];`);
});

/* ---------------- isPiiMaskEnabled ---------------- */

test('isPiiMaskEnabled: env forces on/off, unset means Gemini Enterprise only', () => {
  assert.equal(isPiiMaskEnabled('Gemini Enterprise', {}), true);
  assert.equal(isPiiMaskEnabled('Gemini', {}), false);
  assert.equal(isPiiMaskEnabled(undefined, {}), false);
  assert.equal(isPiiMaskEnabled('Gemini', { BRIDGE_MASK_PII: '1' }), true);
  assert.equal(isPiiMaskEnabled('Gemini Enterprise', { BRIDGE_MASK_PII: '0' }), false);
  assert.equal(isPiiMaskEnabled(undefined, { BRIDGE_MASK_PII: '1' }), true);
});

/* ---------------- prompt builder integration ---------------- */

const TOOLS = [
  {
    type: 'function',
    function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }
  }
];
const sys = { role: 'system', content: 'You are an agent.' };
const user = { role: 'user', content: 'What is in test.php?' };
const call = { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"test.php"}' } };
const assistant = { role: 'assistant', content: null, tool_calls: [call] };
const piiToolResult = {
  role: 'tool',
  tool_call_id: 'call_1',
  content: `<?php $id = '1100500123456'; $acct = '123-4-56789-0'; ?>`
};
const MESSAGES = [sys, user, assistant, piiToolResult];

test('full prompt masks IDs for Gemini Enterprise but keeps them for Gemini', () => {
  withMaskEnv(undefined, () => {
    const enterprise = buildFullPrompt(MESSAGES, { tools: TOOLS, platform: 'Gemini Enterprise' });
    assert.ok(!enterprise.includes('1100500123456'), enterprise);
    assert.ok(!enterprise.includes('123-4-56789-0'), enterprise);
    assert.match(enterprise, /PII_ID_[0-9a-f]{8}/);
    assert.match(enterprise, /PII_ACCT_[0-9a-f]{8}/);

    const gemini = buildFullPrompt(MESSAGES, { tools: TOOLS, platform: 'Gemini' });
    assert.ok(gemini.includes('1100500123456'), gemini);
    assert.ok(gemini.includes('123-4-56789-0'), gemini);
  });
});

test('BRIDGE_MASK_PII=0 disables masking for Gemini Enterprise; =1 forces it for Gemini', () => {
  withMaskEnv('0', () => {
    const text = buildFullPrompt(MESSAGES, { tools: TOOLS, platform: 'Gemini Enterprise' });
    assert.ok(text.includes('1100500123456'), text);
  });
  withMaskEnv('1', () => {
    const text = buildFullPrompt(MESSAGES, { tools: TOOLS, platform: 'Gemini' });
    assert.ok(!text.includes('1100500123456'), text);
    assert.match(text, /PII_ID_[0-9a-f]{8}/);
  });
});

test('an explicit maskPii:false option skips masking', () => {
  withMaskEnv(undefined, () => {
    const text = buildFullPrompt(MESSAGES, { tools: TOOLS, platform: 'Gemini Enterprise', maskPii: false });
    assert.ok(text.includes('1100500123456'), text);
  });
});

test('the lone-user-message early return is masked too', () => {
  withMaskEnv(undefined, () => {
    const text = buildFullPrompt([{ role: 'user', content: 'my id is 1100500123456' }], { platform: 'Gemini Enterprise' });
    assert.ok(!text.includes('1100500123456'), text);
    assert.match(text, /PII_ID_[0-9a-f]{8}/);
  });
});

test('delta prompt and correction prompts mask for Gemini Enterprise', () => {
  withMaskEnv(undefined, () => {
    const delta = buildDeltaPrompt([piiToolResult], {
      tools: TOOLS,
      allMessages: MESSAGES,
      platform: 'Gemini Enterprise'
    });
    assert.ok(!delta.includes('1100500123456'), delta);
    assert.match(delta, /PII_ID_[0-9a-f]{8}/);

    const correction = buildCorrection(['the id 1100500123456 was not quoted'], TOOLS, { platform: 'Gemini Enterprise' });
    assert.ok(!correction.includes('1100500123456'), correction);
    assert.match(correction, /PII_ID_[0-9a-f]{8}/);
  });
});

/* ---------------- ordinary code stays readable ---------------- */

test('placeholders written with zeros only are not masked', () => {
  const text = "id 0000000000000, 0-0000-00000-00-0, bank 000-0-00000-0, 'account_no' => '0000000000'";
  assert.deepEqual(maskPii(text, new Map()), { text, count: 0 });
});

test('a time in milliseconds stays readable unless its check digit makes it a possible ID', () => {
  const start = '176600000000'; // a day in December 2025, last digit added below
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(start[i]) * (13 - i);
  const checkDigit = (11 - (sum % 11)) % 10;
  for (let last = 0; last < 10; last++) {
    const { count } = maskPii(`{"at":${start}${last}}`, new Map());
    assert.equal(count, last === checkDigit ? 1 : 0, `last digit ${last}`);
  }
});

test('more values than one long file holds all come back', () => {
  const text = Array.from({ length: 6000 }, (_, i) => `user${i}@example.com`).join('\n');
  const masked = maskPii(text).text;
  assert.ok(!masked.includes('@example.com'));
  assert.equal(unmaskPii(masked), text);
});

test('two values never share a token', () => {
  const taken = tokenFor('PII_ID', 'first', new Map());
  const other = tokenFor('PII_ID', 'first', new Map([[taken, 'second']]));
  assert.notEqual(other, taken);
  assert.equal(tokenFor('PII_ID', 'first', new Map([[taken, 'first']])), taken);
});

test('hasUnknownToken is true only for tokens the vault cannot turn back', () => {
  const vault = new Map();
  const { text } = maskPii('mail test.user@example.com', vault);
  assert.equal(hasUnknownToken(text, vault), false);
  assert.equal(hasUnknownToken(text, new Map()), true);
  assert.equal(hasUnknownToken('nothing masked here', new Map()), false);
});
