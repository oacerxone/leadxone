import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { cfg, db, owned, bad, workspace, AppError } from '../ctx.ts';
import { fileReply, route } from '../http.ts';
import * as F from '../services/forms.ts';
import * as X from '../services/collector.ts';
import { receiveWebhook } from '../services/webhooks.ts';
import { finishMailLogin } from './email.ts';
import { finishGoogleLogin } from '../services/google.ts';
import { finishMetaLogin } from '../services/ads.ts';
import { escapeHtml } from '../util.ts';
import { upsertContact, recordConsent, scoreEvent } from '../services/contacts.ts';
import type { Row } from '../db.ts';

const localEndpoint = (key: string) => `${cfg.publicOrigin}/public/forms/${key}`;
export function webRoutes() {
  const form = (ws: string, f: Row) => { const pub = X.formEndpoint(ws, f.key); return { ...f, public_endpoint: pub, local_endpoint: localEndpoint(f.key), snippet: F.formSnippet(f, pub ?? localEndpoint(f.key)) }; };
  route('GET', '/w/:ws/forms', { scope: 'read' }, ({ ws }) => db.all("SELECT f.id,f.name,f.status,f.key,f.updated_at,(SELECT count(*) FROM form_submissions s WHERE s.form_id=f.id AND s.status='accepted') accepted,(SELECT count(*) FROM form_submissions s WHERE s.form_id=f.id AND s.status='spam') spam,(SELECT MAX(created_at) FROM form_submissions s WHERE s.form_id=f.id) last_at FROM forms f WHERE f.workspace_id=? ORDER BY f.updated_at DESC", ws));
  route('GET', '/w/:ws/forms/:id', { scope: 'read' }, ({ ws, p }) => form(ws, owned('forms', ws, p.id, 'Form')));
  route('POST', '/w/:ws/forms', { scope: 'draft' }, ({ ws, body, actor }) => form(ws, F.saveForm(ws, null, body, actor)));
  route('PUT', '/w/:ws/forms/:id', { scope: 'draft' }, ({ ws, p, body, actor }) => form(ws, F.saveForm(ws, p.id, body, actor)));
  route('DELETE', '/w/:ws/forms/:id', { scope: 'human' }, ({ ws, p }) => { owned('forms', ws, p.id, 'Form'); db.run('DELETE FROM forms WHERE id=?', p.id); });
  route('GET', '/w/:ws/forms/:id/submissions', { scope: 'leads' }, ({ ws, p }) => F.submissionSummary(ws, p.id));
  route('POST', '/w/:ws/submissions/:id/accept', { scope: 'human' }, ({ ws, p }) => db.tx(() => {
    const s = owned('form_submissions', ws, p.id, 'Submission');
    if (s.status === 'accepted') throw bad('This submission was already accepted.');
    const r = F.acceptSubmission(owned('forms', ws, s.form_id, 'Form'), { data: s.data, attribution: s.attribution, origin: 'local', at: s.created_at });
    db.run('DELETE FROM form_submissions WHERE id=?', s.id);
    return r;
  }));
  // For another program on this computer that already has a lead: the same rules as a form, without one.
  route('POST', '/w/:ws/leads', { scope: 'execute', body: z.object({ email: z.string().max(254).optional(), phone: z.string().max(40).optional(), full_name: z.string().max(200).optional(), first_name: z.string().max(100).optional(), last_name: z.string().max(100).optional(), company: z.string().max(200).optional(), service_interest: z.string().max(300).optional(), custom: z.record(z.string().regex(/^[a-z0-9_]{1,60}$/), z.union([z.string().max(2000), z.number(), z.boolean()])).optional(), tags: z.array(z.string().max(60)).max(20).optional(), attribution: z.record(z.string(), z.string().max(500)).optional(), consent: z.object({ basis: z.string().min(2).max(200), evidence: z.string().min(2).max(1000) }).optional() }) }, ({ ws, body, actor }) => db.tx(() => {
    const { tags, attribution, consent, ...input } = body;
    if (!input.email && !input.phone) throw bad('Send an email or a phone number.');
    const r = upsertContact(ws, input, { source: 'api', sourceDetail: { key: actor.name, ...F.cleanAttribution(attribution) }, tags, actor });
    if (consent && r.contact.email) recordConsent(ws, r.contact.id, r.contact.email, 'granted', consent.basis, `api:${actor.name}`, consent.evidence);
    scoreEvent(ws, r.contact.id, 'form_submitted');
    return { contactId: r.contact.id, created: r.created };
  }));

  const page = (ws: string, l: Row) => ({ ...l, html: F.renderPage(ws, l, endpointFor(ws, l)) });
  const endpointFor = (ws: string, l: Row) => { const f = l.form_id && db.get('SELECT key FROM forms WHERE id=? AND workspace_id=?', l.form_id, ws); return f ? X.formEndpoint(ws, f.key) ?? localEndpoint(f.key) : null; };
  route('GET', '/w/:ws/pages', { scope: 'read' }, ({ ws }) => db.all('SELECT p.id,p.name,p.form_id,p.updated_at,f.name form_name FROM landing_pages p LEFT JOIN forms f ON f.id=p.form_id AND f.workspace_id=p.workspace_id WHERE p.workspace_id=? ORDER BY p.updated_at DESC', ws));
  route('GET', '/w/:ws/pages/:id', { scope: 'read' }, ({ ws, p }) => page(ws, owned('landing_pages', ws, p.id, 'Landing page')));
  route('POST', '/w/:ws/pages', { scope: 'draft' }, ({ ws, body, actor }) => page(ws, F.savePage(ws, null, body, actor)));
  route('PUT', '/w/:ws/pages/:id', { scope: 'draft' }, ({ ws, p, body, actor }) => page(ws, F.savePage(ws, p.id, body, actor)));
  route('DELETE', '/w/:ws/pages/:id', { scope: 'human' }, ({ ws, p }) => { owned('landing_pages', ws, p.id, 'Landing page'); db.run('DELETE FROM landing_pages WHERE id=?', p.id); });
  route('GET', '/w/:ws/pages/:id/export', { scope: 'read' }, ({ ws, p, reply }) => { const l = owned('landing_pages', ws, p.id, 'Landing page'); return fileReply(reply, 'index.html', Buffer.from(F.renderPage(ws, l, endpointFor(ws, l))), 'text/html; charset=utf-8'); });

  route('GET', '/w/:ws/integrations', { scope: 'read' }, ({ ws, actor }) => ({ collector: X.publicIntegration(X.getIntegration(ws, 'collector')), meta: X.publicIntegration(X.getIntegration(ws, 'meta')), ...(actor.type === 'user' ? { google: X.publicIntegration(X.getIntegration(ws, 'google')) } : {}) }));
  route('PUT', '/w/:ws/collector', { scope: 'human', body: z.object({ url: z.string().max(500) }) }, ({ ws, body, actor }) => X.saveCollector(ws, body.url, actor));
  route('POST', '/w/:ws/collector/key', { scope: 'human', passcode: true, body: z.object({ rotate: z.boolean().default(false) }) }, ({ ws, body, actor }) => ({ key: X.collectorKey(ws, actor, body.rotate) }));
  route('POST', '/w/:ws/collector/test', { scope: 'human' }, ({ ws }) => X.testCollector(ws));
  route('POST', '/w/:ws/collector/sync', { scope: 'execute' }, async ({ ws }) => { const i = X.getIntegration(ws, 'collector'); if (!i) throw bad('No collector is connected.'); return { items: await X.syncCollector(i.id) }; });
  route('DELETE', '/w/:ws/integrations/:provider', { scope: 'human' }, ({ ws, p, actor }) => X.disconnect(ws, p.provider, actor));
}

