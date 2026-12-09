// Human Check payment flow (U2A) against the fake Pi Platform API: approve -> sign -> complete.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { getStore } from '@netlify/blobs';
import { setup, TEXT } from './helpers.mjs';
import { PI_API } from '../dev/fake-pi.mjs';

const t = await setup();
after(() => t.stop());
// Each test uses its own users: a user may start only 5 Human Checks a day.
const user = async (name) => ({ name, token: await t.login(name) });
const newCheck = async (u) => {
  const r = await t.call('POST', '/checks', { text: TEXT }, u.token);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.checkId;
};
const pay = (u, checkId, over = {}) => t.fake.createPayment({ username: u.name, amount: 1, memo: 'Human Check', metadata: { checkId }, ...over });
const status = async (u, checkId) => (await t.call('GET', '/checks', undefined, u.token)).body.checks.find((c) => c.id === checkId)?.status;
const piCalls = (paymentId, action) => t.fake.calls.filter((c) => c.method === 'POST' && c.path === `/payments/${paymentId}/${action}`).length;

test('a correct payment is approved, completed, and activates the check once', async () => {
  const alice = await user('alice0');
  const checkId = await newCheck(alice);
  assert.equal(await status(alice, checkId), 'unpaid');
  const id = pay(alice, checkId);
  const a = await t.call('POST', '/payments/approve', { paymentId: id }, alice.token);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(t.fake.payments.get(id).status.developer_approved, true);
  const txid = t.fake.sign(id);
  const c = await t.call('POST', '/payments/complete', { paymentId: id, txid }, alice.token);
  assert.equal(c.status, 200, JSON.stringify(c.body));
  assert.equal(t.fake.payments.get(id).status.developer_completed, true);
  assert.equal(await status(alice, checkId), 'active');
});

test('wrong amount, wrong memo or wrong check are refused before approval', async () => {
  const alice = await user('alice1');
  const checkId = await newCheck(alice);
  for (const over of [{ amount: 0.5 }, { amount: 10 }, { memo: 'Something else' }, { metadata: { checkId: 'nope' } }, { metadata: {} }]) {
    const id = pay(alice, checkId, over);
    const r = await t.call('POST', '/payments/approve', { paymentId: id }, alice.token);
    assert.ok(r.status >= 400 && r.status < 500, `${JSON.stringify(over)} -> ${r.status}`);
    assert.equal(piCalls(id, 'approve'), 0);
  }
  assert.equal(await status(alice, checkId), 'unpaid');
});

test('wrong uid: nobody can approve or complete a payment that is not theirs', async () => {
  const alice = await user('alice2');
  const bob = await user('bob2');
  const checkId = await newCheck(alice);
  const id = pay(alice, checkId); // alice pays for her own check
  assert.equal((await t.call('POST', '/payments/approve', { paymentId: id }, bob.token)).status, 403);
  assert.equal(piCalls(id, 'approve'), 0);
  // bob pays, naming alice's check in the metadata
  const bobs = t.fake.createPayment({ username: bob.name, amount: 1, memo: 'Human Check', metadata: { checkId } });
  assert.equal((await t.call('POST', '/payments/approve', { paymentId: bobs }, bob.token)).status, 403);
  assert.equal((await t.call('POST', '/payments/approve', { paymentId: bobs }, alice.token)).status, 403);
  assert.equal(piCalls(bobs, 'approve'), 0);
  // alice's payment approved, then bob tries to complete it
  assert.equal((await t.call('POST', '/payments/approve', { paymentId: id }, alice.token)).status, 200);
  const txid = t.fake.sign(id);
  assert.equal((await t.call('POST', '/payments/complete', { paymentId: id, txid }, bob.token)).status, 403);
  assert.equal(piCalls(id, 'complete'), 0);
  // alice did sign, so her own page finishes her payment with the txid read from Pi
  assert.equal(await status(alice, checkId), 'active');
});

