// Session token: base64url(JSON {uid, username, exp}) + "." + HMAC-SHA256 signature.
import { createHmac, timingSafeEqual } from 'node:crypto';

const TTL_MS = 24 * 3600e3;
const sig = (body, secret) => createHmac('sha256', secret).update(body).digest('base64url');

function need(secret) {
  if (typeof secret !== 'string' || secret.length < 32) throw new Error('SESSION_SECRET must be set (32+ characters)');
}

export function signSession({ uid, username }, secret, now = Date.now()) {
  need(secret);
  const body = Buffer.from(JSON.stringify({ uid, username, exp: now + TTL_MS })).toString('base64url');
  return `${body}.${sig(body, secret)}`;
}

export function verifySession(token, secret, now = Date.now()) {
  need(secret);
  const [body, mac, extra] = String(token ?? '').split('.');
  if (!body || !mac || extra !== undefined) return null;
  const want = Buffer.from(sig(body, secret));
  const got = Buffer.from(mac);
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    const { uid, username, exp } = JSON.parse(Buffer.from(body, 'base64url').toString());
    return typeof uid === 'string' && exp > now ? { uid, username } : null;
  } catch {
    return null;
  }
}
