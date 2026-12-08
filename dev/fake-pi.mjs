// In-memory stand-in for the Pi Platform API (https://api.minepi.com/v2), for local development
// and tests only. It follows platform_API.md: /me with "Bearer <access token>", payments with
// "Key <server API key>", PaymentDTO shapes. Mock access tokens look like "mock-token:<username>".
export const PI_API = 'https://api.minepi.com/v2';

export function createFakePi({ apiKey }) {
  const payments = new Map();
  const calls = [];
  let seq = 0;
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const uidOf = (username) => `uid-${username}`;

  function createPayment({ username, amount, memo, metadata }) {
    const id = `pay_${Date.now().toString(36)}_${++seq}`;
    payments.set(id, {
      identifier: id, user_uid: uidOf(username), amount, memo, metadata,
      from_address: 'GFAKEUSER', to_address: 'GFAKEAPP', direction: 'user_to_app',
      created_at: new Date().toISOString(), network: 'Pi Testnet',
      status: { developer_approved: false, transaction_verified: false, developer_completed: false, cancelled: false, user_cancelled: false },
      transaction: null,
    });
    return id;
  }

  // The user signs in the wallet: only possible after server-side approval.
  function sign(id) {
    const p = payments.get(id);
    if (!p?.status.developer_approved || p.status.cancelled) throw new Error('payment not approved');
    p.transaction = { txid: `tx_${id}`, verified: true, _link: `https://example.invalid/tx_${id}` };
    p.status.transaction_verified = true;
    return p.transaction.txid;
  }

  async function handle(url, init = {}) {
    const method = (init.method || 'GET').toUpperCase();
    const path = url.slice(PI_API.length);
    const auth = new Headers(init.headers).get('authorization') || '';
    calls.push({ method, path });
    if (path === '/me' && method === 'GET') {
      const m = /^Bearer mock-token:([a-z0-9_]{1,30})$/.exec(auth);
      return m ? json(200, { uid: uidOf(m[1]), username: m[1], credentials: { scopes: ['username', 'payments'], valid_until: { timestamp: Date.now() / 1000 + 3600, iso8601: '' } } })
        : json(401, { error: 'invalid_token' });
    }
    if (auth !== `Key ${apiKey}`) return json(401, { error: 'invalid_key' });
    const m = /^\/payments\/([^/]+)(\/approve|\/complete|\/cancel)?$/.exec(path);
    const p = m && payments.get(decodeURIComponent(m[1]));
    if (!p) return json(404, { error: 'payment_not_found' });
    const action = m[2];
    if (!action && method === 'GET') return json(200, p);
    if (method !== 'POST') return json(405, { error: 'method' });
    if (action === '/approve') {
      if (p.status.cancelled || p.status.developer_approved) return json(400, { error: 'already_approved_or_cancelled' });
      p.status.developer_approved = true;
    } else if (action === '/complete') {
      const txid = JSON.parse(init.body || '{}').txid;
      if (!p.transaction || txid !== p.transaction.txid || p.status.developer_completed) return json(400, { error: 'invalid_txid_or_completed' });
      p.status.developer_completed = true;
    } else {
      if (p.transaction) return json(400, { error: 'has_transaction' });
      p.status.cancelled = true;
    }
    return json(200, p);
  }

  return { handle, createPayment, sign, payments, calls, uidOf };
}

// Wraps fetch so Pi Platform API calls go to the fake. Other URLs pass through to `next`.
export const fetchVia = (fake, next) => (url, init) => (String(url).startsWith(PI_API) ? fake.handle(String(url), init) : next(url, init));
