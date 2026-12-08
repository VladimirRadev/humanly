// Human Check payment flow (U2A) against the fake Pi Platform API: approve -> sign -> complete.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, TEXT } from './helpers.mjs';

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
  assert.equal(await status(alice, checkId), 'unpaid');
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
  assert.equal(await status(alice, checkId), 'unpaid');
});

test('completing a payment this app never approved is refused', async () => {
  const alice = await user('alice5');
  const checkId = await newCheck(alice);
  const id = pay(alice, checkId);
  const r = await t.call('POST', '/payments/complete', { paymentId: id, txid: 'tx_x' }, alice.token);
  assert.equal(r.status, 400);
  assert.equal(piCalls(id, 'complete'), 0);
});

test('an incomplete payment found at sign-in is completed when signed, cancelled when not', async () => {
  const alice = await user('alice6');
  const signed = await newCheck(alice);
  const id = pay(alice, signed);
  await t.call('POST', '/payments/approve', { paymentId: id }, alice.token);
  t.fake.sign(id); // the app closed before onReadyForServerCompletion reached the server
  const r = await t.call('POST', '/payments/incomplete', { paymentId: id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.status, 'completed');
  assert.equal(await status(alice, signed), 'active');

  const unsigned = await newCheck(alice);
  const id2 = pay(alice, unsigned);
  const r2 = await t.call('POST', '/payments/incomplete', { paymentId: id2 });
  assert.equal(r2.body.status, 'cancelled');
  assert.equal(t.fake.payments.get(id2).status.cancelled, true);
  assert.equal(await status(alice, unsigned), 'unpaid');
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
