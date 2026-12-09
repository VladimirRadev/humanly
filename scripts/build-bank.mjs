// Builds data/bank.json. Human side, all CC BY-SA and written before modern LLMs:
//  - 55 Wikipedia leads from HC3's wiki_csai part (raw jsonl, parsed as untrusted text);
//  - Stack Exchange answers from <work>/se-human.jsonl (written by scripts/fetch-stackexchange.mjs).
// AI side: answers to the SAME questions from free OpenRouter models, length-matched. Resumable:
// every AI answer is appended to <work>/ai-answers.jsonl, and a rerun skips questions that have one.
// Usage: OPENROUTER_API_KEY=... [MAX_REQUESTS=n] node scripts/build-bank.mjs <hc3-raw-dir> <work-dir>
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { SITES } from './fetch-stackexchange.mjs';

const KEY = process.env.OPENROUTER_API_KEY;
// The two Google Gemma free models answered 429 "rate-limited upstream" on every try (9 Dec 2026).
const MODELS = ['meta/muse-ember-1.1:free', 'nvidia/nemotron-3-ultra-550b-a55b:free'];
const WIKI_N = 55;
const BATCH = 10;
const PAUSE_MS = 8000; // free models allow 20 requests/minute; stay well under it

const hash = (s) => createHash('sha256').update(s).digest('hex');
const words = (s) => s.split(/\s+/).filter(Boolean).length;
// Strip control characters and collapse whitespace; the raw data is untrusted text.
const clean = (s) => String(s).normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e]/g, ' ').replace(/[\u2010-\u2014]/g, '-').replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/\s+/g, ' ').trim();
// Typography (curly quotes, dashes) is normalised on both sides so it is not a tell.
// Fix tokenizer spacing left in HC3 ("Kolb , Pauline", "Vate .A") so spacing alone does not give the answer away.
const fixSpacing = (s) => s.replace(/\s+([,.;:!?%)\]])/g, '$1').replace(/([(\[])\s+/g, '$1').replace(/ 's\b/g, "'s").replace(/([a-z0-9)])\.([A-Z][a-z])/g, '$1. $2');

// Texts a player could classify without reading: links, markdown, self-identified AI, signatures, glued words.
export function trivial(text) {
  return /https?:\/\/|www\.|[*#`|_]{1,}|^\s*[-•]\s|\bas an ai\b|\bai language model\b|\bI am an AI\b|\bI'm an AI\b|\[\d+\]/i.test(text)
    || /^(great question|certainly|absolutely|sure[,!]|of course[,!])/i.test(text) // chatbot openers
    || /\bDr\.?\s+[A-Z][a-z]/.test(text) // doctor signatures
    || /[a-z]{2}[A-Z][a-z]/.test(text) // words glued together by the corpus
    || /[\u0250-\u02ff]/.test(text); // IPA pronunciation guides (Wikipedia leads)
}

// Every human text with its question, its style hint for the AI side and its attribution.
function candidates(rawDir, workDir) {
  const groups = {};
  const wiki = (groups.wiki_csai = { want: WIKI_N, list: [] });
  for (const line of readFileSync(`${rawDir}/wiki_csai.jsonl`, 'utf8').split('\n')) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (typeof row?.question !== 'string' || !Array.isArray(row.human_answers) || typeof row.human_answers[0] !== 'string') continue;
    const fullQ = clean(row.question);
    const title = (/^Please explain what is "(.+)"$/.exec(fullQ) || [])[1];
    const text = fixSpacing(clean(row.human_answers[0]));
    const n = words(text);
    if (!title || n < 40 || n > 120 || trivial(text)) continue;
    wiki.list.push({
      qid: hash('wiki_csai' + fullQ).slice(0, 12), group: 'wiki_csai', source: 'hc3/wiki_csai', question: `What is "${title}"?`, prompt: fullQ, text, words: n,
      style: 'an encyclopedia-style explanation', licence: 'CC BY-SA 3.0',
      credit: `the Wikipedia article "${title}" by Wikipedia contributors, via the HC3 corpus (2023)`,
      url: `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`,
    });
  }
  for (const line of readFileSync(`${workDir}/se-human.jsonl`, 'utf8').split('\n').filter(Boolean)) {
    const r = JSON.parse(line);
    const g = (groups[r.site] ||= { want: SITES[r.site]?.[1] || 0, list: [] });
    const text = fixSpacing(clean(r.text));
    if (trivial(text)) continue;
    g.list.push({
      qid: hash(`se/${r.site}/${r.answerId}`).slice(0, 12), group: r.site, source: `stackexchange/${r.site}`, question: clean(r.title),
      prompt: `${clean(r.title)} (details: ${clean(r.questionBody).slice(0, 700)})`, text, words: words(text),
      style: `a reply from an experienced member of an online ${r.siteName} Q&A community: plain, practical, conversational`,
      licence: r.licence, credit: `an answer by ${clean(r.author)} on ${r.siteName} (Stack Exchange), ${r.created.slice(0, 4)}`, url: r.url,
    });
  }
  return groups;
}

// rank(qid): 0 = already has an AI answer, 1 = still to do, 2 = gave up after 3 tries.
function loadHuman(groups, rank) {
  const out = [];
  for (const g of Object.values(groups)) {
    g.list.sort((a, b) => rank(a.qid) - rank(b.qid) || (a.qid < b.qid ? -1 : 1)); // deterministic, keeps finished pairs
    out.push(...g.list.slice(0, g.want));
  }
  return out;
}

async function generate(model, batch) {
  const list = batch.map((h, i) => `${i + 1}. [about ${h.words} words; write as ${h.style}] ${h.prompt}`).join('\n');
  const prompt = `Answer each question below.\nRules: one paragraph per answer; plain text only; no markdown, lists, headings or links; never mention being an AI; no greeting, no sign-off; keep each answer close to its target length in words.\nReturn only JSON in this form: {"answers": ["answer 1", "answer 2", ...]} with exactly ${batch.length} answers in the same order.\n\n${list}`;
  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    signal: AbortSignal.timeout(240000),
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', 'X-Title': 'Humanly content bank' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], temperature: 0.9, reasoning: { effort: 'low', exclude: true } }),
  });
  const body = await res.text().catch(() => '');
  if (!res.ok) return { error: res.status, detail: body.slice(0, 300), reset: res.headers.get('x-ratelimit-reset') };
  let data;
  try { data = JSON.parse(body); } catch { return { error: 'bad-json' }; }
  const content = String(data.choices?.[0]?.message?.content ?? '').replace(/<think>[\s\S]*?<\/think>/g, '');
  const json = content.slice(content.indexOf('{'), content.lastIndexOf('}') + 1);
  let answers;
  try { answers = JSON.parse(json).answers; } catch { return { error: 'unparsable', detail: content.slice(0, 200) }; }
  return { model: data.model || model, answers: Array.isArray(answers) ? answers : [] };
}

async function main() {
  const [rawDir, workDir] = process.argv.slice(2);
  if (!rawDir || !workDir) throw new Error('usage: build-bank.mjs <hc3-raw-dir> <work-dir>');
  mkdirSync(workDir, { recursive: true });
  const progressFile = `${workDir}/ai-answers.jsonl`;
  const done = new Map();
  const tries = new Map();
  if (existsSync(progressFile)) {
    for (const line of readFileSync(progressFile, 'utf8').split('\n').filter(Boolean)) {
      const r = JSON.parse(line);
      if (r.ok) done.set(r.qid, r);
      tries.set(r.qid, (tries.get(r.qid) || 0) + 1);
    }
  }
  const groups = candidates(rawDir, workDir);
  const human = loadHuman(groups, (qid) => (done.has(qid) ? 0 : (tries.get(qid) || 0) < 3 ? 1 : 2));
  console.log('human texts picked:', human.length, Object.fromEntries(Object.entries(groups).map(([k, g]) => [k, Math.min(g.want, g.list.length)])));
  let todo = human.filter((h) => !done.has(h.qid) && (tries.get(h.qid) || 0) < 3);
  console.log('AI answers done:', human.length - todo.length, 'to generate:', todo.length);
  const models = [...MODELS];
  const fails = {};
  let m = 0;
  let requests = 0;
  const maxRequests = Number(process.env.MAX_REQUESTS) || Infinity; // protects the 50 free requests/day
  while (todo.length && KEY && models.length && requests < maxRequests) {
    const model = models[m++ % models.length];
    const batch = todo.slice(0, BATCH);
    requests++;
    const r = await generate(model, batch).catch((e) => ({ error: e.name || 'fetch-failed' }));
    if (r.error) {
      console.log(`model ${model}: error ${r.error} ${r.detail || ''}`);
      if (r.error === 429 && /per-day|daily/i.test(r.detail || '')) {
        console.log('daily free-model limit reached; rerun after', r.reset ? new Date(+r.reset).toISOString() : 'the reset');
        break;
      }
      if ((fails[model] = (fails[model] || 0) + 1) >= 2) models.splice(models.indexOf(model), 1); // drop a failing model
      await sleep(PAUSE_MS * (r.error === 429 ? 4 : 1));
      continue;
    }
    fails[model] = 0;
    const date = new Date().toISOString().slice(0, 10);
    batch.forEach((h, i) => {
      const text = fixSpacing(clean(r.answers[i] ?? ''));
      const n = words(text);
      const ok = n >= 35 && n <= 130 && Math.abs(n - h.words) <= Math.max(12, h.words * 0.25) && !trivial(text);
      appendFileSync(progressFile, JSON.stringify({ qid: h.qid, model: r.model, date, text, words: n, ok }) + '\n');
      if (ok) done.set(h.qid, { qid: h.qid, model: r.model, date, text });
      tries.set(h.qid, (tries.get(h.qid) || 0) + 1);
    });
    console.log(`model ${r.model}: ${batch.filter((h) => done.has(h.qid)).length}/${batch.length} ok; requests ${requests}`);
    todo = human.filter((h) => !done.has(h.qid) && (tries.get(h.qid) || 0) < 3);
    if (todo.length) await sleep(PAUSE_MS);
  }

  // Only complete pairs go into the bank; ids are hashes so they do not reveal the label.
  const bank = [];
  for (const h of human) {
    const a = done.get(h.qid);
    if (!a) continue;
    const id = (label) => hash(h.qid + label).slice(0, 10);
    const base = { qid: h.qid, question: h.question, source: h.source };
    bank.push({ id: id('human'), label: 'human', ...base, text: h.text, licence: h.licence, credit: h.credit, url: h.url, model: null, date: null });
    bank.push({ id: id('ai'), label: 'ai', ...base, text: fixSpacing(clean(a.text)), licence: 'Generated for Humanly; no third-party text', credit: null, url: null, model: a.model, date: a.date });
  }
  bank.sort((x, y) => (x.id < y.id ? -1 : 1));
  writeFileSync(new URL('../data/bank.json', import.meta.url), JSON.stringify(bank, null, 1) + '\n');
  const by = (f) => bank.reduce((o, b) => (f(b) && (o[f(b)] = (o[f(b)] || 0) + 1), o), {});
  console.log('bank items:', bank.length, 'pairs:', bank.length / 2, 'AI by model:', by((b) => b.model), 'human by source:', by((b) => b.label === 'human' && b.source));
  console.log('still missing an AI answer:', todo.length, todo.length ? '(rerun after the daily reset to finish)' : '');
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
