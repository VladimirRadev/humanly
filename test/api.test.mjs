// Daily round, stats and the Human Check bonus round through the API function.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setup, TEXT } from './helpers.mjs';

const t = await setup();
after(() => t.stop());
const labels = Object.fromEntries(JSON.parse(readFileSync(new URL('../data/bank.json', import.meta.url))).map((i) => [i.id, i.label]));

test('login needs a valid Pi access token', async () => {
  assert.equal((await t.call('POST', '/login', { accessToken: 'forged' })).status, 401);
  assert.equal((await t.call('POST', '/login', {})).status, 400);
  const r = await t.call('POST', '/login', { accessToken: 'mock-token:carol' });
  assert.equal(r.status, 200);
  assert.equal(r.body.user.username, 'carol');
  assert.equal((await t.call('GET', '/today', undefined, 'forged.token')).status, 401);
});

test('today hides labels; one answer per item; score, streak and Human Index after 10', async () => {
  const dave = await t.login('dave');
  const today = await t.call('GET', '/today', undefined, dave);
  assert.equal(today.status, 200);
  assert.equal(today.body.items.length, 10);
  for (const it of today.body.items) assert.deepEqual(Object.keys(it).sort(), ['id', 'question', 'text']);

  const [first] = today.body.items;
  const r = await t.call('POST', '/answer', { itemId: first.id, guess: labels[first.id] }, dave);
  assert.equal(r.status, 200);
  assert.equal(r.body.correct, true);
  assert.equal(r.body.pct, 100);
  assert.match(r.body.source, labels[first.id] === 'ai' ? /^AI: written by .+ on \d{4}-\d{2}-\d{2}$/ : /^Human: (an answer by .+ on .+ \(Stack Exchange\), (20(0\d|1\d))|the Wikipedia article ".+" by Wikipedia contributors, via the HC3 corpus \(2023\)), CC BY-SA \d\.\d$/);
  assert.equal((await t.call('POST', '/answer', { itemId: first.id, guess: 'ai' }, dave)).status, 409);
  assert.equal((await t.call('POST', '/answer', { itemId: 'not-today', guess: 'ai' }, dave)).status, 400);

  let last;
  for (const it of today.body.items.slice(1)) {
    last = await t.call('POST', '/answer', { itemId: it.id, guess: labels[it.id] === 'ai' ? 'human' : 'ai' }, dave);
  }
  assert.deepEqual([last.body.score, last.body.done, last.body.streak], [1, true, 1]);
  assert.equal(last.body.humanIndex, 10);
  assert.deepEqual([last.body.beat, last.body.finishers], [null, 1]); // nobody else to compare with yet

  // a second player with a perfect round beats every other finisher; dave beats nobody
  const erin = await t.login('erin');
  let fin;
  for (const it of today.body.items) fin = await t.call('POST', '/answer', { itemId: it.id, guess: labels[it.id] }, erin);
  assert.deepEqual([fin.body.score, fin.body.beat, fin.body.finishers], [10, 100, 2]);
  assert.equal((await t.call('GET', '/today', undefined, dave)).body.beat, 0);
  const again = await t.call('GET', '/today', undefined, dave);
  assert.equal(Object.keys(again.body.answers).length, 10);
  assert.equal(again.body.done, true);

  const stats = await t.call('GET', '/stats');
  assert.equal(stats.status, 200);
  assert.equal(stats.body.days[0].players, 2);
  assert.equal(stats.body.days[0].humanIndex, 55);
  const base = (await t.call('GET', '/checks', undefined, dave)).body.baseline;
  assert.equal(typeof base.human, 'number');
  assert.equal(typeof base.ai, 'number');
});

test('three sample texts work without sign-in and never appear in a daily round', async () => {
  const r = await t.call('GET', '/sample');
  assert.equal(r.status, 200);
  assert.equal(r.body.items.length, 3);
  assert.deepEqual(r.body.items.map((i) => i.label).sort(), ['ai', 'ai', 'human']);
  for (const i of r.body.items) assert.ok(i.text && i.question && i.source);
  const ids = new Set(r.body.items.map((i) => i.id));
  const qids = new Set(JSON.parse(readFileSync(new URL('../data/bank.json', import.meta.url))).filter((b) => ids.has(b.id)).map((b) => b.qid));
  const { dailyItems } = await import('../lib/game.mjs');
  const bank = JSON.parse(readFileSync(new URL('../data/bank.json', import.meta.url))).filter((b) => !qids.has(b.qid));
  for (let d = 0; d < 60; d++) {
    const day = new Date(Date.UTC(2026, 11, 1 + d)).toISOString().slice(0, 10);
    assert.ok(dailyItems(bank, day).every((i) => !qids.has(i.qid)));
  }
  const dave = await t.login('frank');
  assert.ok((await t.call('GET', '/today', undefined, dave)).body.items.every((i) => !ids.has(i.id)));
});

test('bonus round: owners never vote on their own check; one vote each; done at 20', async () => {
  const owner = await t.login('owner');
  const checkId = (await t.call('POST', '/checks', { text: TEXT }, owner)).body.checkId;
  const pid = t.fake.createPayment({ username: 'owner', amount: 1, memo: 'Human Check', metadata: { checkId } });
  await t.call('POST', '/payments/approve', { paymentId: pid }, owner);
  await t.call('POST', '/payments/complete', { paymentId: pid, txid: t.fake.sign(pid) }, owner);

  assert.equal((await t.call('GET', '/bonus', undefined, owner)).body.checks.length, 0);
  assert.equal((await t.call('POST', '/vote', { checkId, vote: 'human' }, owner)).status, 403);

  for (let i = 0; i < 20; i++) {
    const voter = await t.login(`voter${i}`);
    const bonus = await t.call('GET', '/bonus', undefined, voter);
    assert.deepEqual(bonus.body.checks.map((c) => c.id), [checkId]);
    assert.equal((await t.call('POST', '/vote', { checkId, vote: i < 15 ? 'human' : 'ai' }, voter)).status, 200);
    if (i === 0) assert.equal((await t.call('POST', '/vote', { checkId, vote: 'ai' }, voter)).status, 409);
  }
  const mine = (await t.call('GET', '/checks', undefined, owner)).body.checks[0];
  assert.deepEqual([mine.status, mine.human, mine.ai, mine.total], ['done', 15, 5, 20]);
  const late = await t.login('late');
  assert.equal((await t.call('GET', '/bonus', undefined, late)).body.checks.length, 0);
  assert.equal((await t.call('POST', '/vote', { checkId, vote: 'ai' }, late)).status, 409);
});
