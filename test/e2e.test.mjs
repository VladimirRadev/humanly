// End to end with the mock Pi: the dev server plus headless Chrome over the DevTools protocol.
// Plays the daily round with the keyboard, buys a Human Check, lets 20 other users vote through
// the API and waits for the owner's page to show the result. Skipped when Chrome is not found.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TEXT } from './helpers.mjs';

const chrome = process.env.CHROME_BIN || ['google-chrome', 'chromium', 'chromium-browser'].map((c) => {
  try { return execFileSync('which', [c]).toString().trim(); } catch { return null; }
}).find(Boolean);

const procs = [];
after(() => procs.forEach((p) => p.kill()));

function start(cmd, args, env, pattern) {
  const p = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  procs.push(p);
  return new Promise((resolve, reject) => {
    let out = '';
    const onData = (d) => {
      out += d;
      const m = pattern.exec(out);
      if (m) resolve(m[1]);
    };
    p.stdout.on('data', onData);
    p.stderr.on('data', onData);
    p.on('exit', (code) => reject(new Error(`${cmd} exited ${code}: ${out}`)));
  });
}

async function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let seq = 0;
  const pending = new Map();
  const errors = [];
  const listeners = [];
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    if (m.method) listeners.forEach((f) => f(m));
    const p = pending.get(m.id);
    if (p) { pending.delete(m.id); m.error ? p.j(new Error(m.error.message)) : p.r(m.result); }
  };
  const send = (method, params = {}, sessionId) => new Promise((r, j) => {
    pending.set(++seq, { r, j });
    ws.send(JSON.stringify({ id: seq, method, params, sessionId }));
  });
  return { ws, send, errors, on: (f) => listeners.push(f) };
}

test('mock Pi end to end: play 10 with the keyboard, buy a Human Check, get 20 votes', { skip: !chrome && 'Chrome not found', timeout: 180000 }, async () => {
  const port = await start('node', ['dev/server.mjs'], { PORT: '0', MOCK_PI: '1', BLOBS_DIR: mkdtempSync(join(tmpdir(), 'humanly-e2e-')) }, /localhost:(\d+)\//);
  const base = `http://localhost:${port}`;
  const wsUrl = await start(chrome, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${mkdtempSync(join(tmpdir(), 'humanly-chrome-'))}`, '--no-first-run', '--no-default-browser-check', 'about:blank'], {}, /(ws:\/\/\S+)/);
  const { ws, send, errors, on } = await cdp(wsUrl);
  after(() => ws.close());

  const owner = `owner${Date.now() % 1e6}`;
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  await send('Runtime.enable', {}, sessionId);
  await send('Page.enable', {}, sessionId);
  // Collect every Content-Security-Policy violation the page reports.
  await send('Page.addScriptToEvaluateOnNewDocument', { source: "window.__csp = []; document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(e.violatedDirective + ' ' + e.blockedURI));" }, sessionId);
  const page = await fetch(`${base}/`);
  assert.match(page.headers.get('content-security-policy') || '', /script-src 'self' https:\/\/sdk\.minepi\.com;/);
  await send('Page.navigate', { url: `${base}/?mockUser=${owner}#/play` }, sessionId);
  const js = async (expression) => (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId)).result.value;
  const waitFor = async (expression, what, ms = 20000) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 150))) if (await js(expression)) return;
    throw new Error(`timed out waiting for ${what}; page text: ${await js('document.body.innerText')}`);
  };
  const key = async (k) => {
    for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: k, text: type === 'keyDown' ? k : undefined }, sessionId);
  };

  // 1. The daily round, keyboard only: H answers "Human", N goes to the next text.
  for (let i = 1; i <= 10; i++) {
    await waitFor(`document.querySelector('#progress')?.textContent === 'Text ${i} of 10'`, `text ${i}`);
    await key('h');
    await waitFor(`!!document.querySelector('.feedback')`, `feedback ${i}`);
    await waitFor(`/wrote this/.test(document.querySelector('#live').textContent)`, `live announcement ${i}`); // set 60 ms later
    await key('n');
  }
  await waitFor(`document.querySelector('h1')?.textContent === 'Done for today'`, 'end screen');
  const end = await js('document.body.innerText');
  assert.match(end, /Your score: \d+ of 10/);
  assert.match(end, /Today's Human Index: \d+%/);
  assert.match(end, /Humanly \d{4}-\d{2}-\d{2}: \d+\/10/);

  // 2. The session expires: the next API call answers 401 once; the app signs in again and retries.
  let expired = 0;
  on(({ method, params, sessionId: sid }) => {
    if (method !== 'Fetch.requestPaused') return;
    if (!expired++) send('Fetch.fulfillRequest', { requestId: params.requestId, responseCode: 401, responseHeaders: [{ name: 'content-type', value: 'application/json' }], body: btoa('{"error":"Please sign in with Pi."}') }, sid);
    else send('Fetch.continueRequest', { requestId: params.requestId }, sid);
  });
  await send('Fetch.enable', { patterns: [{ urlPattern: '*/api/checks*' }] }, sessionId);

  // 3. Buy a Human Check through the mock payment flow.
  await js(`location.hash = '#/checks'`);
  await waitFor(`!!document.querySelector('textarea')`, 'check form');
  await waitFor(`/no Human Checks yet/.test(document.body.innerText)`, 'my checks list after a fresh sign-in');
  assert.equal(expired >= 2, true, 'the 401 was served and the call was retried');
  await send('Fetch.disable', {}, sessionId);
  await js(`(() => { const t = document.querySelector('textarea'); t.value = ${JSON.stringify(TEXT)}; t.dispatchEvent(new Event('input')); document.querySelector('form').requestSubmit(); })()`);
  await waitFor(`document.body.innerText.includes('Collecting votes')`, 'active check');

  // 4. Twenty other verified users vote from the bonus round.
  const call = async (method, path, body, token) => (await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) })).json();
  for (let i = 0; i < 20; i++) {
    const { token } = await call('POST', '/login', { accessToken: `mock-token:${owner}v${i}` });
    const { checks } = await call('GET', '/bonus', undefined, token);
    assert.equal(checks.length, 1);
    assert.deepEqual(await call('POST', '/vote', { checkId: checks[0].id, vote: i % 4 ? 'human' : 'ai' }, token), { ok: true });
  }

  // 5. The owner's page refreshes itself (every 10 s) and shows the result.
  await waitFor(`document.body.innerText.includes('20 of 20 votes')`, 'final votes', 25000);
  assert.match(await js('document.body.innerText'), /Done[\s\S]*75% said it reads human-written \(15 human, 5 AI\)/);

  // 6. The Human Index page shows today's numbers.
  await js(`location.hash = '#/index'`);
  await waitFor(`/\\d+%/.test(document.querySelector('.stat')?.textContent || '')`, 'human index');
  // 7. The sample round works without the daily round's sign-in state and ends with a score.
  await js(`location.hash = '#/try'`);
  for (let i = 1; i <= 3; i++) {
    await waitFor(`document.querySelector('#progress')?.textContent === 'Text ${i} of 3'`, `sample ${i}`);
    await key('a');
    await waitFor(`!!document.querySelector('.feedback')`, `sample feedback ${i}`);
    await key('n');
  }
  await waitFor(`/^You got [0-3] of 3$/.test(document.querySelector('h1')?.textContent || '')`, 'sample result');

  assert.deepEqual(await js('window.__csp'), []);
  assert.deepEqual(errors, []);
});
