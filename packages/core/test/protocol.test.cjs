// Wire protocol v2 tests: the TS and Rust implementations must agree.
// Run after `npm run build` (needs dist/ and the native rust-core module).
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseClientFrame,
  encodePatchFrame,
  encodeHookFrame,
  encodeNavigateFrame
} = require('../dist/protocol.js');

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
  JSON.stringify(['p']),
  JSON.stringify(['h', ID, 'point', { x: [1, 2.5, null], s: NASTY, ok: true }]),
  JSON.stringify(['h', ID, 'n', null]),
  JSON.stringify(['h', ID, 'n', 42]),
  JSON.stringify(['l', ID]),
  JSON.stringify(['e', ID, 'save', '', false, 'button', 7]),
  JSON.stringify(['e', ID, 'save', '', false, 'button', 0]),
  JSON.stringify(['e', ID, 'k', 'x', false, 'input', 3, { key: 'Enter', ctrlKey: true }]),
  JSON.stringify(['e', ID, 'k', '', false, 'div', 4, { key: NASTY, metaKey: true, extra: [1] }])
];
const invalid = [
  '"p"',
  '"e|abc12345|x||0|button"',
  '[]',
  '["e",""]',
  '["e","id","x","",1,"b"]',
  '["h","id","x"]',
  '["h","","x",1]',
  '["h","id","",1]',
  '["h","id",1,1]',
  '["h","id","x",1,2]',
  '["l"]',
  '["l",""]',
  '["l",1]',
  '["l","id","x"]',
  '["e","id","x","",false,"b",-1]',
  '["e","id","x","",false,"b",1.5]',
  '["e","id","x","",false,"b","1"]',
  '["e","id","x","",false,"b",null]',
  '["e","id","x","",false,"b",9007199254740992]',
  '["e","id","x","",false,"b",1,2]',
  '["e","id","x","",false,"b",1,{"key":"a"},3]',
  '["e","id","x","",false,"b",null,{"key":"a"}]',
  '["e","id","x","",false,"b",1,null]',
  '["e","id","x","",false,"b",1,[]]',
  '["e","id","x","",false,"b",1,{}]',
  '["e","id","x","",false,"b",1,{"key":1}]',
  '["e","id","x","",false,"b",1,{"key":"a","altKey":"1"}]'
];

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
  assert.deepEqual(parseClientFrame(frames[4]), {
    kind: 'h',
    componentId: ID,
    eventName: 'point',
    payload: { x: [1, 2.5, null], s: NASTY, ok: true }
  });
  assert.deepEqual(parseClientFrame(frames[5]).payload, null);
  assert.deepEqual(parseClientFrame(frames[7]), { kind: 'l', componentId: ID });
  assert.equal(parseClientFrame(frames[8]).ref, 7);
  assert.equal(parseClientFrame(frames[9]).ref, 0);
  assert.equal('ref' in parseClientFrame(frames[1]), false, 'old clients: no ref key');
  assert.equal('meta' in parseClientFrame(frames[8]), false, 'no meta key without meta');
  assert.deepEqual(parseClientFrame(frames[10]).meta, {
    key: 'Enter',
    ctrlKey: true,
    shiftKey: false,
    altKey: false,
    metaKey: false
  });
  assert.deepEqual(parseClientFrame(frames[11]).meta, {
    key: NASTY,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: true
  });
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
  const html = text => `<div data-livets-id="${ID}"><span>${text}</span></div>`;
  const TEXT = 'a|b "q" back\\slash\nline \u2028 æøå 🦀';

  // Targeted text patch
  assert.deepEqual(JSON.parse(engine.renderComponentMessage(ID, html('0'), html(TEXT))), [
    'p',
    ID,
    [['t', '0', TEXT]]
  ]);

  // Markup-like content (escaped as html`` would) must round-trip as decoded text
  const esc = t => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const msg = JSON.parse(engine.renderComponentMessage(ID, html('0'), html(esc(NASTY))));
  assert.deepEqual(msg, ['p', ID, [['t', '0', NASTY]]]);

  assert.equal(engine.renderComponentMessage(ID, html('0'), html('0')), null);
});

test('TS patch frame encoding', () => {
  assert.deepEqual(JSON.parse(encodePatchFrame(ID, [['e', '', NASTY]])), [
    'p',
    ID,
    [['e', '', NASTY]]
  ]);
});

test('TS hook frame encoding', () => {
  assert.deepEqual(JSON.parse(encodeHookFrame(ID, 'data', { v: [1, NASTY] })), [
    'h',
    ID,
    'data',
    { v: [1, NASTY] }
  ]);
  assert.deepEqual(JSON.parse(encodeHookFrame(ID, 'data', undefined)), ['h', ID, 'data', null]);
});

test('TS navigate frame encoding', () => {
  assert.deepEqual(JSON.parse(encodeNavigateFrame({ to: '/a?b=1#c', kind: 'live' })), [
    'n',
    { to: '/a?b=1#c', kind: 'live' }
  ]);
  assert.deepEqual(
    JSON.parse(encodeNavigateFrame({ to: 'https://x.test/', kind: 'full', replace: true })),
    ['n', { to: 'https://x.test/', kind: 'full', replace: true }]
  );
});
