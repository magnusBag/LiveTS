import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createJoinToken, verifyJoinToken, generateServerSecret } from '../join-token';

test('verifyJoinToken accepts a token for the same component and secret', () => {
  const secret = generateServerSecret();
  const token = createJoinToken(secret, 'abc');
  assert.equal(verifyJoinToken(secret, 'abc', token), true);
});

test('verifyJoinToken rejects bad tokens', () => {
  const secret = generateServerSecret();
  const token = createJoinToken(secret, 'abc');
  assert.equal(verifyJoinToken(secret, 'abd', token), false, 'other component');
  assert.equal(verifyJoinToken(generateServerSecret(), 'abc', token), false, 'other secret');
  assert.equal(
    verifyJoinToken(secret, 'abc', token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A')),
    false
  );
  assert.equal(verifyJoinToken(secret, 'abc', ''), false);
  assert.equal(verifyJoinToken(secret, 'abc', token + 'x'), false);
  assert.equal(verifyJoinToken(secret, 'abc', undefined), false);
  assert.equal(verifyJoinToken(secret, 'abc', 123 as any), false);
});
