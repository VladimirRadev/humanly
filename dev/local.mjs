// Local stand-ins for the hosted services (development and tests only, never deployed):
// a filesystem Netlify Blobs server, the fake Pi Platform API and, when no OpenRouter key is
// set, a fake moderation model that allows everything except texts containing "BLOCKME".
import { BlobsServer } from '@netlify/blobs/server';
import { mkdirSync } from 'node:fs';
import { createFakePi, fetchVia } from './fake-pi.mjs';

export async function startLocal({ dir }) {
  mkdirSync(dir, { recursive: true });
  const token = 'local';
  const blobs = new BlobsServer({ directory: dir, token, port: 0 });
  const { port } = await blobs.start();
  const url = `http://localhost:${port}`;
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify({ siteID: 'local', token, edgeURL: url, uncachedEdgeURL: url })).toString('base64');
  process.env.PI_API_KEY ||= 'local-pi-key';
  process.env.SESSION_SECRET ||= 'local-session-secret-not-for-production';

  const fake = createFakePi({ apiKey: process.env.PI_API_KEY });
  const state = { moderationDown: false };
  const realFetch = globalThis.fetch;
  const fakeModel = !process.env.OPENROUTER_API_KEY;
  if (fakeModel) process.env.OPENROUTER_API_KEY = 'fake';
  globalThis.fetch = fetchVia(fake, async (url, init) => {
    if (fakeModel && String(url).startsWith('https://openrouter.ai/')) {
      if (state.moderationDown) return new Response('{"error":"down"}', { status: 503 });
      const verdict = String(init?.body).includes('BLOCKME') ? 'BLOCK' : 'ALLOW';
      return new Response(JSON.stringify({ choices: [{ message: { content: verdict } }] }), { status: 200 });
    }
    return realFetch(url, init);
  });
  return { fake, state, stop: () => blobs.stop() };
}
