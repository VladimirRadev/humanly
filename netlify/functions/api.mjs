// The whole back end: one Netlify Function for /api/*, Netlify Blobs for storage.
// Pi Platform API use follows pi-apps/pi-platform-docs: /me with the user's access token,
// payments with "Authorization: Key <PI_API_KEY>", approve -> (user signs) -> complete.
import { getStore } from '@netlify/blobs';
import { randomUUID } from 'node:crypto';
import BANK from '../../data/bank.json' with { type: 'json' };
import { dailyItems, recordAnswer, scoreDay, nextStreak, today, prevDay, HttpError } from '../../lib/game.mjs';
import { signSession, verifySession } from '../../lib/session.mjs';
import { moderate } from '../../lib/moderation.mjs';

export const config = { path: '/api/*' };

const PI_API = 'https://api.minepi.com/v2';
const PRICE = 1;
const MEMO = 'Human Check';
const VOTES_NEEDED = 20;
const CHECKS_PER_DAY = 5; // each new check costs one moderation call on a rate-limited free model
const BY_ID = new Map(BANK.map((i) => [i.id, i]));
// Three fixed texts anyone can try without signing in (PiNet visitors, judges): one question each from
// three sites, AI / human / AI. They are kept out of the daily rounds.
const SAMPLE = ['cooking', 'pets', 'travel'].map((site, i) => {
  const qid = BANK.filter((b) => b.source === `stackexchange/${site}`).map((b) => b.qid).sort()[0];
  return BANK.find((b) => b.qid === qid && b.label === (i === 1 ? 'human' : 'ai'));
});
const SAMPLE_QIDS = new Set(SAMPLE.map((i) => i.qid));
const DAILY = BANK.filter((i) => !SAMPLE_QIDS.has(i.qid));

const store = () => getStore({ name: 'humanly', consistency: 'strong' });
const ID = /^[\w-]{1,128}$/;
const id = (v, what) => {
  if (typeof v !== 'string' || !ID.test(v)) throw new HttpError(400, `Missing or invalid ${what}.`);
  return v;
};

// Atomic read-modify-write on one blob (ETag compare-and-set, retried on conflict).
async function update(key, fn) {
  const s = store();
  for (let i = 0; i < 10; i++) {
    const cur = await s.getWithMetadata(key, { type: 'json' });
    const next = fn(cur?.data ?? undefined);
    const { modified } = await s.setJSON(key, next, cur ? { onlyIfMatch: cur.etag } : { onlyIfNew: true });
    if (modified) return next;
  }
  throw new HttpError(503, 'The server is busy. Please try again.');
}

const pct = (c, n) => (n ? Math.round((100 * c) / n) : null);
// "Better than X% of the other players who finished today"; null while nobody else has finished.
function beat(stats, score) {
  const scores = stats?.scores || [];
  const finishers = scores.reduce((a, b) => a + b, 0);
  const lower = scores.slice(0, score).reduce((a, b) => a + b, 0);
  return { beat: finishers > 1 ? pct(lower, finishers - 1) : null, finishers };
}
const liveStreak = (u, day) => (u?.lastDone === day || u?.lastDone === prevDay(day) ? u.streak : 0);

function summarize(stats) {
  const sum = { n: 0, c: 0, ai: [0, 0], human: [0, 0] };
  for (const [itemId, [n, c]] of Object.entries(stats?.items || {})) {
    sum.n += n;
    sum.c += c;
    const side = sum[BY_ID.get(itemId)?.label];
    if (side) { side[0] += n; side[1] += c; }
  }
  return { players: stats?.players || 0, answers: sum.n, humanIndex: pct(sum.c, sum.n), aiSpotted: pct(sum.ai[1], sum.ai[0]), humansRecognized: pct(sum.human[1], sum.human[0]) };
}