/** Small fixed-window limiter for the endpoints that take no credentials. */
const hits = new Map<string, { n: number; at: number }>();
function limit(key: string, max: number) { const now = Date.now(), h = hits.get(key); if (hits.size > 5000) hits.clear(); if (!h || now - h.at > 60_000) { hits.set(key, { n: 1, at: now }); return; } if (++h.n > max) throw new AppError(429, 'Too many requests. Try again in a minute.', 'rate'); }
export function publicRoutes(app: FastifyInstance) {
  /** For testing a form on this computer, and for installs that are served from a public host. */
  app.options('/public/forms/:key', async (_q, r) => r.header('access-control-allow-origin', '*').header('access-control-allow-headers', 'content-type').status(204).send());
  app.post('/public/forms/:key', { bodyLimit: 32 * 1024 }, async (req, reply) => {
    const f = F.formByKey((req.params as Row).key), origin = req.headers.origin;
    limit(`form:${req.ip}`, 20);
    const allowed: string[] = f.settings.origins ?? [];
    if (origin && origin !== 'null' && allowed.length && !allowed.includes(origin) && origin !== cfg.publicOrigin) throw new AppError(403, 'This form does not accept submissions from this website.');
    reply.header('access-control-allow-origin', origin ?? '*').header('vary', 'origin');
    if (f.status !== 'active') throw new AppError(410, 'This form is closed.');
    const json = typeof req.body === 'string';
    let b: any = req.body ?? {};
    if (json) { try { b = JSON.parse(req.body as string); } catch { throw bad('The submission could not be read.'); } }
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw bad('The submission could not be read.');
    const data = b.data && typeof b.data === 'object' && !Array.isArray(b.data) ? b.data : b;
    // The browser repeats this value when it retries, so one enquiry is never stored twice.
    const remoteId = typeof b.requestId === 'string' && /^[0-9a-f-]{36}$/i.test(b.requestId) ? `form:${f.id}:${b.requestId}` : undefined;
    const r = F.acceptSubmission(f, { data, remoteId, attribution: b.attribution, meta: { elapsedMs: typeof b.elapsed === 'number' ? b.elapsed : undefined, honeypot: data._hp, ipHash: F.hashIp(req.ip) }, origin: 'local' });
    // Spam gets the same answer as a real submission, so a bot learns nothing.
    if (json || b.data) return { ok: true, id: r.status === 'accepted' ? r.id : undefined };
    return reply.type('text/html; charset=utf-8').send(notice('Thank you', f.settings.success || 'We will be in touch soon.'));
  });
  app.post('/hooks/:key', async (req) => {
    limit(`hook:${(req.params as Row).key}`, 300);
    let b: any = req.body;
    if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = { text: b }; } }
    const given = req.headers['idempotency-key'] ?? req.headers['x-webhook-id'];
    receiveWebhook(null, (req.params as Row).key, b, typeof given === 'string' && given ? `hdr:${given.slice(0, 200)}` : randomUUID());
    return { ok: true };
  });
  app.get('/oauth/callback', async (req, reply) => {
    const q = req.query as Record<string, string>;
    reply.type('text/html; charset=utf-8').header('cache-control', 'no-store');
    try {
      if (q.error) throw bad(`The sign-in was not completed: ${q.error_description ?? q.error}`);
      if (!q.state || !q.code) throw bad('The sign-in answer is incomplete.');
      if (q.state.startsWith('meta.')) { const ws = await finishMetaLogin(q.state, q.code, { type: 'user', name: 'You' }); return notice('Meta is connected', `Return to ${workspace(ws).name} in Leadxone and choose your ad account and Page. You can close this tab.`); }
      if (q.state.startsWith('google.')) { const ws = await finishGoogleLogin(q.state, q.code, { type: 'user', name: 'You' }); return notice('Google is connected', `Return to ${workspace(ws).name} in Leadxone and choose what to keep in Google Drive. You can close this tab.`); }
      const r = await finishMailLogin(q.state, q.code);
      return r.ok ? notice('Your mailbox is connected', `${r.message} You can close this tab and return to Leadxone.`) : notice('Signed in, but the test failed', r.message);
    } catch (e) { reply.status((e as AppError).status ?? 500); return notice('This did not work', (e as Error).message); }
  });
}
const notice = (t: string, m: string) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(t)}</title><body style="font:17px/1.5 system-ui,sans-serif;max-width:520px;margin:15vh auto;padding:0 24px;color:#1c2430"><h1 style="font-size:28px">${escapeHtml(t)}</h1><p>${escapeHtml(m)}</p></body></html>`;
