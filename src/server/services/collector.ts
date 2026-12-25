import { createHmac, randomBytes } from 'node:crypto';
import { db, vault, owned, audit, bad, activity, SYSTEM, type Actor } from '../ctx.ts';
import { iso, newId, type Row } from '../db.ts';
import { acceptSubmission } from './forms.ts';
import { suppress } from './contacts.ts';
import { trackEvent } from './email.ts';
import { receiveWebhook } from './webhooks.ts';

const PROVIDER = 'collector';
export const getIntegration = (ws: string, provider: string) => db.get('SELECT * FROM integrations WHERE workspace_id=? AND provider=?', ws, provider);
export function publicIntegration(i: Row | undefined) { if (!i) return null; const { secret_id, ...r } = i; return { ...r, has_credentials: !!secret_id }; }
const sign = (secret: string, text: string) => createHmac('sha256', secret).update(text).digest('hex');

export function saveCollector(ws: string, url: string, actor: Actor) {
  let u: URL;
  try { u = new URL(url); } catch { throw bad('Enter the full address of the collector, starting with https://'); }
  const local = ['localhost', '127.0.0.1'].includes(u.hostname);
  if (u.protocol !== 'https:' && !local) throw bad('The collector must use https, because it carries personal data.');
  if (u.username || u.password) throw bad('Do not put a password in the address.');
  u.search = ''; u.hash = '';
  const cur = getIntegration(ws, PROVIDER);
  if (cur) db.update('integrations', cur.id, { config: { url: u.href }, status: 'untested' });
  else db.insert('integrations', { id: newId('int'), workspace_id: ws, provider: PROVIDER, name: 'Public collector', config: { url: u.href }, secret_id: vault.put(ws, { key: randomBytes(32).toString('hex') }), created_at: iso() });
  audit(ws, actor, 'collector.saved', 'integration', undefined, { url: u.href });
  return publicIntegration(getIntegration(ws, PROVIDER));
}
/** Shown once to the person installing the collector. Human scope only. */
export function collectorKey(ws: string, actor: Actor, rotate = false) {
  const i = getIntegration(ws, PROVIDER);
  if (!i) throw bad('Save the collector address first.');
  if (rotate || !i.secret_id) { const sid = vault.put(ws, { key: randomBytes(32).toString('hex') }, i.secret_id); db.update('integrations', i.id, { secret_id: sid, status: 'untested' }); }
  audit(ws, actor, rotate ? 'collector.key_rotated' : 'collector.key_viewed', 'integration', i.id);
  return vault.get(ws, getIntegration(ws, PROVIDER)!.secret_id).key as string;
}
export async function call(i: Row, action: string, body: object): Promise<any> {
  const key = vault.get(i.workspace_id, i.secret_id).key;
  const text = JSON.stringify(body), time = String(Math.floor(Date.now() / 1000)), nonce = randomBytes(16).toString('hex');
  const u = new URL(i.config.url); u.searchParams.set('a', action);
  let res: Response;
  try {
    res = await fetch(u, { method: 'POST', body: text, redirect: 'error', signal: AbortSignal.timeout(20_000), headers: { 'content-type': 'application/json', 'x-lx-time': time, 'x-lx-nonce': nonce, 'x-lx-sign': sign(key, `${action}\n${time}\n${nonce}\n${text}`) } });
  } catch (e: any) { throw new Error(`The collector could not be reached (${e.cause?.code ?? e.message}).`); }
  const j: any = await res.json().catch(() => null);
  if (!res.ok || !j?.ok) throw new Error(res.status === 401 ? `The collector refused the key: ${j?.error ?? 'check config.php'}` : `The collector answered ${res.status}: ${j?.error ?? 'not a Leadxone collector'}`);
  return j;
}
const registry = (ws: string) => ({
  forms: db.all("SELECT key, settings FROM forms WHERE workspace_id=? AND status='active'", ws).map((f) => ({ key: f.key, origins: f.settings.origins ?? [], redirect: f.settings.redirect ?? '', success: f.settings.success ?? '' })),
  hooks: db.all('SELECT key FROM webhooks WHERE workspace_id=?', ws).map((h) => h.key),
});
export async function testCollector(ws: string) {
  const i = getIntegration(ws, PROVIDER);
  if (!i) throw bad('Save the collector address first.');
  try {
    const r = await call(i, 'ping', {});
    await call(i, 'config', registry(ws));
    db.update('integrations', i.id, { status: 'ready', last_error: null });
    return { ok: true, message: `Connected to collector ${r.version}. ${r.queued} item${r.queued === 1 ? '' : 's'} waiting.` };
  } catch (e) { db.update('integrations', i.id, { status: 'error', last_error: (e as Error).message }); return { ok: false, message: (e as Error).message }; }
}
/** Pull, store, then acknowledge. If the acknowledgement is lost the same items come back and are recognised. */
export async function syncCollector(integrationId: string): Promise<number> {
  const i = db.get('SELECT * FROM integrations WHERE id=?', integrationId);
  if (!i || i.status === 'untested' || i.status === 'needs_credentials') return 0;
  const ws = i.workspace_id;
  let n = 0;
  try {
    const reg = registry(ws), sig = JSON.stringify(reg);
    if (i.sync_state.registry !== sig) { await call(i, 'config', reg); db.update('integrations', i.id, { sync_state: { ...i.sync_state, registry: sig } }); }
    for (let round = 0; round < 20; round++) {
      const r = await call(i, 'pull', { limit: 100 });
      const done: string[] = [];
      for (const it of r.items as Row[]) {
        try { db.tx(() => handle(ws, it)); n++; } catch (e) {
          // One malformed item must not block the queue behind it.
          console.warn(`Collector item ${it.id} skipped: ${(e as Error).message}`);
          audit(ws, SYSTEM, 'collector.item_rejected', 'collector', String(it.id).slice(0, 60), { type: it.type, error: (e as Error).message });
        }
        done.push(it.id);
      }
      if (done.length) await call(i, 'ack', { ids: done });
      if (!r.more) break;
    }
    db.update('integrations', i.id, { status: 'ready', last_error: null, last_sync_at: iso() });
  } catch (e) { db.update('integrations', i.id, { last_error: (e as Error).message, status: 'error' }); throw e; }
  return n;
}
function handle(ws: string, it: Row) {
  const p = it.payload ?? {}, remote = `col:${it.id}`;
  if (it.type === 'form') {
    const form = db.get('SELECT * FROM forms WHERE key=? AND workspace_id=?', it.key, ws);
    if (form) acceptSubmission(form, { data: p.data ?? {}, attribution: p.attribution, meta: { elapsedMs: typeof p.elapsed === 'number' ? p.elapsed : undefined, honeypot: p.data?._hp, ipHash: p.ip }, origin: 'collector', remoteId: remote, at: it.at });
  } else if (it.type === 'hook') receiveWebhook(ws, it.key, p.body, remote);
  else if (it.type === 'unsubscribe') {
    const m = trackEvent(ws, String(it.key), 'unsubscribe');
    if (m) { suppress(ws, m.to_email, 'unsubscribe', `link:${m.id}`); if (m.contact_id) activity(ws, m.contact_id, 'unsubscribed', 'Unsubscribed through the link'); }
  } else if (it.type === 'open' || it.type === 'click') trackEvent(ws, String(it.key), it.type);
}
export function collectorUrl(ws: string, action: 'u' | 'o' | 'c', token: string, target?: string): string | null {
  const i = getIntegration(ws, PROVIDER);
  if (!i?.secret_id || i.status === 'untested' || i.status === 'needs_credentials') return null;
  const u = new URL(i.config.url);
  u.searchParams.set('a', action); u.searchParams.set('t', token);
  const key = vault.get(i.workspace_id, i.secret_id).key;
  if (target) u.searchParams.set('u', target);
  u.searchParams.set('s', sign(key, `${action}|${token}|${target ?? ''}`).slice(0, 32));
  return u.href;
}
export const formEndpoint = (ws: string, key: string): string | null => { const i = getIntegration(ws, PROVIDER); if (!i || i.status === 'untested') return null; const u = new URL(i.config.url); u.searchParams.set('a', 'submit'); u.searchParams.set('f', key); return u.href; };
export const hookEndpoint = (ws: string, key: string): string | null => { const i = getIntegration(ws, PROVIDER); if (!i || i.status === 'untested') return null; const u = new URL(i.config.url); u.searchParams.set('a', 'hook'); u.searchParams.set('k', key); return u.href; };
export function disconnect(ws: string, provider: string, actor: Actor) {
  const i = getIntegration(ws, provider);
  if (!i) return;
  db.run('DELETE FROM integrations WHERE id=?', owned('integrations', ws, i.id, 'Integration').id);
  vault.remove(ws, i.secret_id);
  audit(ws, actor, 'integration.disconnected', 'integration', i.id, { provider });
}
