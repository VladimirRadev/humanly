import { test } from 'node:test';
import assert from 'node:assert/strict';
import { signSession, verifySession } from '../lib/session.mjs';

const secret = 'test-secret-at-least-32-characters-long';

test('a signed session verifies and carries only uid and username', () => {
  const token = signSession({ uid: 'u1', username: 'alice' }, secret, 1000);
  assert.deepEqual(verifySession(token, secret, 2000), { uid: 'u1', username: 'alice' });
});

test('tampered, foreign, expired or malformed tokens are rejected', () => {
  const token = signSession({ uid: 'u1', username: 'alice' }, secret, 1000);
  const [body, sig] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ uid: 'u2', username: 'mallory', exp: 9e15 })).toString('base64url');
  assert.equal(verifySession(`${forged}.${sig}`, secret, 2000), null);
  assert.equal(verifySession(token, 'another-secret-also-32-characters-xx', 2000), null);
  assert.equal(verifySession(token, secret, 1000 + 24 * 3600e3 + 1), null);
  for (const bad of ['', 'abc', `${body}.`, `.${sig}`, null, undefined]) assert.equal(verifySession(bad, secret, 2000), null);
});

test('signing refuses a missing or short secret', () => {
  assert.throws(() => signSession({ uid: 'u', username: 'x' }, '', 0), /SESSION_SECRET/);
  assert.throws(() => signSession({ uid: 'u', username: 'x' }, 'short', 0), /SESSION_SECRET/);
});
