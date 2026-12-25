import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { serve } from '../src/server/main.ts';
import { launcherKey } from '../src/server/auth.ts';
import { clock } from '../src/server/db.ts';
import { db } from '../src/server/ctx.ts';
import { tick } from '../src/server/engine/worker.ts';

export type Api = (method: string, url: string, body?: unknown, headers?: Record<string, string>) => Promise<{ status: number; body: any; headers: Record<string, any> }>;
export interface Env { api: Api; cookie(): Promise<string>; as(token: string): Api; raw: Awaited<ReturnType<typeof serve>>; dir: string; host: string; stop(): Promise<void> }

export async function boot(): Promise<Env> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leadxone-test-'));
  const raw = await serve({ dataDir: dir, port: 0, keychain: false, dev: false }, { engine: false });
  const host = `127.0.0.1:${raw.config.port}`;
  const make = (auth: Record<string, string>): Api => async (method, url, body, headers = {}) => {
    const r = await raw.app.inject({ method: method as any, url: url.startsWith('/') && !/^\/(public|hooks|oauth)/.test(url) ? `/api${url}` : url, headers: { host, ...auth, ...headers }, ...(body === undefined ? {} : { payload: body as any }) });
    let b: any = r.body; try { b = JSON.parse(r.body); } catch { /* not JSON */ }
    return { status: r.statusCode, body: b, headers: r.headers };
  };
  const anon = make({});
  const login = async () => { const { body } = await anon('POST', '/auth/code', { key: launcherKey() }); const s = await anon('POST', '/auth/session', { code: body.code }); return String(s.headers['set-cookie']).split(';')[0]; };
  let cookie = await login();
  // Tests move the clock by months, which ends a session as it should. The person then signs in again.
  const api: Api = async (...a) => { const r = await make({ cookie })(...a); if (r.status !== 401) return r; cookie = await login(); return make({ cookie })(...a); };
  return { api, cookie: async () => { await api('GET', '/me'); return cookie; }, as: (t) => make(t ? { authorization: `Bearer ${t}` } : {}), raw, dir, host, stop: async () => { await raw.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}
/** Moves the clock and runs the real engine loop until it settles. */
export function time() {
  const real = Date.now;
  let offset = 0;
  clock.now = () => real() + offset;
  return {
    async advance(ms: number, stepMs = 60_000) { for (let t = 0; t < ms; t += stepMs) { offset += Math.min(stepMs, ms - t); await run(3); } },
    jump(ms: number) { offset += ms; }, set(at: string) { offset = Date.parse(at) - real(); }, reset() { offset = 0; clock.now = real; },
  };
}
export async function run(ticks = 10) { for (let i = 0; i < ticks; i++) { tick(); await new Promise((r) => setTimeout(r, 4)); } }
export async function workspace(env: Env, o: object = {}) {
  const w = (await env.api('POST', '/workspaces', { name: 'Acme', profile: { address: '1 Main Street, Springfield', timezone: 'UTC', currency: 'USD' }, ...o })).body;
  await env.api('PATCH', `/w/${w.id}`, { limits: { window: null } });
  const a = (await env.api('POST', `/w/${w.id}/email-accounts`, { provider: 'sandbox', name: 'Sandbox', from_email: 'me@acme.test', min_gap_seconds: 1 })).body;
  return { ws: w.id as string, account: a.id as string, w };
}
export { db, clock };
