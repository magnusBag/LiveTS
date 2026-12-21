// Wire protocol v2 tests: the TS and Rust implementations must agree.
// Run after `npm run build` (needs dist/ and the native rust-core module).
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseClientFrame, encodePatchFrame } = require('../dist/protocol.js');

let engine = null;
try {
  const { LiveTsEngine } = require('@magnusbag/livets-rust-core');
  engine = new LiveTsEngine();
} catch {
  // native module not built; Rust-side tests are skipped
}

const ID = '3f2a6c1e-9d4b-4c8a-b1e2-7f6d5c4b3a21';
const NASTY = 'a|b "q" back\\slash\nline æøå 🦀 </script> \u2028';

const frames = [
  JSON.stringify(['e', ID, 'input', NASTY, true, 'input']),
  JSON.stringify(['e', ID, 'increment', '', false, 'button']),
  JSON.stringify(['j', ID, 'tok|"en']),
  JSON.stringify(['p'])
];
const invalid = ['"p"', '"e|abc12345|x||0|button"', '[]', '["e",""]', '["e","id","x","",1,"b"]'];

test('TS parser decodes v2 frames losslessly', () => {
  assert.deepEqual(parseClientFrame(frames[0]), {
    kind: 'e',
    componentId: ID,
    eventName: 'input',
    value: NASTY,
    checked: true,
    tagName: 'input'
  });
  assert.deepEqual(parseClientFrame(frames[2]), { kind: 'j', componentId: ID, token: 'tok|"en' });
  assert.deepEqual(parseClientFrame(frames[3]), { kind: 'p' });
  for (const raw of invalid) assert.throws(() => parseClientFrame(raw), raw);
});

test('Rust and TS parsers agree', { skip: !engine }, () => {
  for (const raw of frames) {
    assert.deepEqual(JSON.parse(engine.parseClientFrame(raw)), parseClientFrame(raw));
  }
  for (const raw of invalid) assert.throws(() => engine.parseClientFrame(raw), raw);
  assert.equal(engine.isPingMessage('["p"]'), true);
});

test('engine messages are valid JSON with content intact', { skip: !engine }, () => {
  const html = text => `<div data-livets-id="${ID}"><span data-ts-sel="s1">${text}</span></div>`;
  const TEXT = 'a|b "q" back\\slash\nline \u2028 æøå 🦀';

  // Targeted text patch
  assert.deepEqual(JSON.parse(engine.renderComponentMessage(ID, html('0'), html(TEXT))), [
    'p',
    ID,
    [['t', 's1', TEXT]]
  ]);

  // Whatever the differ does with markup-like content, the frame must be valid JSON
  const msg = JSON.parse(engine.renderComponentMessage(ID, html('0'), html(NASTY)));
  assert.equal(msg[0], 'p');
  assert.equal(msg[1], ID);
  assert.ok(JSON.stringify(msg[2]).includes(JSON.stringify(NASTY).slice(1, -1)));

  assert.equal(engine.renderComponentMessage(ID, html('0'), html('0')), null);
});

test('TS patch frame encoding', () => {
  assert.deepEqual(JSON.parse(encodePatchFrame(ID, [['e', '', NASTY]])), [
    'p',
    ID,
    [['e', '', NASTY]]
  ]);
});
