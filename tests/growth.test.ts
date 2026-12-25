import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, db, run, time, workspace, type Env } from './helper.ts';
// @ts-ignore plain JavaScript
import worker from '../collector/worker/worker.js';
import { syncCollector } from '../src/server/services/collector.ts';
import { saveMeta, finishMetaLogin } from '../src/server/services/ads.ts';

let env: Env;
const t = time(), you = { type: 'user' as const, name: 'You' };
beforeAll(async () => { env = await boot(); });
afterAll(async () => { t.reset(); await env.stop(); });
const free = () => new Promise<number>((r) => { const s = http.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => r(p)); }); });

/** D1 as far as the worker uses it, on SQLite. */
function fakeD1() {
  const d = new DatabaseSync(':memory:');
  const prep = (sql: string, args: any[] = []) => ({ bind: (...a: any[]) => prep(sql, a), first: async () => d.prepare(sql).get(...args) ?? null, all: async () => ({ results: d.prepare(sql).all(...args) }), run: async () => d.prepare(sql).run(...args) });
  return { prepare: (s: string) => prep(s), batch: async (l: any[]) => { for (const x of l) await x.run(); } };
}
async function startPhp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-php-')), port = await free();
  fs.copyFileSync('collector/php/index.php', path.join(dir, 'index.php'));
  const child: ChildProcess = spawn('php', ['-S', `127.0.0.1:${port}`, '-t', dir], { stdio: 'ignore' });
  const url = `http://127.0.0.1:${port}/index.php`;
  for (let i = 0; i < 50; i++) { if (await fetch(url).then(() => true, () => false)) break; await new Promise((r) => setTimeout(r, 60)); }
  return { url, key: (k: string) => fs.writeFileSync(path.join(dir, 'config.php'), `<?php return ['key'=>'${k}'];`), stop: () => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); } };
}
async function startWorker() {
  const e: any = { DB: fakeD1(), LEADXONE_KEY: '' }, port = await free();
  const s = http.createServer(async (q, r) => {
    const chunks: Buffer[] = []; for await (const c of q) chunks.push(c as Buffer);
    const res = await worker.fetch(new Request(`http://127.0.0.1:${port}${q.url}`, { method: q.method, headers: q.headers as any, body: chunks.length ? Buffer.concat(chunks) : undefined }), e);
    r.writeHead(res.status, Object.fromEntries(res.headers)); r.end(Buffer.from(await res.arrayBuffer()));
  }).listen(port, '127.0.0.1');
  return { url: `http://127.0.0.1:${port}/`, key: (k: string) => { e.LEADXONE_KEY = k; }, stop: () => s.close() };
}
for (const [name, start] of [['PHP', startPhp], ['Cloudflare Worker', startWorker]] as const) describe(`collector: ${name}`, () => {
  it('queues submissions, hands them over once and refuses everyone else', async () => {
    const c = await start();
    try {
      const { ws, account } = await workspace(env);
      const post = (url: string, body?: string, h: Record<string, string> = {}) => fetch(url, { method: 'POST', body, headers: h, redirect: 'manual' });
      expect((await post(`${c.url}?a=submit&f=x`, '{}')).status).toBe(503);
      await env.api('PUT', `/w/${ws}/collector`, { url: c.url });
      expect((await env.api('PUT', `/w/${ws}/collector`, { url: 'http://shop.example/c.php' })).status).toBe(400);
      const { key } = (await env.api('POST', `/w/${ws}/collector/key`, {})).body;
      c.key('0'.repeat(64));
      expect((await env.api('POST', `/w/${ws}/collector/test`)).body).toMatchObject({ ok: false, message: expect.stringMatching(/key/) });
      c.key(key);
      const f = (await env.api('POST', `/w/${ws}/forms`, { name: 'Site', fields: [{ key: 'full_name', label: 'Name', type: 'text' }, { key: 'email', label: 'Email', type: 'email', required: true }], settings: { origins: ['https://site.example'] } })).body;
      const h = (await env.api('POST', `/w/${ws}/webhooks`, { name: 'Shop' })).body;
      expect((await env.api('POST', `/w/${ws}/collector/test`)).body).toMatchObject({ ok: true });
      const endpoint = (await env.api('GET', `/w/${ws}/forms/${f.id}`)).body.public_endpoint as string;
      const send = (email: string, origin = 'https://site.example') => post(endpoint, JSON.stringify({ data: { full_name: 'Zoë "Q" <b>', email }, attribution: { utm_source: 'ads' }, elapsed: 8000 }), { 'content-type': 'text/plain', origin });
      const ok = await send('zoe@x.test');
      expect(ok.status).toBe(200); expect(ok.headers.get('access-control-allow-origin')).toBe('https://site.example');
      expect((await send('evil@x.test', 'https://evil.example')).status).toBe(403);
      expect((await post(endpoint.replace(f.key, 'nope'), '{"data":{"a":1}}')).status).toBe(404);
      expect((await post(endpoint, 'x'.repeat(70_000))).status).toBe(413);
      expect((await post(endpoint, 'email=plain%40x.test&full_name=Plain', { 'content-type': 'application/x-www-form-urlencoded' })).headers.get('content-type')).toContain('text/html');
      expect((await post((await env.api('GET', `/w/${ws}/webhooks`)).body[0].public_url, '{"order":1}', { 'content-type': 'application/json' })).status).toBe(200);
      for (const a of ['ping', 'pull', 'ack', 'config']) expect([a, (await post(`${c.url}?a=${a}`, '{}')).status]).toEqual([a, 401]);
      const int = db.get("SELECT id FROM integrations WHERE workspace_id=? AND provider='collector'", ws)!;
      expect(await syncCollector(int.id)).toBe(3);
      expect(await syncCollector(int.id)).toBe(0);
      const rows = (await env.api('GET', `/w/${ws}/contacts?sort=created_at&dir=asc`)).body.rows;
      expect(rows.map((r: any) => r.email).sort()).toEqual(['plain@x.test', 'zoe@x.test']);
      expect(rows.find((r: any) => r.email === 'zoe@x.test').first_name).toBe('Zoë');
      expect(db.get('SELECT last_at FROM webhooks WHERE id=?', h.id)!.last_at).toBeTruthy();

      // An email now carries signed links, and unsubscribing works while this computer is off.
      await env.api('POST', `/w/${ws}/contacts`, { email: 'sub@x.test', tags: ['all'] });
      await env.api('PATCH', `/w/${ws}`, { settings: { tracking: { opens: true, clicks: true } } });
      const k = (await env.api('POST', `/w/${ws}/campaigns`, { name: 'C', account_id: account, audience: { tag: 'all' }, steps: [{ subject: 's', html: '<p><a href="https://dest.example/a?b=1&amp;c=2">go</a></p>', delay_hours: 0 }] })).body;
      const p = (await env.api('GET', `/w/${ws}/campaigns/${k.id}/preflight`)).body; await env.api('POST', `/w/${ws}/campaigns/${k.id}/approve`, { hash: p.hash }); await run(10);
      const html = (db.get("SELECT html FROM messages WHERE workspace_id=? AND status='sent'", ws)!.html as string).replace(/&amp;/g, '&'), link = (a: string) => html.match(new RegExp(`${c.url.replace(/[?.]/g, '\\$&')}\\?a=${a}[^"]+`))![0];
      const click = await fetch(link('c'), { redirect: 'manual' });
      expect([click.status, click.headers.get('location')]).toEqual([302, 'https://dest.example/a?b=1&c=2']);
      expect((await fetch(link('c').replace('dest.example', 'evil.example'), { redirect: 'manual' })).status).toBe(404);
      expect((await fetch(link('o'))).headers.get('content-type')).toBe('image/gif');
      expect(await (await fetch(link('u'))).text()).toContain('Unsubscribe?');
      await syncCollector(int.id);
      expect((await env.api('GET', `/w/${ws}/suppressions`)).body.total).toBe(0);
      expect((await post(link('u'), 'List-Unsubscribe=One-Click', { 'content-type': 'application/x-www-form-urlencoded' })).status).toBe(200);
      await syncCollector(int.id);
      expect((await env.api('GET', `/w/${ws}/suppressions`)).body.rows[0]).toMatchObject({ value: 'sub@x.test', reason: 'unsubscribe' });
      expect(db.get("SELECT opened_at IS NOT NULL o, clicked_at IS NOT NULL c FROM messages WHERE workspace_id=? AND status='sent'", ws)).toEqual({ o: 1, c: 1 });
      let limited = 0; for (let i = 0; i < 14; i++) if ((await send(`n${i}@x.test`)).status === 429) limited++;
      expect(limited).toBeGreaterThan(0);
    } finally { c.stop(); }
  });
});

