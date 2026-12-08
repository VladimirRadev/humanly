import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dailyItems, recordAnswer, scoreDay, nextStreak, prevDay, ROUND } from '../lib/game.mjs';

// 45 questions, each with a human and an AI version: a cycle is 2 * floor(45 / 10) = 8 days.
const bank = [];
for (let q = 0; q < 45; q++) {
  for (const label of ['human', 'ai']) bank.push({ id: `${label}-${q}`, qid: `q${q}`, label, text: `text ${q} ${label}` });
}

test('daily selection is deterministic per date and differs between dates', () => {
  const a = dailyItems(bank, '2026-12-09').map((i) => i.id);
  const b = dailyItems([...bank].reverse(), '2026-12-09').map((i) => i.id);
  assert.equal(a.length, ROUND);
  assert.deepEqual(a, b, 'bank order must not matter');
  assert.notDeepEqual(a, dailyItems(bank, '2026-12-10').map((i) => i.id));
});

test('a day never shows two versions of one question, and a cycle never repeats an item', () => {
  const seen = new Set();
  for (let d = 0; d < 8; d++) {
    const day = new Date(Date.UTC(2026, 11, 1 + d)).toISOString().slice(0, 10);
    const items = dailyItems(bank, day);
    assert.equal(new Set(items.map((i) => i.qid)).size, ROUND, `distinct questions on ${day}`);
    for (const i of items) {
      assert.ok(!seen.has(i.id), `${i.id} repeated inside the cycle`);
      seen.add(i.id);
    }
  }
  assert.equal(seen.size, 80);
});

test('one answer per item, only for items of the day', () => {
  const items = dailyItems(bank, '2026-12-09');
  const rec = recordAnswer({}, items, items[0].id, 'ai');
  assert.equal(rec.answers[items[0].id], 'ai');
  assert.throws(() => recordAnswer(rec, items, items[0].id, 'human'), /already answered/);
  assert.throws(() => recordAnswer(rec, items, 'not-today', 'human'), /not in today/);
  assert.throws(() => recordAnswer(rec, items, items[1].id, 'robot'), /guess/);
});

test('score counts correct answers and the round ends after 10', () => {
  const items = dailyItems(bank, '2026-12-09');
  let rec = {};
  items.forEach((it, n) => { rec = recordAnswer(rec, items, it.id, n < 7 ? it.label : (it.label === 'ai' ? 'human' : 'ai')); });
  assert.deepEqual(scoreDay(items, rec), { answered: 10, correct: 7, done: true });
  assert.deepEqual(scoreDay(items, {}), { answered: 0, correct: 0, done: false });
});

test('streak grows on consecutive finished days and resets after a gap', () => {
  assert.equal(prevDay('2027-01-01'), '2026-12-31');
  let u = {};
  u = nextStreak(u, '2026-12-09');
  assert.deepEqual([u.streak, u.best], [1, 1]);
  u = nextStreak(u, '2026-12-10');
  u = nextStreak(u, '2026-12-10'); // same day twice does not double count
  assert.deepEqual([u.streak, u.best], [2, 2]);
  u = nextStreak(u, '2026-12-12');
  assert.deepEqual([u.streak, u.best, u.lastDone], [1, 2, '2026-12-12']);
});
