// Fake window.Pi for local development only. The dev server serves it instead of the real SDK
// when MOCK_PI=1 and the page is opened on localhost; it is not in public/, so it is never deployed.
// It mirrors SDK_reference.md: authenticate(scopes, onIncompletePaymentFound) and
// createPayment(paymentData, { onReadyForServerApproval, onReadyForServerCompletion, onCancel, onError }).
// Pick the user with ?mockUser=<name> (letters, digits, underscore); default "pioneer".
(() => {
  const user = (/[?&]mockUser=([a-z0-9_]{1,30})/i.exec(location.search) || [])[1]?.toLowerCase() || 'pioneer';
  const call = async (method, path, body) => {
    const r = await fetch(`/__dev/pi${path}`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    if (!r.ok) throw new Error(`mock Pi ${r.status}`);
    return r.json();
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  async function until(id, flag) {
    for (let i = 0; i < 100; i++) {
      const p = await call('GET', `/payments/${id}`);
      if (p.status.cancelled) return null;
      if (p.status[flag]) return p;
      await wait(200);
    }
    return null;
  }
  window.Pi = {
    mock: true,
    init() {},
    async authenticate(scopes, onIncompletePaymentFound) {
      const open = await call('GET', `/incomplete?username=${user}`);
      if (open) onIncompletePaymentFound(open);
      return { accessToken: `mock-token:${user}`, user: { uid: `uid-${user}`, username: user } };
    },
    createPayment(paymentData, cb) {
      (async () => {
        const { identifier: id } = await call('POST', '/payments', { username: user, ...paymentData });
        cb.onReadyForServerApproval(id);
        if (!(await until(id, 'developer_approved'))) return cb.onCancel(id);
        const { txid } = await call('POST', `/payments/${id}/sign`); // the user "signs" in the wallet
        cb.onReadyForServerCompletion(id, txid);
      })().catch((e) => cb.onError(e));
    },
    openShareDialog() {},
  };
})();