test('replayed paymentId: repeats are no-ops and cannot pay for a second check', async () => {
  const alice = await user('alice3');
  const checkA = await newCheck(alice);
  const checkB = await newCheck(alice);
  const id = pay(alice, checkA);
  await t.call('POST', '/payments/approve', { paymentId: id }, alice.token);
  const txid = t.fake.sign(id);
  await t.call('POST', '/payments/complete', { paymentId: id, txid }, alice.token);
  // the SDK may retry both callbacks; nothing is approved or completed twice
  assert.equal((await t.call('POST', '/payments/approve', { paymentId: id }, alice.token)).status, 200);
  assert.equal((await t.call('POST', '/payments/complete', { paymentId: id, txid }, alice.token)).status, 200);
  assert.equal(piCalls(id, 'approve'), 1);
  assert.equal(piCalls(id, 'complete'), 1);
  assert.equal(await status(alice, checkA), 'active');
  assert.equal(await status(alice, checkB), 'unpaid');
  // a fresh payment for the already paid check A is refused
  const again = pay(alice, checkA);
  assert.equal((await t.call('POST', '/payments/approve', { paymentId: again }, alice.token)).status, 409);
  assert.equal(piCalls(again, 'approve'), 0);
});

test('missing or wrong txid is refused and nothing is delivered', async () => {
  const alice = await user('alice4');
  const checkId = await newCheck(alice);
  const id = pay(alice, checkId);
  await t.call('POST', '/payments/approve', { paymentId: id }, alice.token);
  assert.equal((await t.call('POST', '/payments/complete', { paymentId: id }, alice.token)).status, 400);
  assert.equal((await t.call('POST', '/payments/complete', { paymentId: id, txid: '' }, alice.token)).status, 400);
  t.fake.sign(id);
  const wrong = await t.call('POST', '/payments/complete', { paymentId: id, txid: 'tx_forged' }, alice.token);
  assert.ok(wrong.status >= 400, String(wrong.status));
  assert.equal(piCalls(id, 'complete'), 0);
  // the real signature exists, so the owner's page completes it with Pi's own txid, never the forged one
  assert.equal(await status(alice, checkId), 'active');
  assert.equal(t.fake.payments.get(id).transaction.txid, `tx_${id}`);
});

test('completing a payment this app never approved is refused', async () => {
  const alice = await user('alice5');
  const checkId = await newCheck(alice);
  const id = pay(alice, checkId);
  const r = await t.call('POST', '/payments/complete', { paymentId: id, txid: 'tx_x' }, alice.token);
  assert.equal(r.status, 400);
  assert.equal(piCalls(id, 'complete'), 0);
});

test('an incomplete payment is handled only for its owner, only when signed, and never cancelled', async () => {
  const alice = await user('alice6');
  const bob = await user('bob6');
  const signed = await newCheck(alice);
  const id = pay(alice, signed);
  await t.call('POST', '/payments/approve', { paymentId: id }, alice.token);
  t.fake.sign(id); // the app closed before onReadyForServerCompletion reached the server
  assert.equal((await t.call('POST', '/payments/incomplete', { paymentId: id })).status, 401);
  assert.equal((await t.call('POST', '/payments/incomplete', { paymentId: id }, bob.token)).status, 403);
  assert.equal(piCalls(id, 'complete'), 0);
  const r = await t.call('POST', '/payments/incomplete', { paymentId: id }, alice.token);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.status, 'completed');
  assert.equal(await status(alice, signed), 'active');

  // an approved payment the user has not signed yet: nobody can cancel it through this route
  const unsigned = await newCheck(alice);
  const id2 = pay(alice, unsigned);
  await t.call('POST', '/payments/approve', { paymentId: id2 }, alice.token);
  assert.equal((await t.call('POST', '/payments/incomplete', { paymentId: id2 }, bob.token)).status, 403);
  assert.equal((await t.call('POST', '/payments/incomplete', { paymentId: id2 }, alice.token)).status, 409);
  assert.equal(t.fake.payments.get(id2).status.cancelled, false);
  assert.equal(await status(alice, unsigned), 'unpaid');
});

