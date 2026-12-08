// Starts the local stand-ins and loads the API function, so tests call it like Netlify would.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startLocal } from '../dev/local.mjs';

export async function setup() {
  const local = await startLocal({ dir: mkdtempSync(join(tmpdir(), 'humanly-blobs-')) });
  const { default: api } = await import('../netlify/functions/api.mjs');
  const call = async (method, path, body, token) => {
    const headers = { 'content-type': 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await api(new Request(`http://localhost/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }));
    return { status: res.status, body: await res.json() };
  };
  const login = async (name) => (await call('POST', '/login', { accessToken: `mock-token:${name}` })).body.token;
  return { ...local, call, login };
}

export const TEXT = 'Last spring I planted tomatoes on the balcony, forgot to water them for a week, and somehow they still gave us more fruit than we could eat.';
