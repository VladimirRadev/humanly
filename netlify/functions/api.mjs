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
const SPLIT = { open_qa: 'WikiQA', wiki_csai: 'Wikipedia', finance: 'FiQA', medicine: 'Medical Dialog' };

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
  const split = item.source.replace('hc3/', '');
  return {
    guess,
    correct: guess === item.label,
    label: item.label,
    source: item.label === 'ai' ? `AI: written by ${item.model} on ${item.date}` : `Human: answer from the HC3 corpus (${SPLIT[split] || split})`,
    pct: pct(c, n),
    n,
  };
}

// ---- Pi Platform API ----
const pi = (path, init = {}) => fetch(`${PI_API}${path}`, { ...init, headers: { Authorization: `Key ${process.env.PI_API_KEY}`, 'Content-Type': 'application/json' } });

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
  let activated = false;
  await update(`checks/${checkId}`, (c) => {
    activated = c.status === 'unpaid';
    return activated ? { ...c, status: 'active', paymentId: p.identifier, txid, paidAt: Date.now() } : c;
  });
  if (activated) await store().setJSON(`active/${checkId}`, {});
  await store().setJSON(`payments/${p.identifier}`, { uid: p.user_uid, checkId, status: 'completed', txid });
  return { status: 'completed' };
}

// ---- Routes ----
const routes = {
  async 'POST /login'({ body }) {
    const token = body.accessToken;
    if (typeof token !== 'string' || !token || token.length > 4096) throw new HttpError(400, 'Missing access token.');
    const r = await fetch(`${PI_API}/me`, { headers: { Authorization: `Bearer ${token}` } });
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
    const items = dailyItems(BANK, day);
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
    };
  },

  async 'POST /answer'({ body, user }) {
    const day = today();
    const items = dailyItems(BANK, day);
    let first = false;
    const rec = await update(`days/${day}/${user.uid}`, (r) => {
      first = !Object.keys(r?.answers || {}).length;
      return recordAnswer(r, items, body.itemId, body.guess);
    });
    const item = BY_ID.get(body.itemId);
    const correct = body.guess === item.label;
    const stats = await update(`stats/${day}`, (s = { players: 0, items: {} }) => {
      const [n, c] = s.items[item.id] || [0, 0];
      return { ...s, players: s.players + (first ? 1 : 0), items: { ...s.items, [item.id]: [n + 1, c + (correct ? 1 : 0)] } };
    });
    const score = scoreDay(items, rec);
    const u = score.done ? await update(`users/${user.uid}`, (u = {}) => nextStreak(u, day)) : await store().get(`users/${user.uid}`, { type: 'json' });
    return { ...reveal(item, body.guess, stats), score: score.correct, answered: score.answered, done: score.done, streak: liveStreak(u, day), humanIndex: score.done ? summarize(stats).humanIndex : null };
  },

  async 'GET /stats'() {
    const days = [];
    for (let d = today(), i = 0; i < 14; i++, d = prevDay(d)) days.push(d);
    const all = await Promise.all(days.map((d) => store().get(`stats/${d}`, { type: 'json' })));
    return { days: days.map((day, i) => ({ day, ...summarize(all[i]) })), bank: BANK.length, models: [...new Set(BANK.map((i) => i.model).filter(Boolean))] };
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
    const checks = await Promise.all(blobs.map((b) => store().get(`checks/${b.key.split('/').pop()}`, { type: 'json' })));
    return {
      needed: VOTES_NEEDED,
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
    const check = await loadCheck(p.metadata?.checkId);
    verify(p, user.uid, check);
    if (check.status !== 'unpaid') throw new HttpError(409, 'This Human Check is already paid.');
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

  // onIncompletePaymentFound(payment) runs during sign-in, before a session exists, so only the
  // payment id is taken from the client and everything else is read from the Pi Platform API.
  async 'POST /payments/incomplete'({ body }) {
    const paymentId = id(body.paymentId, 'payment id');
    const p = await getPayment(paymentId);
    if (p.transaction?.txid) return finish(p, p.transaction.txid, p.metadata?.checkId);
    if (!p.status?.cancelled && !p.status?.user_cancelled) {
      const r = await pi(`/payments/${encodeURIComponent(paymentId)}/cancel`, { method: 'POST' });
      if (!r.ok) throw new HttpError(502, 'Pi servers did not cancel the payment. Please try again.');
    }
    return { status: 'cancelled' };
  },
};

const PUBLIC = new Set(['POST /login', 'GET /stats', 'POST /payments/incomplete']);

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
