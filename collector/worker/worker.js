/**
 * Leadxone public collector for Cloudflare Workers with a D1 database.
 * The same protocol as collector/php: see INTEGRATION_GUIDE.md.
 */
const VERSION = '1.0', MAX_BODY = 65536, MAX_QUEUE = 50000, KEEP_DAYS = 30;
class Refuse extends Error { constructor(status, message) { super(message); this.status = status; } }
const enc = new TextEncoder(), now = () => Math.floor(Date.now() / 1000);
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
const hmac = async (key, text) => hex(await crypto.subtle.sign('HMAC', await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']), enc.encode(text)));
const same = (a, b) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const BASE = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store' };
const json = (d, status = 200, h = {}) => new Response(JSON.stringify(d), { status, headers: { ...BASE, 'content-type': 'application/json', ...h } });
const page = (title, html, status = 200) => new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title><body style="font:17px/1.5 system-ui,sans-serif;max-width:520px;margin:15vh auto;padding:0 24px;color:#1c2430"><h1 style="font-size:28px">${esc(title)}</h1>${html}</body></html>`, { status, headers: { ...BASE, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" } });

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS lx_queue (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, type TEXT NOT NULL, rkey TEXT NOT NULL, payload TEXT NOT NULL, at TEXT NOT NULL, created INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS lx_nonce (nonce TEXT PRIMARY KEY, created INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS lx_rate (k TEXT PRIMARY KEY, n INTEGER NOT NULL, created INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS lx_state (k TEXT PRIMARY KEY, v TEXT NOT NULL)',
];
let ready = null;
async function handle(req, env) {
  const key = env.LEADXONE_KEY ?? '';
  if (key.length < 32) throw new Refuse(503, 'The collector is not set up yet. Add the key with: npx wrangler secret put LEADXONE_KEY');
  const q = (sql, ...a) => env.DB.prepare(sql).bind(...a);
  await (ready ??= env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s))).catch((e) => { ready = null; throw e; }));
  const url = new URL(req.url), p = url.searchParams, a = p.get('a') ?? '', post = req.method === 'POST';
  const body = async () => {
    if (Number(req.headers.get('content-length') ?? 0) > MAX_BODY) throw new Refuse(413, 'This is too large.');
    const t = await req.text();
    if (enc.encode(t).length > MAX_BODY) throw new Refuse(413, 'This is too large.');
    return t;
  };
  const limit = async (bucket, max) => { const r = await q('INSERT INTO lx_rate VALUES(?,1,?) ON CONFLICT(k) DO UPDATE SET n=n+1 RETURNING n', `${bucket}:${Math.floor(now() / 60)}`, now()).first(); if (r.n > max) throw new Refuse(429, 'Too many requests. Please try again in a minute.'); };
  const push = async (type, rkey, payload) => {
    if ((await q('SELECT COUNT(*) n FROM lx_queue').first()).n >= MAX_QUEUE) throw new Refuse(503, 'This cannot be received at the moment. Please try again later.');
    await q('INSERT INTO lx_queue(id,type,rkey,payload,at,created) VALUES(?,?,?,?,?,?)', hex(crypto.getRandomValues(new Uint8Array(16))), type, rkey, JSON.stringify(payload), new Date().toISOString(), now()).run();
  };
  const once = async (type, t) => { if (!(await q('SELECT 1 x FROM lx_queue WHERE type=? AND rkey=?', type, t).first())) await push(type, t, {}); };
  const registry = async () => { const r = await q("SELECT v FROM lx_state WHERE k='registry'").first(); return r ? JSON.parse(r.v) : { forms: [], hooks: [] }; };
  const verified = async () => {
    if (!post) throw new Refuse(405, 'Use POST.');
    const b = await body(), time = req.headers.get('x-lx-time') ?? '', nonce = req.headers.get('x-lx-nonce') ?? '', sign = req.headers.get('x-lx-sign') ?? '';
    if (!/^\d+$/.test(time) || Math.abs(now() - Number(time)) > 300) throw new Refuse(401, 'The clock of your computer is wrong by more than 5 minutes.');
    if (!/^[a-f0-9]{16,64}$/.test(nonce)) throw new Refuse(401, 'The request is not signed.');
    if (!same(await hmac(key, `${a}\n${time}\n${nonce}\n${b}`), sign)) throw new Refuse(401, 'The key of this collector does not match Leadxone.');
    if (!(await q('INSERT INTO lx_nonce VALUES(?,?) ON CONFLICT DO NOTHING RETURNING nonce', nonce, now()).first())) throw new Refuse(401, 'This request was already used.');
    return JSON.parse(b);
  };
  const link = async () => { const t = p.get('t') ?? '', u = p.get('u') ?? ''; if (!/^[a-f0-9]{32}$/.test(t) || !same((await hmac(key, `${a}|${t}|${u}`)).slice(0, 32), p.get('s') ?? '')) throw new Refuse(404, 'This link is not valid.'); return [t, u]; };
  if (Math.random() < 0.02) await env.DB.batch([q('DELETE FROM lx_nonce WHERE created<?', now() - 900), q('DELETE FROM lx_rate WHERE created<?', now() - 7200), q('DELETE FROM lx_queue WHERE created<?', now() - KEEP_DAYS * 86400)]);

  switch (a) {
    case 'submit': {
      const origin = req.headers.get('origin') ?? '', cors = { vary: 'Origin', 'access-control-allow-origin': origin || '*', 'access-control-allow-headers': 'content-type' };
      try {
        if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
        if (!post) throw new Refuse(405, 'Use POST.');
        const form = (await registry()).forms.find((f) => f.key === p.get('f'));
        if (!form) throw new Refuse(404, 'This form is not active.');
        if (origin && origin !== 'null' && form.origins?.length && !form.origins.includes(origin)) throw new Refuse(403, 'This form does not accept submissions from this website.');
        const who = (await hmac(key, new Date().toISOString().slice(0, 10) + (req.headers.get('cf-connecting-ip') ?? ''))).slice(0, 24);
        await limit(`f:${who}`, 10); await limit('f:all', 600);
        const raw = await body(), plain = (req.headers.get('content-type') ?? '').startsWith('application/x-www-form-urlencoded');
        let i; try { i = plain ? { data: Object.fromEntries(new URLSearchParams(raw)) } : JSON.parse(raw); } catch { i = null; }
        if (!i || typeof i.data !== 'object' || !i.data) throw new Refuse(400, 'The submission could not be read.');
        const flat = (o, max, len) => Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v)).slice(0, max).map(([k, v]) => [k.slice(0, 80), String(v).slice(0, len)]));
        const data = flat(i.data, 60, 5000);
        if (!Object.keys(data).length) throw new Refuse(400, 'The submission is empty.');
        await push('form', form.key, { data, attribution: flat(i.attribution, 20, 500), ip: who, ...(Number.isFinite(i.elapsed) ? { elapsed: Math.round(i.elapsed) } : {}) });
        if (!plain) return json({ ok: true }, 200, cors);
        return form.redirect ? new Response(null, { status: 303, headers: { ...BASE, location: form.redirect } }) : page('Thank you', `<p>${esc(form.success || 'We will be in touch soon.')}</p>`);
      } catch (e) { if (e instanceof Refuse) return json({ ok: false, error: e.message }, e.status, cors); throw e; }
    }
    case 'hook': {
      if (!post) throw new Refuse(405, 'Use POST.');
      const k = p.get('k') ?? '';
      if (!(await registry()).hooks.includes(k)) throw new Refuse(404, 'This webhook does not exist.');
      await limit(`h:${k}`, 300);
      const raw = await body(); let b;
      try { b = JSON.parse(raw); } catch { b = (req.headers.get('content-type') ?? '').startsWith('application/x-www-form-urlencoded') ? Object.fromEntries(new URLSearchParams(raw)) : { text: raw }; }
      await push('hook', k, { body: b });
      return json({ ok: true });
    }
    case 'u': {
      const [t] = await link();
      if (post) { await once('unsubscribe', t); return page('You are unsubscribed', '<p>You will not receive any more of these emails.</p>'); }
      return page('Unsubscribe?', '<p>You will not receive any more marketing email from this sender.</p><form method="post"><button style="font:inherit;font-weight:600;padding:10px 20px;border:0;border-radius:6px;background:#1c2430;color:#fff;cursor:pointer">Unsubscribe</button></form>');
    }
    case 'o': { const [t] = await link(); await once('open', t); return new Response(Uint8Array.from(atob('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'), (c) => c.charCodeAt(0)), { headers: { ...BASE, 'content-type': 'image/gif' } }); }
    case 'c': { const [t, u] = await link(); if (!/^https?:\/\//i.test(u)) throw new Refuse(404, 'This link is not valid.'); await once('click', t); return new Response(null, { status: 302, headers: { ...BASE, location: u } }); }
    case 'ping': await verified(); return json({ ok: true, version: VERSION, queued: (await q('SELECT COUNT(*) n FROM lx_queue').first()).n });
    case 'config': { const b = await verified(); await q("INSERT INTO lx_state VALUES('registry',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", JSON.stringify({ forms: b.forms ?? [], hooks: b.hooks ?? [] })).run(); return json({ ok: true }); }
    case 'pull': {
      const b = await verified(), n = Math.min(200, Math.max(1, Number(b.limit) || 100));
      const { results } = await q('SELECT id,type,rkey,payload,at FROM lx_queue ORDER BY seq LIMIT ?', n + 1).all();
      return json({ ok: true, items: results.slice(0, n).map((r) => ({ id: r.id, type: r.type, key: r.rkey, payload: JSON.parse(r.payload), at: r.at })), more: results.length > n });
    }
    case 'ack': { const ids = ((await verified()).ids ?? []).slice(0, 500); if (ids.length) await env.DB.batch(ids.map((x) => q('DELETE FROM lx_queue WHERE id=?', String(x)))); return json({ ok: true }); }
    default: return json({ ok: false, error: 'Leadxone collector' }, 404);
  }
}
export default {
  async fetch(req, env) {
    try { return await handle(req, env); } catch (e) {
      const known = e instanceof Refuse, a = new URL(req.url).searchParams.get('a');
      if (!known) console.error(e);
      const m = known ? e.message : 'The collector has an internal problem. See the Worker log.', s = known ? e.status : 500;
      return ['u', 'o', 'c'].includes(a) ? page('This did not work', `<p>${esc(m)}</p>`, s) : json({ ok: false, error: m }, s);
    }
  },
};
