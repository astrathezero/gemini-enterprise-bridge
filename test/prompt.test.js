'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isImageAttachment,
  visionPrereadEnabled,
  prependVisionSummary
} = require('../lib/prompt');

test('isImageAttachment detects image mime types and extensions', () => {
  assert.equal(isImageAttachment({ type: 'image/png' }), true);
  assert.equal(isImageAttachment({ type: 'IMAGE/JPEG; charset=binary' }), true);
  assert.equal(isImageAttachment({ mime: 'image/webp' }), true);
  assert.equal(isImageAttachment({ name: 'photo.JPG' }), true);
  assert.equal(isImageAttachment({ filename: 'shot.jpeg' }), true);
  assert.equal(isImageAttachment({ name: 'a.png' }), true);
  assert.equal(isImageAttachment({ name: 'a.webp' }), true);
  assert.equal(isImageAttachment({ name: 'a.gif' }), true);
  assert.equal(isImageAttachment({ name: 'a.bmp' }), true);
  assert.equal(isImageAttachment({ name: 'a.svg' }), true);
});

test('isImageAttachment rejects non-images and non-objects', () => {
  assert.equal(isImageAttachment({ type: 'application/pdf', name: 'doc.pdf' }), false);
  assert.equal(isImageAttachment({ type: 'text/plain', name: 'notes.txt' }), false);
  assert.equal(isImageAttachment({ name: 'png' }), false);
  assert.equal(isImageAttachment(null), false);
  assert.equal(isImageAttachment('image/png'), false);
});

test('visionPrereadEnabled is on unless explicitly disabled', () => {
  assert.equal(visionPrereadEnabled({}), true);
  assert.equal(visionPrereadEnabled({ BRIDGE_VISION_PREREAD: '' }), true);
  assert.equal(visionPrereadEnabled({ BRIDGE_VISION_PREREAD: '1' }), true);
  for (const off of ['0', 'false', 'off', 'no', 'none', ' OFF ', 'No']) {
    assert.equal(visionPrereadEnabled({ BRIDGE_VISION_PREREAD: off }), false, off);
  }
});

test('prependVisionSummary prepends a labeled block and skips empty summaries', () => {
  const out = prependVisionSummary('what is this?', '  A button labeled Save.  ', 2);
  assert.equal(
    out,
    '[Attached image analysis (2 image(s), read via Gemini Enterprise vision)]:\nA button labeled Save.\n\nwhat is this?'
  );
  assert.equal(prependVisionSummary('hello', '', 1), 'hello');
  assert.equal(prependVisionSummary('hello', '   ', 1), 'hello');
  assert.equal(prependVisionSummary('hello', null, 1), 'hello');
});
