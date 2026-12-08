// Human Check payment flow (U2A) against the fake Pi Platform API: approve -> sign -> complete.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, TEXT } from './helpers.mjs';

const t = await setup();
after(() => t.stop());
const alice = await t.login('alice');
const bob = await t.login('bob');

const newCheck = async (token = alice) => {
  const r = await t.call('POST', '/checks', { text: TEXT }, token);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.checkId;
};
const pay = (checkId, over = {}) => t.fake.createPayment({ username: 'alice', amount: 1, memo: 'Human Check', metadata: { checkId }, ...over });
const status = async (checkId, token = alice) => (await t.call('GET', '/checks', undefined, token)).body.checks.find((c) => c.id === checkId)?.status;
const piCalls = (paymentId, action) => t.fake.calls.filter((c) => c.method === 'POST' && c.path === `/payments/${paymentId}/${action}`).length;

test('a correct payment is approved, completed, and activates the check once', async () => {
  const checkId = await newCheck();
  assert.equal(await status(checkId), 'unpaid');
  const id = pay(checkId);
  const a = await t.call('POST', '/payments/approve', { paymentId: id }, alice);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(t.fake.payments.get(id).status.developer_approved, true);
  const txid = t.fake.sign(id);
  const c = await t.call('POST', '/payments/complete', { paymentId: id, txid }, alice);
  assert.equal(c.status, 200, JSON.stringify(c.body));
  assert.equal(t.fake.payments.get(id).status.developer_completed, true);
  assert.equal(await status(checkId), 'active');
});

test('wrong amount, wrong memo or wrong check are refused before approval', async () => {
  const checkId = await newCheck();
  for (const over of [{ amount: 0.5 }, { amount: 10 }, { memo: 'Something else' }, { metadata: { checkId: 'nope' } }, { metadata: {} }]) {
    const id = pay(checkId, over);
    const r = await t.call('POST', '/payments/approve', { paymentId: id }, alice);
    assert.ok(r.status >= 400 && r.status < 500, `${JSON.stringify(over)} -> ${r.status}`);
    assert.equal(piCalls(id, 'approve'), 0);
  }
  assert.equal(await status(checkId), 'unpaid');
});

test('wrong uid: nobody can approve or complete a payment that is not theirs', async () => {
  const checkId = await newCheck();
  const id = pay(checkId); // alice pays for her own check
  assert.equal((await t.call('POST', '/payments/approve', { paymentId: id }, bob)).status, 403);
  assert.equal(piCalls(id, 'approve'), 0);
  // bob pays, naming alice's check in the metadata
  const bobs = t.fake.createPayment({ username: 'bob', amount: 1, memo: 'Human Check', metadata: { checkId } });
  assert.equal((await t.call('POST', '/payments/approve', { paymentId: bobs }, bob)).status, 403);
  assert.equal((await t.call('POST', '/payments/approve', { paymentId: bobs }, alice)).status, 403);
  assert.equal(piCalls(bobs, 'approve'), 0);
  // alice's payment approved, then bob tries to complete it
  assert.equal((await t.call('POST', '/payments/approve', { paymentId: id }, alice)).status, 200);
  const txid = t.fake.sign(id);
  assert.equal((await t.call('POST', '/payments/complete', { paymentId: id, txid }, bob)).status, 403);
  assert.equal(await status(checkId), 'unpaid');
});

test('replayed paymentId: repeats are no-ops and cannot pay for a second check', async () => {
  const checkA = await newCheck();
  const checkB = await newCheck();
  const id = pay(checkA);
  await t.call('POST', '/payments/approve', { paymentId: id }, alice);
  const txid = t.fake.sign(id);
  await t.call('POST', '/payments/complete', { paymentId: id, txid }, alice);
  // the SDK may retry both callbacks; nothing is approved or completed twice
  assert.equal((await t.call('POST', '/payments/approve', { paymentId: id }, alice)).status, 200);
  assert.equal((await t.call('POST', '/payments/complete', { paymentId: id, txid }, alice)).status, 200);
  assert.equal(piCalls(id, 'approve'), 1);
  assert.equal(piCalls(id, 'complete'), 1);
  assert.equal(await status(checkA), 'active');
  assert.equal(await status(checkB), 'unpaid');
  // a fresh payment for the already paid check A is refused
  const again = pay(checkA);
  assert.equal((await t.call('POST', '/payments/approve', { paymentId: again }, alice)).status, 409);
  assert.equal(piCalls(again, 'approve'), 0);
});

test('missing or wrong txid is refused and nothing is delivered', async () => {
  const checkId = await newCheck();
  const id = pay(checkId);
  await t.call('POST', '/payments/approve', { paymentId: id }, alice);
  assert.equal((await t.call('POST', '/payments/complete', { paymentId: id }, alice)).status, 400);
  assert.equal((await t.call('POST', '/payments/complete', { paymentId: id, txid: '' }, alice)).status, 400);
  t.fake.sign(id);
  const wrong = await t.call('POST', '/payments/complete', { paymentId: id, txid: 'tx_forged' }, alice);
  assert.ok(wrong.status >= 400, String(wrong.status));
  assert.equal(await status(checkId), 'unpaid');
});

test('completing a payment this app never approved is refused', async () => {
  const checkId = await newCheck();
  const id = pay(checkId);
  const r = await t.call('POST', '/payments/complete', { paymentId: id, txid: 'tx_x' }, alice);
  assert.equal(r.status, 400);
  assert.equal(piCalls(id, 'complete'), 0);
});

test('an incomplete payment found at sign-in is completed when signed, cancelled when not', async () => {
  const signed = await newCheck();
  const id = pay(signed);
  await t.call('POST', '/payments/approve', { paymentId: id }, alice);
  t.fake.sign(id); // the app closed before onReadyForServerCompletion reached the server
  const r = await t.call('POST', '/payments/incomplete', { paymentId: id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.status, 'completed');
  assert.equal(await status(signed), 'active');

  const unsigned = await newCheck();
  const id2 = pay(unsigned);
  const r2 = await t.call('POST', '/payments/incomplete', { paymentId: id2 });
  assert.equal(r2.body.status, 'cancelled');
  assert.equal(t.fake.payments.get(id2).status.cancelled, true);
  assert.equal(await status(unsigned), 'unpaid');
});

test('moderation gates the check before any payment', async () => {
  const blocked = await t.call('POST', '/checks', { text: `${TEXT} Visit https://spam.example now` }, alice);
  assert.equal(blocked.status, 422);
  const flagged = await t.call('POST', '/checks', { text: `${TEXT} BLOCKME` }, alice);
  assert.equal(flagged.status, 422);
  t.state.moderationDown = true;
  const down = await t.call('POST', '/checks', { text: TEXT }, alice);
  t.state.moderationDown = false;
  assert.equal(down.status, 503);
  assert.match(down.body.error, /not charged/i);
  assert.equal((await t.call('POST', '/checks', { text: TEXT })).status, 401);
});
