// Fetches human-written answers from Stack Exchange sites (CC BY-SA, see each post's content_license)
// that were written AND last edited before ChatGPT existed, so no answer can be AI-written.
// Writes <work-dir>/se-human.jsonl, one JSON object per answer. The API needs no key for this volume
// (300 requests/day per IP); the response bodies are untrusted text and are only parsed, never run.
// Usage: node scripts/fetch-stackexchange.mjs <work-dir>
import { writeFileSync, mkdirSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const API = 'https://api.stackexchange.com/2.3';
const CREATED_BEFORE = Date.UTC(2020, 0, 1) / 1000; // GPT-2 era at the latest; ChatGPT arrived Nov 2022
const EDITED_BEFORE = Date.UTC(2022, 10, 1) / 1000;
// site -> [display name, answers wanted]. Everyday topics a worldwide audience can judge.
export const SITES = {
  cooking: ['Seasoned Advice', 25],
  travel: ['Travel', 20],
  gardening: ['Gardening & Landscaping', 20],
  pets: ['Pets', 20],
  bicycles: ['Bicycles', 20],
  money: ['Personal Finance & Money', 20],
  outdoors: ['The Great Outdoors', 20],
  diy: ['Home Improvement', 20],
};

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '...', mdash: '-', ndash: '-', rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"', deg: '°', frac12: '1/2', times: 'x' };
export const decode = (s) => String(s).replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
  if (e[0] === '#') return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
  return ENT[e.toLowerCase()] ?? m;
});

// Only plain prose: paragraphs, emphasis and line breaks. Any link, list, quote, code, image or
// heading rejects the answer (they are tells, and links would break the no-external-links rule).
export function proseText(html) {
  const tags = String(html).match(/<\/?([a-z0-9]+)[^>]*>/gi) || [];
  if (tags.some((t) => !/^<\/?(p|em|strong|i|b|br)\s*\/?>$/i.test(t))) return null;
  return decode(String(html).replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

// Words that only make sense on a Q&A site and would give the answer away.
const SITE_TELLS = /\b(OP|upvot\w*|downvot\w*|other answers?|this answer|accepted answer|the answers? (above|below)|edit(ed)?:|update:|comments?|this question|this site|stack ?exchange|SE|as (mentioned|said)|(people|others) (have )?(mentioned|said|suggested))\b/i;
// Topics that could offend or exclude part of a worldwide audience; such questions are skipped.
const SENSITIVE = /\b(beggars?|paupers?|relig\w*|church|mosque|temple|muslim|christian|jew\w*|hindu|islam\w*|politic\w*|sex\w*|drugs?|marijuana|cannabis|guns?|firearms?|weapons?|suicid\w*|abus\w*|racis\w*|nazi\w*|brib\w*|prostitut\w*|alcohol\w*|beers?|wines?|liquor|vodka|whiske?y|rum|pork|bacon|lard|ham)\b/i;

async function get(path, params) {
  const url = `${API}${path}?${new URLSearchParams(params)}`;
  for (let i = 0; i < 3; i++) {
    const r = await fetch(url, { signal: AbortSignal.timeout(30000) });
    const j = await r.json().catch(() => ({}));
    if (j.backoff) await sleep(j.backoff * 1000);
    if (r.ok) return j;
    console.log(`HTTP ${r.status} ${j.error_name || ''} ${j.error_message || ''}`);
    await sleep(5000);
  }
  throw new Error(`Stack Exchange API failed: ${path}`);
}

async function fetchSite(site, [name, want]) {
  const picked = [];
  const seenQ = new Set();
  for (let page = 1; page <= 6 && picked.length < want * 2; page++) {
    const { items = [], has_more: more } = await get('/answers', { site, sort: 'votes', order: 'desc', todate: CREATED_BEFORE, pagesize: 100, page, filter: 'withbody' });
    for (const a of items) {
      if (seenQ.has(a.question_id) || (a.last_edit_date && a.last_edit_date >= EDITED_BEFORE) || a.creation_date >= CREATED_BEFORE) continue;
      const text = proseText(a.body);
      const n = text ? text.split(/\s+/).length : 0;
      if (!text || n < 40 || n > 120 || SITE_TELLS.test(text) || SENSITIVE.test(text) || !/[.!?)"']$/.test(text)) continue;
      seenQ.add(a.question_id);
      picked.push({ a, text, n });
    }
    if (!more) break;
    await sleep(1500);
  }
  const ids = picked.map((p) => p.a.question_id);
  const questions = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    const { items = [] } = await get(`/questions/${ids.slice(i, i + 100).join(';')}`, { site, filter: 'withbody', pagesize: 100 });
    for (const q of items) questions.set(q.question_id, q);
    await sleep(1500);
  }
  const out = [];
  for (const { a, text, n } of picked) {
    const q = questions.get(a.question_id);
    const title = q && decode(q.title).replace(/\s+/g, ' ').trim();
    if (!title || title.split(/\s+/).length > 20 || SENSITIVE.test(title) || (q.last_edit_date && q.last_edit_date >= EDITED_BEFORE)) continue;
    const qBody = decode(String(q.body).replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, 1200);
    out.push({
      site, siteName: name, questionId: a.question_id, answerId: a.answer_id, title, questionBody: qBody, text, words: n,
      author: decode(a.owner?.display_name || 'an anonymous user'), licence: a.content_license || 'CC BY-SA 3.0',
      created: new Date(a.creation_date * 1000).toISOString().slice(0, 10), score: a.score,
      url: `https://${site}.stackexchange.com/a/${a.answer_id}`,
    });
    if (out.length >= want + 10) break; // a few spares for answers the AI side cannot match
  }
  console.log(`${site}: ${out.length} answers (wanted ${want} + spares)`);
  return out;
}

async function main() {
  const [workDir] = process.argv.slice(2);
  if (!workDir) throw new Error('usage: fetch-stackexchange.mjs <work-dir>');
  mkdirSync(workDir, { recursive: true });
  const all = [];
  for (const [site, cfg] of Object.entries(SITES)) all.push(...(await fetchSite(site, cfg)));
  writeFileSync(`${workDir}/se-human.jsonl`, all.map((r) => JSON.stringify(r)).join('\n') + '\n');
  console.log('total', all.length);
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
