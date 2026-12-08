// Game rules: which 10 items a UTC day shows, answers, score and streaks. Pure functions.
import { createHash } from 'node:crypto';

export const ROUND = 10;
const EPOCH = Date.UTC(2026, 11, 1); // day 0 of the schedule
const DAY_MS = 864e5;
const h = (s) => createHash('sha256').update(s).digest('hex');

export const today = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);
export const prevDay = (day) => today(Date.parse(`${day}T00:00:00Z`) - DAY_MS);

const cache = new WeakMap(); // bank array -> Map(day -> items)

// Every question has a human and an AI version. A cycle has two halves of floor(Q/10) days each:
// the first half shows one version of every question, the second half the other version in a new
// order. So no item repeats inside a cycle and a day never holds two versions of one question.
export function dailyItems(bank, day) {
  if (!cache.has(bank)) cache.set(bank, new Map());
  const memo = cache.get(bank);
  if (memo.has(day)) return memo.get(day);
  const byQ = new Map();
  for (const it of bank) byQ.set(it.qid, { ...byQ.get(it.qid), [it.label]: it });
  const qids = [...byQ.keys()].filter((q) => byQ.get(q).human && byQ.get(q).ai).sort();
  const perHalf = Math.floor(qids.length / ROUND);
  if (!perHalf) throw new Error('bank needs at least 10 complete question pairs');
  const n = Math.round((Date.parse(`${day}T00:00:00Z`) - EPOCH) / DAY_MS);
  const cycle = Math.floor(n / (2 * perHalf));
  const d = n - cycle * 2 * perHalf;
  const half = d < perHalf ? 0 : 1;
  const shuffled = [...qids].sort((a, b) => (h(`${cycle}/${half}/${a}`) < h(`${cycle}/${half}/${b}`) ? -1 : 1));
  const items = shuffled.slice((d % perHalf) * ROUND, (d % perHalf + 1) * ROUND).map((q) => {
    const firstHuman = parseInt(h(`${cycle}/${q}`)[0], 16) % 2 === 0;
    return byQ.get(q)[firstHuman !== (half === 1) ? 'human' : 'ai'];
  });
  memo.set(day, items);
  return items;
}

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// Returns a new day record with the answer added; one answer per item, only items of the day.
export function recordAnswer(rec, items, itemId, guess) {
  if (guess !== 'human' && guess !== 'ai') throw new HttpError(400, 'guess must be "human" or "ai"');
  if (!items.some((i) => i.id === itemId)) throw new HttpError(400, "this text is not in today's round");
  if (rec?.answers?.[itemId]) throw new HttpError(409, 'already answered');
  return { ...rec, answers: { ...rec?.answers, [itemId]: guess } };
}

export function scoreDay(items, rec) {
  const answers = rec?.answers || {};
  const answered = items.filter((i) => answers[i.id]).length;
  const correct = items.filter((i) => answers[i.id] === i.label).length;
  return { answered, correct, done: answered === items.length };
}

// Called when a user finishes a day's round.
export function nextStreak(user, day) {
  if (user.lastDone === day) return user;
  const streak = user.lastDone === prevDay(day) ? (user.streak || 0) + 1 : 1;
  return { ...user, streak, best: Math.max(streak, user.best || 0), lastDone: day };
}
