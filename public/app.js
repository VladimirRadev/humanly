// Humanly front end: plain DOM, hash routes, no build step. Text is always set with
// textContent (never innerHTML), so player-written texts cannot inject markup.
import { t } from './i18n.js';

const PRICE = 1;
const MEMO = 'Human Check';
const $ = (sel) => document.querySelector(sel);

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v; // CSSOM, allowed by the CSP (a style attribute is not)
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  return el;
}

function say(msg) {
  const el = $('#live');
  el.textContent = '';
  setTimeout(() => { el.textContent = msg; }, 60);
}

// ---- Display settings (saved on this device only) ----
const SIZES = ['100%', '115%', '130%'];
function settings(patch) {
  let s = {};
  try { s = JSON.parse(localStorage.getItem('humanly-settings') || '{}'); } catch {}
  if (patch) {
    s = { ...s, ...patch };
    try { localStorage.setItem('humanly-settings', JSON.stringify(s)); } catch {}
  }
  document.documentElement.style.setProperty('--size', SIZES[s.size || 0]);
  document.documentElement.classList.toggle('easy', !!s.easy);
  $('#font').setAttribute('aria-pressed', String(!!s.easy));
  return s;
}

// ---- Pi sign-in and API ----
const SANDBOX = /sandbox\.minepi\.com/.test(`${document.referrer} ${[...(location.ancestorOrigins || [])].join(' ')}`);
const state = { token: null, user: null };
let signingIn = null;

function signIn() {
  signingIn ||= (async () => {
    if (!window.Pi) throw new Error(t('openInPiBrowser'));
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error(t('openInPiBrowser'))), 20000));
    const auth = await Promise.race([window.Pi.authenticate(['username', 'payments'], onIncompletePaymentFound), timeout]);
    const r = await api('POST', '/login', { accessToken: auth.accessToken });
    state.token = r.token;
    state.user = r.user;
  })().catch((e) => {
    signingIn = null;
    throw e;
  });
  return signingIn;
}

// A payment the user signed but the server never completed: the server finishes it once signed in.
// The SDK calls this during authenticate(), so wait for the sign-in that is under way.
function onIncompletePaymentFound(payment) {
  Promise.resolve().then(() => signingIn)
    .then(() => api('POST', '/payments/incomplete', { paymentId: payment.identifier }))
    .catch(() => {});
}