function reveal(item, guess, stats) {
  const [n, c] = stats?.items?.[item.id] || [0, 0];
  return {
    guess,
    correct: guess === item.label,
    label: item.label,
    source: item.label === 'ai' ? `AI: written by ${item.model.replace(/:free$/, '')} on ${item.date}` : `Human: ${item.credit}, ${item.licence}`,
    url: item.url?.replace(/^https:\/\//, '') || null, // shown as plain text: attribution without an external link
    pct: pct(c, n),
    n,
  };
}

function lastDays(n) {
  const days = [];
  for (let d = today(), i = 0; i < n; i++, d = prevDay(d)) days.push(d);
  return days;
}

// How verified humans voted on texts of known origin over the last 7 days: the yardstick for a Human Check.
async function baseline() {
  const all = await Promise.all(lastDays(7).map((d) => store().get(`stats/${d}`, { type: 'json' })));
  const items = {};
  for (const s of all) for (const [k, [n, c]] of Object.entries(s?.items || {})) items[k] = [(items[k]?.[0] || 0) + n, (items[k]?.[1] || 0) + c];
  const { humansRecognized, aiSpotted } = summarize({ items });
  return { human: humansRecognized, ai: aiSpotted == null ? null : 100 - aiSpotted };
}

// ---- Pi Platform API ----
// The timeout keeps a slow Pi answer from outliving the function; a lost answer is recovered by reconcile().
const pi = (path, init = {}) => fetch(`${PI_API}${path}`, { ...init, headers: { Authorization: `Key ${process.env.PI_API_KEY}`, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000) });

async function getPayment(paymentId) {
  const r = await pi(`/payments/${encodeURIComponent(paymentId)}`);
  if (r.status === 404) throw new HttpError(404, 'Payment not found.');
  if (!r.ok) throw new HttpError(502, 'Pi servers did not answer. Please try again.');
  return r.json();
}

async function loadCheck(checkId) {
  const c = typeof checkId === 'string' && ID.test(checkId) ? await store().get(`checks/${checkId}`, { type: 'json' }) : null;
  if (!c) throw new HttpError(400, 'This payment is not for a Human Check.');
  return c;
}

// Everything the server trusts comes from GET /payments/{id}, never from the client.
function verify(p, uid, check) {
  if (p.user_uid !== uid || check.uid !== uid) throw new HttpError(403, 'This payment belongs to another user.');
  if (p.direction && p.direction !== 'user_to_app') throw new HttpError(400, 'Wrong payment direction.');
  if (Number(p.amount) !== PRICE) throw new HttpError(400, 'Wrong payment amount.');
  if (p.memo !== MEMO) throw new HttpError(400, 'Wrong payment memo.');
  if (p.metadata?.checkId !== check.id) throw new HttpError(400, 'This payment is for another check.');
  if (p.status?.cancelled || p.status?.user_cancelled) throw new HttpError(409, 'This payment was cancelled.');
}

// Server-side completion; the check is delivered only after Pi answers 200 to /complete.
async function finish(p, txid, checkId) {
  const check = await loadCheck(checkId);
  verify(p, p.user_uid, check);
  if (!p.transaction || p.transaction.txid !== txid) throw new HttpError(400, 'The transaction id does not match this payment.');
  if (!p.status?.developer_completed) {
    const r = await pi(`/payments/${encodeURIComponent(p.identifier)}/complete`, { method: 'POST', body: JSON.stringify({ txid }) });
    if (!r.ok) throw new HttpError(502, 'Pi servers did not confirm the payment, so the check is not active. Please reopen the app.');
  }
  const c = await update(`checks/${checkId}`, (c) => (c.status === 'unpaid' ? { ...c, status: 'active', paymentId: p.identifier, txid, paidAt: Date.now() } : c));
  if (c.status === 'active') await store().setJSON(`active/${checkId}`, {}); // also re-queues after a lost write
  await store().setJSON(`payments/${p.identifier}`, { uid: p.user_uid, checkId, status: 'completed', txid });
  return { status: 'completed' };
}

// An unpaid check remembers the payment approved for it. If that payment was signed (its answer may
// have been lost on the way), finish it now; if it was cancelled, forget it. Returns the fresh check.
async function reconcile(check) {
  if (check.status !== 'unpaid' || !check.pendingPaymentId) return check;
  const p = await getPayment(check.pendingPaymentId);
  if (p.transaction?.txid && !p.status?.cancelled && !p.status?.user_cancelled) await finish(p, p.transaction.txid, check.id);
  else if (p.status?.cancelled || p.status?.user_cancelled) {
    await update(`checks/${check.id}`, (c) => (c.pendingPaymentId === p.identifier ? { ...c, pendingPaymentId: null } : c));
  }
  return loadCheck(check.id);
}

// ---- Routes ----
const routes = {
  async 'POST /login'({ body }) {
    const token = body.accessToken;
    if (typeof token !== 'string' || !token || token.length > 4096) throw new HttpError(400, 'Missing access token.');
    const r = await fetch(`${PI_API}/me`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000) });
    if (r.status === 401) throw new HttpError(401, 'Pi sign-in could not be verified.');
    if (!r.ok) throw new HttpError(502, 'Pi servers did not answer. Please try again.');
    const me = await r.json();
    const uid = id(me.uid, 'user id');
    const username = typeof me.username === 'string' ? me.username : '';
    const u = await update(`users/${uid}`, (u) => ({ ...u, username }));
    return { token: signSession({ uid, username }, process.env.SESSION_SECRET), user: { username, streak: liveStreak(u, today()), best: u.best || 0 } };
  },

  async 'GET /today'({ user }) {
    const day = today();
    const items = dailyItems(DAILY, day);
    const [rec, stats, u] = await Promise.all(['days/' + day + '/' + user.uid, 'stats/' + day, 'users/' + user.uid].map((k) => store().get(k, { type: 'json' })));
    const answers = Object.fromEntries(items.filter((i) => rec?.answers?.[i.id]).map((i) => [i.id, reveal(i, rec.answers[i.id], stats)]));
    const score = scoreDay(items, rec);
    return {
      day,
      items: items.map(({ id, question, text }) => ({ id, question, text })),
      answers,
      score: score.correct,
      done: score.done,
      streak: liveStreak(u, day),
      humanIndex: score.done ? summarize(stats).humanIndex : null,
      ...(score.done && beat(stats, score.correct)),
    };
  },

  async 'POST /answer'({ body, user }) {
    const day = today();
    const items = dailyItems(DAILY, day);
    let first = false;
    const rec = await update(`days/${day}/${user.uid}`, (r) => {
      first = !Object.keys(r?.answers || {}).length;
      return recordAnswer(r, items, body.itemId, body.guess);
    });
    const item = BY_ID.get(body.itemId);
    const correct = body.guess === item.label;
    const score = scoreDay(items, rec); // done only on the answer that completes the round
    const stats = await update(`stats/${day}`, (s = { players: 0, items: {} }) => {
      const [n, c] = s.items[item.id] || [0, 0];
      const scores = [...(s.scores || Array(11).fill(0))];
      if (score.done) scores[score.correct]++;
      return { ...s, players: s.players + (first ? 1 : 0), items: { ...s.items, [item.id]: [n + 1, c + (correct ? 1 : 0)] }, scores };
    });
    const u = score.done ? await update(`users/${user.uid}`, (u = {}) => nextStreak(u, day)) : await store().get(`users/${user.uid}`, { type: 'json' });
    return { ...reveal(item, body.guess, stats), score: score.correct, answered: score.answered, done: score.done, streak: liveStreak(u, day), humanIndex: score.done ? summarize(stats).humanIndex : null, ...(score.done && beat(stats, score.correct)) };
  },

  async 'GET /sample'() {
    return { items: SAMPLE.map((i) => { const { label, source, url } = reveal(i, null, null); return { id: i.id, question: i.question, text: i.text, label, source, url }; }) };
  },

  async 'GET /stats'() {
    const days = lastDays(14);
    const all = await Promise.all(days.map((d) => store().get(`stats/${d}`, { type: 'json' })));
    return { days: days.map((day, i) => ({ day, ...summarize(all[i]) })), bank: BANK.length, models: [...new Set(BANK.map((i) => i.model?.replace(/:free$/, '')).filter(Boolean))] };
  },

  async 'POST /checks'({ body, user }) {
    const day = today();
    await update(`users/${user.uid}`, (u = {}) => {
      const n = u.checksDay === day ? u.checksN : 0;
      if (n >= CHECKS_PER_DAY) throw new HttpError(429, `You can start ${CHECKS_PER_DAY} Human Checks a day. Please come back tomorrow.`);
      return { ...u, checksDay: day, checksN: n + 1 };
    });
    const text = String(body.text ?? '').trim();
    const m = await moderate(text);
    if (!m.ok) throw new HttpError(m.unavailable ? 503 : 422, m.unavailable ? `${m.reason} You were not charged. Please try again later.` : m.reason);
    const checkId = randomUUID();
    const created = Date.now();
    await store().setJSON(`checks/${checkId}`, { id: checkId, uid: user.uid, text, status: 'unpaid', created, votes: {} });
    await store().setJSON(`mine/${user.uid}/${checkId}`, { created });
    return { checkId, amount: PRICE, memo: MEMO };
  },

  async 'GET /checks'({ user }) {
    const { blobs } = await store().list({ prefix: `mine/${user.uid}/` });
    const stored = await Promise.all(blobs.map((b) => store().get(`checks/${b.key.split('/').pop()}`, { type: 'json' })));
    const checks = await Promise.all(stored.map((c) => (c ? reconcile(c).catch(() => c) : c)));
    return {
      needed: VOTES_NEEDED,
      baseline: await baseline(),
      checks: checks.filter(Boolean).sort((a, b) => b.created - a.created).map((c) => {
        const votes = Object.values(c.votes);
        const human = votes.filter((v) => v === 'human').length;
        return { id: c.id, text: c.text, status: c.status, created: c.created, human, ai: votes.length - human, total: votes.length };
      }),
    };
  },

  // shortcut: lists every active check per request; fine for hundreds, move to a queue blob when larger.
  async 'GET /bonus'({ user }) {
    const { blobs } = await store().list({ prefix: 'active/' });
    const checks = await Promise.all(blobs.map((b) => store().get(`checks/${b.key.slice(7)}`, { type: 'json' })));
    return {
      checks: checks.filter((c) => c?.status === 'active' && c.uid !== user.uid && !c.votes[user.uid])
        .sort((a, b) => a.created - b.created).slice(0, 3).map((c) => ({ id: c.id, text: c.text })),
    };
  },

  async 'POST /vote'({ body, user }) {
    const checkId = id(body.checkId, 'check id');
    if (body.vote !== 'human' && body.vote !== 'ai') throw new HttpError(400, 'vote must be "human" or "ai"');
    const c = await update(`checks/${checkId}`, (c) => {
      if (!c) throw new HttpError(404, 'Check not found.');
      if (c.uid === user.uid) throw new HttpError(403, 'You cannot vote on your own Human Check.');
      if (c.status !== 'active') throw new HttpError(409, 'This Human Check is not open for votes.');
      if (c.votes[user.uid]) throw new HttpError(409, 'You already voted on this text.');
      const votes = { ...c.votes, [user.uid]: body.vote };
      const done = Object.keys(votes).length >= VOTES_NEEDED;
      return { ...c, votes, status: done ? 'done' : 'active', ...(done && { doneAt: Date.now() }) };
    });
    if (c.status === 'done') await store().delete(`active/${checkId}`);
    return { ok: true };
  },

  // onReadyForServerApproval(paymentId). The SDK may call it again; repeats are no-ops.
  async 'POST /payments/approve'({ body, user }) {
    const paymentId = id(body.paymentId, 'payment id');
    const rec = await store().get(`payments/${paymentId}`, { type: 'json' });
    if (rec) {
      if (rec.uid !== user.uid) throw new HttpError(403, 'This payment belongs to another user.');
      return { status: rec.status };
    }
    const p = await getPayment(paymentId);
    const stored = await loadCheck(p.metadata?.checkId);
    verify(p, user.uid, stored);
    // One payment per check: an earlier signed payment is finished instead of charging again.
    const check = stored.pendingPaymentId && stored.pendingPaymentId !== paymentId ? await reconcile(stored) : stored;
    const paid = () => new HttpError(409, 'This Human Check is already paid.');
    if (check.status !== 'unpaid') throw paid();
    await update(`checks/${check.id}`, (c) => {
      if (c.status !== 'unpaid') throw paid();
      if (c.pendingPaymentId && ![paymentId, check.pendingPaymentId].includes(c.pendingPaymentId)) throw new HttpError(409, 'Another payment for this check is in progress.');
      return { ...c, pendingPaymentId: paymentId };
    });
    if (!p.status?.developer_approved) {
      const r = await pi(`/payments/${encodeURIComponent(paymentId)}/approve`, { method: 'POST' });
      if (!r.ok) throw new HttpError(502, 'Pi servers did not approve the payment. Please try again.');
    }
    await store().setJSON(`payments/${paymentId}`, { uid: user.uid, checkId: check.id, status: 'approved' });
    return { status: 'approved' };
  },

  // onReadyForServerCompletion(paymentId, txid).
  async 'POST /payments/complete'({ body, user }) {
    const paymentId = id(body.paymentId, 'payment id');
    if (typeof body.txid !== 'string' || !body.txid || body.txid.length > 256) throw new HttpError(400, 'Missing transaction id.');
    const rec = await store().get(`payments/${paymentId}`, { type: 'json' });
    if (!rec) throw new HttpError(400, 'This payment was not approved by Humanly.');
    if (rec.uid !== user.uid) throw new HttpError(403, 'This payment belongs to another user.');
    if (rec.status === 'completed') return { status: 'completed' };
    return finish(await getPayment(paymentId), body.txid, rec.checkId);
  },

  // onIncompletePaymentFound(payment): the SDK reports a payment the user signed but this server never
  // completed. The front end sends it after sign-in; only the payment id comes from the client.
  async 'POST /payments/incomplete'({ body, user }) {
    const paymentId = id(body.paymentId, 'payment id');
    const p = await getPayment(paymentId);
    if (p.user_uid !== user.uid) throw new HttpError(403, 'This payment belongs to another user.');
    if (!p.transaction?.txid) throw new HttpError(409, 'This payment was not signed, so there is nothing to complete.');
    return finish(p, p.transaction.txid, p.metadata?.checkId);
  },
};

const PUBLIC = new Set(['POST /login', 'GET /stats', 'GET /sample']);

export default async function handler(req) {
  const route = `${req.method} ${new URL(req.url).pathname.replace(/^\/api/, '')}`;
  if (!routes[route]) return Response.json({ error: 'Not found.' }, { status: 404 });
  try {
    let user = null;
    if (!PUBLIC.has(route)) {
      const auth = req.headers.get('authorization') || '';
      user = verifySession(auth.startsWith('Bearer ') ? auth.slice(7) : '', process.env.SESSION_SECRET);
      if (!user) throw new HttpError(401, 'Please sign in with Pi.');
    }
    let body = {};
    if (req.method === 'POST') {
      body = await req.json().catch(() => null);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Invalid request body.');
    }
    return Response.json(await routes[route]({ body, user }), { headers: { 'cache-control': 'no-store' } });
  } catch (e) {
    if (e instanceof HttpError) return Response.json({ error: e.message }, { status: e.status });
    console.error(route, e?.message);
    return Response.json({ error: 'Something went wrong. Please try again.' }, { status: 500 });
  }
}