describe('Meta', () => {
  const calls: { method: string; path: string; p: Record<string, string> }[] = [];
  let srv: http.Server, base: string, fail: ((path: string) => [number, object] | 'hang' | null) | null = null;
  beforeAll(async () => {
    srv = http.createServer(async (q, r) => {
      let b = ''; for await (const c of q) b += c;
      const u = new URL(q.url!, 'http://x'), pth = u.pathname.replace(/^\/v\d+\.\d\//, ''), p = Object.fromEntries([...u.searchParams, ...new URLSearchParams(b)]);
      calls.push({ method: q.method!, path: pth, p });
      const out = (o: object, s = 200) => { r.writeHead(s, { 'content-type': 'application/json' }); r.end(JSON.stringify(o)); };
      const f = fail?.(pth); if (f === 'hang') { r.destroy(); return; } if (f) return out(f[1], f[0]);
      if (q.method === 'POST') return out(/\/(campaigns|adsets|adcreatives|ads)$/.test(pth) ? { id: String(1000 + calls.length) } : { success: true });
      const t0 = new Date(Date.now() - 36e5).toISOString().replace('Z', '+0000');
      out(({ me: { id: '1', name: 'Tester' }, 'me/permissions': { data: ['ads_read', 'ads_management', 'leads_retrieval', 'pages_show_list', 'pages_read_engagement', 'pages_manage_ads'].map((permission) => ({ permission, status: 'granted' })) },
        'me/adaccounts': { data: [{ id: 'act_5', name: 'Acct', currency: 'USD' }] }, 'me/accounts': { data: [{ id: '77', name: 'Page' }] }, 'act_5/campaigns': { data: [{ id: '900', name: 'Old', objective: 'OUTCOME_LEADS', status: 'ACTIVE', effective_status: 'ACTIVE', daily_budget: '1500' }] },
        'act_5/insights': { data: [{ campaign_id: '900', date_start: new Date().toISOString().slice(0, 10), spend: '20.00', impressions: '1000', clicks: '30', actions: [{ action_type: 'lead', value: '2' }], account_currency: 'USD' }] },
        '77': { access_token: 'page-token' }, '77/leadgen_forms': { data: [{ id: '300', name: 'Enquiry', status: 'ACTIVE' }] },
        '300/leads': { data: [{ id: 'L1', created_time: t0, campaign_id: '900', campaign_name: 'Old', field_data: [{ name: 'email', values: ['meta1@x.test'] }, { name: 'full_name', values: ['Meta One'] }, { name: 'budget?', values: ['50k'] }] }, { id: 'L2', created_time: t0, field_data: [{ name: 'email', values: ['not valid'] }] }] } } as any)[pth] ?? { data: [] });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r())); base = `http://127.0.0.1:${(srv.address() as any).port}`;
  });
  afterAll(() => { srv.close(); });
  const connect = async () => {
    const { ws } = await workspace(env);
    saveMeta(ws, { token: 'tok-secret-123', appSecret: 'app-secret', appId: '42', adAccountId: 'act_5', pageId: '77', apiBase: base }, you);
    const d = (await env.api('POST', `/w/${ws}/meta/diagnose`)).body;
    return { ws, d };
  };
  it('diagnoses, then syncs campaigns, results and leads without duplicates', async () => {
    const { ws, d } = await connect();
    expect(d.ok).toBe(true); expect(d.checks.find((c: any) => c.name === 'Permission business_management')).toMatchObject({ ok: false, fix: expect.stringContaining('App Review') });
    expect(calls.every((c) => !('access_token' in c.p) && c.p.appsecret_proof)).toBe(true);
    expect((await env.api('POST', `/w/${ws}/meta/sync`)).body).toEqual({ leads: 2 });
    expect((await env.api('POST', `/w/${ws}/meta/sync`)).body).toEqual({ leads: 0 });
    const rows = (await env.api('GET', `/w/${ws}/contacts?source=meta_lead`)).body.rows;
    expect(rows).toHaveLength(2); expect(rows.find((r: any) => r.email === 'meta1@x.test')).toMatchObject({ first_name: 'Meta', custom: { budget: '50k' } });
    const now = Date.now(), a = (await env.api('GET', `/w/${ws}/analytics?from=${new Date(now - 864e5 * 2).toISOString()}&to=${new Date(now + 864e5).toISOString()}`)).body, m = Object.fromEntries(a.metrics.map((x: any) => [x.key, x]));
    expect(m.ad_spend).toMatchObject({ value: 20, basis: 'measured' }); expect(m.cpl).toMatchObject({ value: 10 });
    expect(JSON.stringify((await env.api('GET', `/w/${ws}/integrations`)).body)).not.toContain('secret');
  });
  it('creates everything paused, spends only after a second approval and respects limits', async () => {
    const { ws } = await connect();
    const { token } = (await env.api('POST', '/tokens', { name: 'A', scopes: ['read', 'draft', 'execute', 'leads'], workspaces: null })).body, agent = env.as(token);
    const ad = (await agent('POST', `/w/${ws}/ads`, { name: 'New', objective: 'OUTCOME_LEADS', dailyBudget: 12.5, audience: { countries: ['US'] }, creative: { primaryText: 'Hello', headline: 'Hi', link: 'https://acme.example/', leadFormId: '300' } })).body;
    const pre = async () => (await env.api('GET', `/w/${ws}/ads/${ad.id}`)).body.preflight;
    const p = await pre(); expect(p.issues.filter((x: any) => x.level === 'error')).toEqual([]);
    for (const a of ['publish', 'activate', 'budget']) expect((await agent('POST', `/w/${ws}/ads/${ad.id}/${a}`, { hash: p.hash, dailyBudget: 5 })).status).toBe(403);
    expect((await env.api('POST', `/w/${ws}/ads/${ad.id}/publish`, { hash: 'stale' })).status).toBe(409);
    calls.length = 0;
    fail = (x) => (x.endsWith('/adcreatives') ? [400, { error: { code: 100, message: 'Bad image' } }] : null);
    expect((await env.api('POST', `/w/${ws}/ads/${ad.id}/publish`, { hash: p.hash })).body.error).toContain('Bad image');
    fail = null;
    expect((await env.api('POST', `/w/${ws}/ads/${ad.id}/publish`, { hash: (await pre()).hash })).body.status).toBe('paused');
    const posts = calls.filter((c) => c.method === 'POST');
    // The failed attempt continues: one campaign and one ad set, not two.
    expect(posts.map((c) => c.path.split('/')[1])).toEqual(['campaigns', 'adsets', 'adcreatives', 'adcreatives', 'ads']);
    expect(posts.filter((c) => c.p.status).every((c) => c.p.status === 'PAUSED')).toBe(true);
    expect(posts[1].p).toMatchObject({ daily_budget: '1250', optimization_goal: 'LEAD_GENERATION' }); expect(posts[0].p.is_adset_budget_sharing_enabled).toBe('false');
    const max = db.get('SELECT limits FROM workspaces WHERE id=?', ws)!.limits.maxAdDailyBudget;
    expect((await env.api('POST', `/w/${ws}/ads/${ad.id}/budget`, { dailyBudget: max + 1 })).status).toBe(400);
    calls.length = 0;
    expect((await env.api('POST', `/w/${ws}/ads/${ad.id}/activate`)).body.status).toBe('active');
    expect(calls.map((c) => c.p.status)).toEqual(['ACTIVE', 'ACTIVE', 'ACTIVE']);
    expect((await agent('POST', `/w/${ws}/ads/${ad.id}/pause`)).body.status).toBe('paused');
  });
  it('does not create a second campaign when the answer was lost', async () => {
    const { ws } = await connect();
    const ad = (await env.api('POST', `/w/${ws}/ads`, { name: 'Lost', dailyBudget: 5, audience: { countries: ['US'] }, creative: { primaryText: 'x', link: 'https://a.example/' } })).body;
    const hash = async () => (await env.api('GET', `/w/${ws}/ads/${ad.id}`)).body.preflight.hash;
    fail = (x) => (x.endsWith('/campaigns') ? 'hang' : null);
    await env.api('POST', `/w/${ws}/ads/${ad.id}/publish`, { hash: await hash() }); fail = null; calls.length = 0;
    expect((await env.api('POST', `/w/${ws}/ads/${ad.id}/publish`, { hash: await hash() })).body.error).toContain('Check Ads Manager');
    expect(calls).toHaveLength(0);
    const copy = (await env.api('POST', `/w/${ws}/ads/${ad.id}/duplicate`)).body;
    expect(copy.status).toBe('draft'); expect(copy.spec.remote).toBeUndefined();
  });
  it('accepts an OAuth answer only with the state it issued', async () => {
    const { ws } = await connect();
    const u = new URL((await env.api('POST', `/w/${ws}/meta/login`)).body.url);
    expect(u.hostname).toBe('www.facebook.com'); expect(u.searchParams.get('redirect_uri')).toMatch(/^http:\/\/localhost:\d+\/oauth\/callback$/);
    const host = env.host.replace('127.0.0.1', 'localhost');
    expect((await env.as('')('GET', '/oauth/callback?state=meta.forged&code=x', undefined, { host })).status).toBe(400);
    await expect(finishMetaLogin('meta.forged', 'x', you)).rejects.toThrow('expired');
  });
});
describe('mail sign-in', () => {
  it('uses PKCE and a single-use state', async () => {
    const { ws } = await workspace(env);
    const a = (await env.api('POST', `/w/${ws}/email-accounts`, { provider: 'gmail', name: 'G', from_email: 'me@acme.test', config: { clientId: 'cid' }, secrets: { client_secret: 'cs' } })).body;
    const u = new URL((await env.api('POST', `/w/${ws}/email-accounts/${a.id}/oauth`)).body.url);
    expect(u.searchParams.get('code_challenge_method')).toBe('S256'); expect(u.searchParams.get('state')).toMatch(/^mail\./);
    const bad = await env.as('')('GET', `/oauth/callback?state=mail.x&code=<script>`);
    expect(bad.status).toBe(400); expect(bad.body).not.toContain('<script>');
  });
});