test('a completion lost after Pi confirmed it is recovered, and the check is never paid twice', async () => {
  const alice = await user('alice8');
  const checkId = await newCheck(alice);
  const p1 = pay(alice, checkId);
  await t.call('POST', '/payments/approve', { paymentId: p1 }, alice.token);
  const txid = t.fake.sign(p1);
  // Pi completed the payment, but the function died before the check was updated
  const done = await t.fake.handle(`${PI_API}/payments/${p1}/complete`, { method: 'POST', headers: { authorization: `Key ${process.env.PI_API_KEY}` }, body: JSON.stringify({ txid }) });
  assert.equal(done.status, 200);
  const p2 = pay(alice, checkId); // the check still looked unpaid, so she pays again
  const r = await t.call('POST', '/payments/approve', { paymentId: p2 }, alice.token);
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(piCalls(p2, 'approve'), 0);
  assert.equal(await status(alice, checkId), 'active');
});

test('the owner page recovers a lost completion without a second payment', async () => {
  const alice = await user('alice9');
  const checkId = await newCheck(alice);
  const p1 = pay(alice, checkId);
  await t.call('POST', '/payments/approve', { paymentId: p1 }, alice.token);
  t.fake.sign(p1); // signed on chain; onReadyForServerCompletion never reached the server
  assert.equal(await status(alice, checkId), 'active');
  assert.equal(piCalls(p1, 'complete'), 1);
});

test('a cancelled payment does not block paying for the check again', async () => {
  const alice = await user('alice10');
  const checkId = await newCheck(alice);
  const p1 = pay(alice, checkId);
  await t.call('POST', '/payments/approve', { paymentId: p1 }, alice.token);
  t.fake.payments.get(p1).status.user_cancelled = true; // she closed the wallet dialog
  t.fake.payments.get(p1).status.cancelled = true;
  const p2 = pay(alice, checkId);
  assert.equal((await t.call('POST', '/payments/approve', { paymentId: p2 }, alice.token)).status, 200);
  const c = await t.call('POST', '/payments/complete', { paymentId: p2, txid: t.fake.sign(p2) }, alice.token);
  assert.equal(c.status, 200, JSON.stringify(c.body));
  assert.equal(await status(alice, checkId), 'active');
});

test('an active check whose queue entry was lost is queued again on retry', async () => {
  const alice = await user('alice11');
  const checkId = await newCheck(alice);
  const p1 = pay(alice, checkId);
  await t.call('POST', '/payments/approve', { paymentId: p1 }, alice.token);
  const txid = t.fake.sign(p1);
  await t.call('POST', '/payments/complete', { paymentId: p1, txid }, alice.token);
  const blobs = getStore({ name: 'humanly', consistency: 'strong' });
  await blobs.delete(`active/${checkId}`); // the index write failed after activation
  await blobs.delete(`payments/${p1}`);
  await blobs.setJSON(`payments/${p1}`, { uid: `uid-${alice.name}`, checkId, status: 'approved' });
  assert.equal((await t.call('POST', '/payments/complete', { paymentId: p1, txid }, alice.token)).status, 200);
  assert.notEqual(await blobs.get(`active/${checkId}`), null);
});

test('moderation gates the check before any payment', async () => {
  const alice = await user('alice7');
  const blocked = await t.call('POST', '/checks', { text: `${TEXT} Visit https://spam.example now` }, alice.token);
  assert.equal(blocked.status, 422);
  const flagged = await t.call('POST', '/checks', { text: `${TEXT} BLOCKME` }, alice.token);
  assert.equal(flagged.status, 422);
  t.state.moderationDown = true;
  const down = await t.call('POST', '/checks', { text: TEXT }, alice.token);
  t.state.moderationDown = false;
  assert.equal(down.status, 503);
  assert.match(down.body.error, /not charged/i);
  assert.equal((await t.call('POST', '/checks', { text: TEXT })).status, 401);
  // every attempt costs a moderation call, so a user gets 5 a day
  assert.equal((await t.call('POST', '/checks', { text: TEXT }, alice.token)).status, 200);
  assert.equal((await t.call('POST', '/checks', { text: TEXT }, alice.token)).status, 200);
  assert.equal((await t.call('POST', '/checks', { text: TEXT }, alice.token)).status, 429);
});
