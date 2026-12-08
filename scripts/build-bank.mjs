// Builds data/bank.json: human answers from HC3 (raw jsonl, parsed as untrusted text) plus
// AI answers to the same questions from free OpenRouter models. Resumable: every AI answer is
// appended to <work>/ai-answers.jsonl, and a rerun skips questions that already have one.
// Usage: OPENROUTER_API_KEY=... node scripts/build-bank.mjs <hc3-raw-dir> <work-dir>
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const [rawDir, workDir] = process.argv.slice(2);
if (!rawDir || !workDir) throw new Error('usage: build-bank.mjs <hc3-raw-dir> <work-dir>');
const KEY = process.env.OPENROUTER_API_KEY;
// The two Google Gemma free models answered 429 "rate-limited upstream" on every try (9 Dec 2026).
const MODELS = ['meta/muse-ember-1.1:free', 'nvidia/nemotron-3-ultra-550b-a55b:free'];
const PER_SPLIT = { open_qa: 55, wiki_csai: 55, finance: 55, medicine: 55 };
const BATCH = 10;
const PAUSE_MS = 8000; // free models allow 20 requests/minute; stay well under it
const LICENCE = {
  open_qa: 'HC3 (CC BY-SA 4.0); source WikiQA (Microsoft, custom research licence)',
  wiki_csai: 'HC3 (CC BY-SA 4.0); source Wikipedia (CC BY-SA)',
  finance: 'HC3 (CC BY-SA 4.0); source FiQA (licence not stated by HC3)',
  medicine: 'HC3 (CC BY-SA 4.0); source Medical Dialog (licence not stated by HC3)',
};
const STYLE = {
  open_qa: 'a short factual answer, the way an encyclopedia sentence or two would put it',
  wiki_csai: 'an encyclopedia-style explanation',
  finance: 'a reply from an experienced member of a personal-finance Q&A forum',
  medicine: 'a doctor replying to a patient on an online health Q&A site',
};

const hash = (s) => createHash('sha256').update(s).digest('hex');
const words = (s) => s.split(/\s+/).filter(Boolean).length;
// Strip control characters and collapse whitespace; the raw data is untrusted text.
const clean = (s) => String(s).normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e]/g, ' ').replace(/[\u2010\u2011\u2012]/g, '-').replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/\s+/g, ' ').trim();
// Typography (curly quotes, non-breaking hyphens) is normalised on both sides so it is not a tell.
// Fix tokenizer spacing left in HC3 ("Kolb , Pauline", "Vate .A") so spacing alone does not give the answer away.
const fixSpacing = (s) => s.replace(/\s+([,.;:!?%)\]])/g, '$1').replace(/([(\[])\s+/g, '$1').replace(/ 's\b/g, "'s").replace(/([a-z0-9)])\.([A-Z][a-z])/g, '$1. $2');

// Texts a player could classify without reading: links, markdown, self-identified AI, signatures, glued words.
export function trivial(text) {
  return /https?:\/\/|www\.|[*#`|_]{1,}|^\s*[-•]\s|\bas an ai\b|\bai language model\b|\bI am an AI\b|\bI'm an AI\b|\[\d+\]/i.test(text)
    || /\bDr\.?\s+[A-Z][a-z]/.test(text) // doctor signatures
    || /[a-z]{2}[A-Z][a-z]/.test(text) // words glued together by the corpus
    || /[\u0250-\u02ff]/.test(text); // IPA pronunciation guides (Wikipedia leads)
}

// rank(qid): 0 = already has an AI answer, 1 = still to do, 2 = gave up after 3 tries.
function loadHuman(rank) {
  const out = [];
  for (const split of Object.keys(PER_SPLIT)) {
    const cands = [];
    for (const line of readFileSync(`${rawDir}/${split}.jsonl`, 'utf8').split('\n')) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (typeof row?.question !== 'string' || !Array.isArray(row.human_answers) || typeof row.human_answers[0] !== 'string') continue;
      const fullQ = clean(row.question);
      const q = split === 'medicine' ? clean(fullQ.split('?')[0]) + '?' : fullQ; // medicine: show the title only
      const text = fixSpacing(clean(row.human_answers[0]));
      const n = words(text);
      if (n < 40 || n > 120 || words(q) > 25 || trivial(text)) continue;
      cands.push({ qid: hash(split + fullQ).slice(0, 12), split, question: q, fullQuestion: fullQ, text, words: n });
    }
    cands.sort((a, b) => rank(a.qid) - rank(b.qid) || (a.qid < b.qid ? -1 : 1)); // deterministic, keeps finished pairs
    out.push(...cands.slice(0, PER_SPLIT[split]));
  }
  return out;
}

async function generate(model, batch) {
  const list = batch.map((h, i) => `${i + 1}. [about ${h.words} words; write as ${STYLE[h.split]}] ${h.fullQuestion}`).join('\n');
  const prompt = `Answer each question below.\nRules: one paragraph per answer; plain text only; no markdown, lists, headings or links; never mention being an AI; keep each answer close to its target length in words.\nReturn only JSON in this form: {"answers": ["answer 1", "answer 2", ...]} with exactly ${batch.length} answers in the same order.\n\n${list}`;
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
  const human = loadHuman((qid) => (done.has(qid) ? 0 : (tries.get(qid) || 0) < 3 ? 1 : 2));
  const counts = Object.fromEntries(Object.keys(PER_SPLIT).map((s) => [s, human.filter((h) => h.split === s).length]));
  console.log('human candidates picked:', human.length, counts);
  let todo = human.filter((h) => !done.has(h.qid) && (tries.get(h.qid) || 0) < 3);
  console.log('AI answers done:', done.size, 'to generate:', todo.length);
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
      const ok = n >= 40 && n <= 120 && Math.abs(n - h.words) <= Math.max(12, h.words * 0.25) && !trivial(text);
      appendFileSync(progressFile, JSON.stringify({ qid: h.qid, model: r.model, date, text, words: n, ok }) + '\n');
      if (ok) done.set(h.qid, { qid: h.qid, model: r.model, date, text });
      tries.set(h.qid, (tries.get(h.qid) || 0) + 1);
    });
    console.log(`model ${r.model}: ${batch.filter((h) => done.has(h.qid)).length}/${batch.length} ok; total ${done.size}`);
    todo = human.filter((h) => !done.has(h.qid) && (tries.get(h.qid) || 0) < 3);
    if (todo.length) await sleep(PAUSE_MS);
  }

  // Only complete pairs go into the bank; ids are hashes so they do not reveal the label.
  const bank = [];
  for (const h of human) {
    const a = done.get(h.qid);
    if (!a) continue;
    const id = (label) => hash(h.qid + label).slice(0, 10);
    bank.push({ id: id('human'), qid: h.qid, label: 'human', question: h.question, text: h.text, source: `hc3/${h.split}`, licence: LICENCE[h.split], model: null, date: null });
    bank.push({ id: id('ai'), qid: h.qid, label: 'ai', question: h.question, text: fixSpacing(clean(a.text)), source: `hc3/${h.split}`, licence: 'Generated for Humanly; no third-party text', model: a.model, date: a.date });
  }
  bank.sort((x, y) => (x.id < y.id ? -1 : 1));
  writeFileSync(new URL('../data/bank.json', import.meta.url), JSON.stringify(bank, null, 1) + '\n');
  const byModel = {};
  for (const b of bank) if (b.model) byModel[b.model] = (byModel[b.model] || 0) + 1;
  console.log('bank items:', bank.length, 'pairs:', bank.length / 2, 'AI by model:', byModel);
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