async function api(method, path, body, retried) {
  const headers = { 'content-type': 'application/json' };
  if (state.token) headers.authorization = `Bearer ${state.token}`;
  let res;
  try {
    res = await fetch(`/api${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  } catch {
    throw new Error(t('offline'));
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && state.token && !retried) { // session expired: sign in again once
    state.token = null;
    signingIn = null; // the finished sign-in promise must not be reused
    await signIn();
    return api(method, path, body, true);
  }
  if (!res.ok) throw Object.assign(new Error(data.error || t('error')), { status: res.status });
  return data;
}

async function needSignIn(main) {
  if (state.token) return;
  main.replaceChildren(h('p', { role: 'status' }, t('signingIn')), !IN_PI && h('p', { class: 'card note' }, t('notInPi'), ' ', h('a', { href: '#/try' }, t('trySample'))));
  await signIn();
}

// ---- Keyboard: H = Human, A = AI, N = next ----
let keys = {};
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
  const f = keys[e.key.toLowerCase()];
  if (f) {
    e.preventDefault();
    f();
  }
});

const choice = (guess, onclick) => h('button', { type: 'button', class: `big ${guess}`, onclick },
  h('span', { class: 'icon', 'aria-hidden': 'true' }, guess === 'ai' ? '\u{1F916}' : '\u{1F9D1}'), t(guess), h('kbd', { 'aria-hidden': 'true' }, guess === 'ai' ? 'A' : 'H'));

// One round of texts, shared by the daily game and the sample round. `judge(item, guess)` returns
// { correct, label, source, url, pct, n }; `done()` draws the end screen.
function round(main, items, answers, judge, done, { title = t('whoWrote'), sample = false } = {}) {
  const next = () => items.findIndex((i) => !answers[i.id]);
  const show = () => (next() === -1 ? done() : item(next()));
  const dots = () => h('ol', { class: 'dots', 'aria-hidden': 'true' }, items.map((i, k) => h('li', {
    class: answers[i.id] ? (answers[i.id].correct ? 'right' : 'wrong') : k === next() ? 'now' : '',
  })));

  function item(idx) {
    const it = items[idx];
    const choices = h('div', { class: 'choices', role: 'group', 'aria-label': t('whoWrote') }, choice('human', () => answer('human')), choice('ai', () => answer('ai')));
    const bar = h('div', { class: 'actions' }, choices);
    main.replaceChildren(
      h('h1', { class: 'sr-only' }, title),
      dots(),
      h('section', { class: 'card text', id: 'item', tabindex: '-1', 'aria-labelledby': 'progress' },
        h('p', { id: 'progress', class: 'muted small' }, t('progress', { n: idx + 1, total: items.length })),
        it.question && h('p', { class: 'question' }, t('answerTo', { q: it.question })),
        h('blockquote', {}, it.text)),
      bar,
      h('p', { class: 'muted small hint' }, t('keyHint')),
    );
    keys = { h: () => answer('human'), a: () => answer('ai') };
    if (main.contains(document.activeElement) || document.activeElement === document.body) $('#item').focus(); // screen readers read the new text
    let busy = false;

    async function answer(guess) {
      if (busy) return;
      busy = true;
      choices.querySelectorAll('button').forEach((b) => { b.disabled = true; });
      try {
        const r = await judge(it, guess);
        answers[it.id] = r;
        main.querySelector('.dots').replaceWith(dots());
        const verdict = `${r.correct ? t('correct') : t('wrong')} ${r.label === 'ai' ? t('wasAi') : t('wasHuman')}`;
        const last = next() === -1;
        const go = h('button', { type: 'button', class: 'big primary', onclick: show }, last ? t('seeResult') : t('next'), h('kbd', { 'aria-hidden': 'true' }, 'N'));
        bar.replaceChildren(h('section', { class: `feedback ${r.correct ? 'yes' : 'no'}` },
          h('p', { class: 'verdict' }, h('span', { 'aria-hidden': 'true' }, r.correct ? '✔ ' : '✖ '), h('strong', {}, verdict)),
          h('p', { class: 'small' }, r.source),
          r.url && h('p', { class: 'muted small url' }, t('sourceAt', { url: r.url })),
          sample ? h('p', { class: 'muted small' }, t('sampleNote'))
            : r.n > 1 ? [h('p', { class: 'small' }, t('pctRight', { pct: r.pct })), h('div', { class: 'meter thin', 'aria-hidden': 'true' }, h('span', { style: `width:${r.pct}%` }))]
              : h('p', { class: 'small' }, t('firstToAnswer')),
          go));
        keys = { n: show };
        go.focus();
        say(`${verdict} ${r.source}.`);
      } catch (e) {
        if (e.status === 409 || e.status === 400) return route(); // answered elsewhere, or a new day started
        busy = false;
        choices.querySelectorAll('button').forEach((b) => { b.disabled = false; });
        say(e.message);
        bar.append(h('p', { class: 'card alert', role: 'alert' }, e.message));
      }
    }
  }
  show();
}

// ---- Welcome (first visit) and the sample round (no sign-in, any browser) ----
const IN_PI = /PiBrowser/i.test(navigator.userAgent) || SANDBOX || !!window.Pi?.mock; // only decides the wording

async function welcome(main) {
  const play = () => { settings({ seen: true }); location.hash = '#/play'; };
  main.replaceChildren(
    h('section', { class: 'hero' },
      h('img', { src: '/logo.svg', alt: '', width: 72, height: 72 }),
      h('h1', {}, t('heroTitle')),
      h('p', { class: 'lead' }, t('heroLead'))),
    h('ol', { class: 'steps' }, t('steps').map(([icon, head, body]) => h('li', { class: 'card' }, h('span', { class: 'step-icon', 'aria-hidden': 'true' }, icon), h('div', {}, h('strong', {}, head), h('p', { class: 'muted small' }, body))))),
    h('div', { class: 'cta' },
      h('button', { type: 'button', class: 'big primary', onclick: play }, t('playToday')),
      h('a', { class: 'btn secondary', href: '#/try' }, t('trySample'))),
    !IN_PI && h('p', { class: 'card note' }, t('notInPi')),
    h('p', { class: 'muted small center' }, t('trust')),
  );
}

async function sample(main) {
  const { items } = await api('GET', '/sample');
  const answers = {};
  round(main, items, answers, async (it, guess) => ({ correct: guess === it.label, label: it.label, source: it.source, url: it.url }), () => {
    const score = items.filter((i) => answers[i.id].correct).length;
    keys = {};
    main.replaceChildren(
      h('h1', { id: 'done', tabindex: '-1' }, t('sampleDone', { score, total: items.length })),
      h('section', { class: 'card' }, h('p', {}, t('sampleThen')), !IN_PI && h('p', { class: 'muted' }, t('notInPi')),
        h('div', { class: 'cta' }, h('a', { class: 'btn primary', href: '#/play' }, t('playToday')), h('a', { class: 'btn secondary', href: '#/about' }, t('navAbout'))))
    );
    $('#done').focus();
    say(t('sampleDone', { score, total: items.length }));
  }, { title: t('trySample'), sample: true });
}

// ---- Play ----
async function play(main) {
  settings({ seen: true });
  await needSignIn(main);
  const day = await api('GET', '/today');
  const answers = { ...day.answers };
  round(main, day.items, answers, async (it, guess) => {
    const r = await api('POST', '/answer', { itemId: it.id, guess });
    Object.assign(day, { score: r.score, done: r.done, streak: r.streak, humanIndex: r.humanIndex, beat: r.beat, finishers: r.finishers });
    return r;
  }, () => end(main, day, answers));
}

const RANKS = [[9, 'rank4'], [7, 'rank3'], [5, 'rank2'], [0, 'rank1']];
function untilNextRound() {
  const now = new Date();
  const ms = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) - now;
  return t('nextRound', { h: Math.floor(ms / 36e5), m: Math.floor((ms % 36e5) / 6e4) });
}

function end(main, day, answers) {
  const total = day.items.length;
  const squares = day.items.map((i) => (answers[i.id]?.correct ? '\u{1F7E9}' : '\u{1F7E5}')).join('');
  const share = t('shareText', { day: day.day, score: day.score, squares });
  const copyMsg = h('p', { role: 'status', class: 'small' });
  const bonus = h('section', { 'aria-labelledby': 'bonus' });
  const ring = h('div', { class: 'ring', 'aria-hidden': 'true' }, h('span', {}, `${day.score}/${total}`));
  ring.style.setProperty('--p', String((100 * day.score) / total));
  const countdown = h('p', { class: 'muted small' }, untilNextRound());
  const timer = setInterval(() => { countdown.textContent = untilNextRound(); }, 30000);
  cleanup.push(() => clearInterval(timer));
  const shareIt = () => {
    if (IN_PI && window.Pi?.openShareDialog && !window.Pi.mock) return window.Pi.openShareDialog(t('appName'), share);
    navigator.clipboard.writeText(share).then(() => t('copied'), () => t('copyFailed')).then((m) => { copyMsg.textContent = m; });
  };
  main.replaceChildren(
    h('h1', { id: 'done', tabindex: '-1' }, t('doneTitle')),
    h('section', { class: 'card result' },
      ring,
      h('div', {},
        h('p', { class: 'rank' }, t(RANKS.find(([min]) => day.score >= min)[1])),
        h('p', {}, t('score', { score: day.score, total })),
        day.beat != null ? h('p', {}, h('strong', {}, t('beat', { pct: day.beat, n: day.finishers - 1 }))) : h('p', { class: 'small' }, t('firstFinisher')),
        h('p', {}, h('span', { 'aria-hidden': 'true' }, '\u{1F525} '), day.streak === 1 ? t('streak1') : t('streak', { n: day.streak })))),
    h('section', { class: 'card' },
      day.humanIndex != null && h('p', {}, h('strong', {}, t('humanIndexToday', { pct: day.humanIndex }))),
      h('p', { class: 'muted small' }, t('humanIndexHelp')),
      countdown),
    h('section', { class: 'card' },
      h('pre', { class: 'share' }, share),
      h('button', { type: 'button', class: 'big primary', onclick: shareIt }, t('copyResult')),
      copyMsg),
    bonus,
    h('section', { class: 'card cta-card' }, h('h2', {}, t('ctaTitle')), h('p', {}, t('ctaText')), h('a', { class: 'btn primary', href: '#/checks' }, t('ctaButton'))),
  );
  keys = {};
  if (document.activeElement === document.body || main.contains(document.activeElement)) $('#done').focus();
  say(t('score', { score: day.score, total }));
  loadBonus(bonus);
}

async function loadBonus(sec) {
  sec.replaceChildren(h('h2', { id: 'bonus' }, t('bonusTitle')), h('p', { class: 'muted' }, t('bonusIntro')));
  const { checks } = await api('GET', '/bonus').catch(() => ({ checks: [] }));
  if (!checks.length) return sec.append(h('p', { class: 'card muted' }, t('bonusNone')));
  const pending = [];
  for (const c of checks) {
    const row = h('div', { class: 'choices' });
    const vote = async (v) => {
      pending.splice(pending.indexOf(vote), 1);
      keys = pending.length ? { h: () => pending[0]('human'), a: () => pending[0]('ai') } : {};
      row.querySelectorAll('button').forEach((b) => { b.disabled = true; });
      const msg = await api('POST', '/vote', { checkId: c.id, vote: v }).then(() => t('voteThanks'), (e) => e.message);
      row.replaceWith(h('p', { role: 'status' }, msg));
    };
    row.append(choice('human', () => vote('human')), choice('ai', () => vote('ai')));
    pending.push(vote);
    sec.append(h('div', { class: 'card' }, h('blockquote', {}, c.text), row));
  }
  keys = { h: () => pending[0]('human'), a: () => pending[0]('ai') };
}

// ---- Human Check ----
function payFor(checkId, status) {
  status.textContent = t('paying');
  return new Promise((resolve) => {
    window.Pi.createPayment({ amount: PRICE, memo: MEMO, metadata: { checkId } }, {
      onReadyForServerApproval: (paymentId) => api('POST', '/payments/approve', { paymentId }).catch((e) => { status.textContent = e.message; }),
      onReadyForServerCompletion: (paymentId, txid) => api('POST', '/payments/complete', { paymentId, txid })
        .then(() => { status.textContent = t('paid'); say(t('paid')); }, (e) => { status.textContent = e.message; })
        .then(resolve),
      onCancel: () => { status.textContent = t('payCancelled'); resolve(); },
      onError: (error, payment) => {
        if (payment?.transaction) onIncompletePaymentFound(payment);
        status.textContent = t('payFailed');
        resolve();
      },
    });
  });
}

async function checks(main) {
  await needSignIn(main);
  const text = h('textarea', { id: 'text', maxlength: '600', required: true, 'aria-describedby': 'rules count' });
  const count = h('p', { id: 'count', class: 'muted' }, t('charCount', { n: 0 }));
  text.addEventListener('input', () => {
    count.textContent = t('charCount', { n: text.value.length });
    count.classList.toggle('warn', text.value.length > 0 && text.value.trim().length < 60);
  });
  const status = h('p', { role: 'status' });
  const submit = h('button', { type: 'submit', class: 'big primary' }, t('checkAndPay'));
  const list = h('div', { id: 'list' });
  let shown = '';

  async function refresh() {
    const { checks: mine, needed, baseline } = await api('GET', '/checks');
    const key = JSON.stringify([mine, baseline]);
    if (key === shown) return;
    shown = key;
    list.replaceChildren(...(mine.length ? mine.map((c) => {
      const note = h('p', { role: 'status' });
      return h('article', { class: 'card' },
        h('p', {}, h('span', { class: 'badge' }, t({ unpaid: 'statusUnpaid', active: 'statusActive', done: 'statusDone' }[c.status]))),
        h('blockquote', {}, c.text),
        c.status !== 'unpaid' && [
          h('div', { class: 'meter', 'aria-hidden': 'true' }, h('span', { style: `width:${Math.min(100, (100 * c.total) / needed)}%` })),
          h('p', {}, t('votes', { n: c.total, needed })),
        ],
        c.total > 0 && h('p', { class: c.status === 'done' ? 'result-line' : '' }, t('readsHuman', { pct: Math.round((100 * c.human) / c.total), human: c.human, ai: c.ai })),
        c.total > 0 && baseline?.human != null && baseline.ai != null && h('p', { class: 'muted small' }, t('baseline', baseline)),
        c.status === 'unpaid' && h('button', { type: 'button', class: 'big primary', onclick: () => payFor(c.id, note).then(refresh) }, t('payNow')),
        note);
    }) : [h('p', {}, t('noChecks'))]));
  }

  const form = h('form', {
    class: 'card',
    onsubmit: async (e) => {
      e.preventDefault();
      submit.disabled = true;
      status.textContent = t('moderating');
      try {
        const { checkId } = await api('POST', '/checks', { text: text.value });
        text.value = '';
        count.textContent = t('charCount', { n: 0 });
        await payFor(checkId, status);
      } catch (err) {
        status.textContent = err.message;
        say(err.message);
      }
      submit.disabled = false;
      await refresh().catch(() => {});
    },
  }, h('label', { for: 'text' }, t('yourText')), text, count, h('p', { id: 'rules', class: 'muted' }, t('checksRules')), submit, status);

  main.replaceChildren(h('h1', {}, t('checksTitle')), h('p', { class: 'lead' }, t('checksIntro')),
    h('ol', { class: 'steps compact' }, t('checkSteps').map(([icon, body]) => h('li', {}, h('span', { class: 'step-icon', 'aria-hidden': 'true' }, icon), h('span', {}, body)))),
    form,
    h('h2', {}, t('myChecks')), h('p', { class: 'muted' }, t('autoRefresh')), list);
  await refresh();
  const timer = setInterval(() => refresh().catch(() => {}), 10000);
  cleanup.push(() => clearInterval(timer));
}

// ---- Human Index ----
// One hue for magnitude, every value printed as text next to its bar; the table is the accessible view.
const bar = (label, pct) => h('div', { class: 'barrow' }, h('span', {}, label), h('span', { class: 'meter', 'aria-hidden': 'true', title: `${pct}%` }, h('span', { style: `width:${pct}%` })), h('strong', {}, `${pct}%`));

async function humanIndex(main) {
  const s = await api('GET', '/stats');
  const [today] = s.days;
  const days = s.days.filter((d) => d.answers > 0);
  main.replaceChildren(
    h('h1', {}, t('indexTitle')),
    h('p', { class: 'lead' }, t('indexIntro')),
    h('section', { class: 'card' },
      h('h2', {}, t('indexToday')),
      today.humanIndex == null ? h('p', {}, t('indexNoData')) : [
        h('p', { class: 'stat' }, `${today.humanIndex}%`),
        h('p', { class: 'muted small' }, t('indexPlayers', { n: today.players, answers: today.answers })),
        today.aiSpotted != null && bar(t('aiSpotted'), today.aiSpotted),
        today.humansRecognized != null && bar(t('humansRecognized'), today.humansRecognized),
      ]),
    days.length > 0 && h('section', { class: 'card' },
      h('h2', {}, t('last14')),
      h('table', {},
        h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, t('day')), h('th', { scope: 'col', class: 'num' }, t('players')), h('th', { scope: 'col', class: 'num' }, t('indexTitle')))),
        h('tbody', {}, days.map((d) => h('tr', {}, h('td', {}, d.day), h('td', { class: 'num' }, d.players),
          h('td', { class: 'num' }, h('span', { class: 'meter inline', 'aria-hidden': 'true' }, h('span', { style: `width:${d.humanIndex}%` })), ` ${d.humanIndex}%`)))))),
    h('p', { class: 'muted small' }, t('indexWhy')),
  );
}

// ---- Static pages ----
const paragraphs = (list) => list.map((p) => h('p', {}, p));
async function about(main) {
  const s = await api('GET', '/stats').catch(() => null);
  main.replaceChildren(h('h1', {}, t('aboutTitle')), ...paragraphs(t('about')),
    h('h2', {}, t('sourcesTitle')), ...paragraphs(t('sources')),
    s && h('p', {}, t('modelsUsed', { list: s.models.join(', ') })),
    s && h('p', {}, t('bankSize', { n: s.bank })));
}
const page = (title, body) => async (main) => main.replaceChildren(h('h1', {}, t(title)), ...paragraphs(t(body)));

// ---- Router ----
const PAGES = { welcome, try: sample, play, checks, index: humanIndex, about, privacy: page('privacyTitle', 'privacy'), terms: page('termsTitle', 'terms') };
const NAV = [['play', 'navPlay'], ['checks', 'navChecks'], ['index', 'navIndex'], ['about', 'navAbout']];
let cleanup = [];

function route() {
  cleanup.forEach((f) => f());
  cleanup = [];
  keys = {};
  const name = (/^#\/(\w+)/.exec(location.hash) || [])[1];
  const current = PAGES[name] ? name : settings().seen ? 'play' : 'welcome';
  document.querySelectorAll('nav a').forEach((a) => {
    if (a.dataset.page === current) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  const main = $('#main');
  main.replaceChildren(h('p', { role: 'status' }, t('loading')));
  PAGES[current](main).catch((e) => {
    main.replaceChildren(h('section', { class: 'card alert', role: 'alert' },
      h('p', {}, e.message || t('error')),
      h('div', { class: 'cta' }, h('button', { type: 'button', class: 'big primary', onclick: route }, t('tryAgain')),
        current !== 'try' && h('a', { class: 'btn secondary', href: '#/try' }, t('trySample')))));
  });
}

function boot() {
  document.title = `${t('appName')}: Real or AI?`;
  $('#brand').textContent = t('appName');
  $('#skip').textContent = t('skip');
  $('#skip').addEventListener('click', (e) => { e.preventDefault(); $('#main').focus(); });
  $('#size').setAttribute('aria-label', t('textBigger'));
  $('#font').setAttribute('aria-label', t('easyFont'));
  $('#font').title = t('easyFont');
  $('#size').title = t('textBigger');
  $('#nav').replaceChildren(...NAV.map(([p, k]) => h('li', {}, h('a', { href: `#/${p}`, 'data-page': p }, t(k)))));
  $('#foot').replaceChildren(...[['about', 'navAbout'], ['privacy', 'navPrivacy'], ['terms', 'navTerms']].map(([p, k]) => h('li', {}, h('a', { href: `#/${p}` }, t(k)))));
  const s = settings();
  let size = s.size || 0;
  $('#size').addEventListener('click', () => { size = (size + 1) % SIZES.length; settings({ size }); });
  $('#font').addEventListener('click', () => settings({ easy: !settings().easy }));
  if (window.Pi) window.Pi.init({ version: '2.0', sandbox: SANDBOX });
  if (window.Pi?.mock) document.body.append(h('div', { class: 'mock', 'aria-hidden': 'true' }, t('mock')));
  window.addEventListener('hashchange', () => { route(); $('#main').focus(); });
  route();
}

boot();
