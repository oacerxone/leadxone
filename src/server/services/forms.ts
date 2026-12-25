import { randomBytes, createHash } from 'node:crypto';
import { z } from 'zod';
import { db, owned, workspace, audit, bad, activity, notFound, type Actor } from '../ctx.ts';
import { iso, newId, clock, type Row } from '../db.ts';
import { upsertContact, recordConsent, scoreEvent, contactName } from './contacts.ts';
import { normEmail, normPhone, escapeHtml } from '../util.ts';
import { emit } from '../engine/events.ts';
import { CONTACT_FIELDS } from '../../shared/constants.ts';
import { cleanOutgoing } from './email.ts';

export const formField = z.object({
  key: z.string().regex(/^(custom\.)?[a-z][a-z0-9_]{0,59}$/), label: z.string().min(1).max(200), type: z.enum(['text', 'email', 'tel', 'number', 'date', 'textarea', 'select', 'checkbox', 'hidden', 'consent']),
  required: z.boolean().default(false), width: z.enum(['full', 'half']).default('full'), options: z.array(z.string().max(120)).max(60).nullish(), placeholder: z.string().max(200).nullish(), value: z.string().max(500).nullish(),
});
export const formInput = z.object({
  name: z.string().min(1).max(120), status: z.enum(['active', 'paused']).default('active'), fields: z.array(formField).min(1).max(40),
  settings: z.object({ button: z.string().max(60).optional(), success: z.string().max(500).optional(), redirect: z.union([z.literal(''), z.url({ protocol: /^https?$/ })]).optional(), tags: z.array(z.string().max(60)).max(20).optional(), origins: z.array(z.string().max(200)).max(20).optional(), color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(), owner: z.string().max(100).optional() }).default({}),
});
export function saveForm(ws: string, id: string | null, input: z.input<typeof formInput>, actor: Actor) {
  const f = formInput.parse(input);
  if (!f.fields.some((x) => x.key === 'email' || x.key === 'phone')) throw bad('A form needs an email or phone field, so the lead can be identified.');
  if (new Set(f.fields.map((x) => x.key)).size !== f.fields.length) throw bad('Two fields use the same key.');
  const now = iso(), fid = id ?? newId('frm');
  if (id) { owned('forms', ws, id, 'Form'); db.update('forms', id, { ...f, updated_at: now }); }
  else db.insert('forms', { id: fid, workspace_id: ws, ...f, key: `f${randomBytes(12).toString('hex')}`, created_at: now, updated_at: now });
  audit(ws, actor, id ? 'form.updated' : 'form.created', 'form', fid);
  return owned('forms', ws, fid, 'Form');
}

export interface Submission { data: Record<string, unknown>; attribution?: Row; meta?: { elapsedMs?: number; honeypot?: string; ipHash?: string }; origin: 'local' | 'collector' | 'api'; remoteId?: string; at?: string }
const ATTR = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'gclid', 'fbclid', 'page', 'referrer', 'landing_page'];
export function cleanAttribution(a: any): Row { const o: Row = {}; for (const k of ATTR) if (typeof a?.[k] === 'string' && a[k]) o[k] = a[k].slice(0, 500); return o; }

function spamReason(ws: string, s: Submission): string | null {
  if (s.meta?.honeypot) return 'Filled in the hidden field';
  if (s.meta?.elapsedMs !== undefined && s.meta.elapsedMs < 1500) return 'Sent faster than a person can type';
  const text = Object.values(s.data).map(String).join(' ');
  if ((text.match(/https?:\/\//gi) ?? []).length > 3) return 'Contains many links';
  if (s.meta?.ipHash && db.scalar("SELECT count(*) FROM form_submissions WHERE workspace_id=? AND json_extract(attribution,'$.ip')=? AND created_at>?", ws, s.meta.ipHash, iso(clock.now() - 36e5)) >= 10) return 'Too many submissions from one address';
  return null;
}
export const hashIp = (ip: string) => createHash('sha256').update(`leadxone:${ip}:${iso().slice(0, 10)}`).digest('hex').slice(0, 24);

export function formByKey(key: string): Row { const f = db.get('SELECT * FROM forms WHERE key=?', key); if (!f) throw notFound('Form'); return f; }
/** Accept one submission. Repeats of the same remote id are ignored, so collector retries are harmless. */
export function acceptSubmission(form: Row, s: Submission): { status: string; contactId?: string; id?: string; duplicate?: boolean } {
  const ws = form.workspace_id;
  return db.tx(() => {
    if (s.remoteId) { const d = db.get('SELECT id,status FROM form_submissions WHERE workspace_id=? AND remote_id=?', ws, s.remoteId); if (d) return { ...d, duplicate: true } as any; }
    const data: Row = {}, problems: string[] = [];
    for (const f of form.fields as Row[]) {
      const raw = f.type === 'hidden' ? (s.data[f.key] || f.value) : s.data[f.key];
      const v = raw === undefined || raw === null ? '' : String(raw).trim().slice(0, 5000);
      if (!v) { if (f.required) problems.push(`${f.label} is required.`); continue; }
      if (f.type === 'email' && !normEmail(v)) problems.push(`${f.label} is not a valid email address.`);
      else if (f.type === 'tel' && !normPhone(v)) problems.push(`${f.label} is not a valid phone number.`);
      else if (f.type === 'select' && f.options?.length && !f.options.includes(v)) problems.push(`${f.label} has an unknown choice.`);
      data[f.key] = v;
    }
    const id = newId('sub'), attribution: Row = { ...cleanAttribution(s.attribution), ...(s.meta?.ipHash ? { ip: s.meta.ipHash } : {}) };
    const at = s.at && Date.parse(s.at) <= clock.now() ? new Date(s.at).toISOString() : iso();
    const base = { id, workspace_id: ws, form_id: form.id, data, attribution, origin: s.origin, remote_id: s.remoteId, created_at: at };
    const spam = spamReason(ws, s);
    if (spam) { db.insert('form_submissions', { ...base, status: 'spam', reason: spam }); return { status: 'spam', id }; }
    if (problems.length) {
      if (s.origin === 'collector') { db.insert('form_submissions', { ...base, status: 'invalid', reason: problems.join(' ') }); return { status: 'invalid', id }; }
      throw bad(problems[0], problems);
    }
    const known = new Set(CONTACT_FIELDS.map((c) => c.key));
    const input: Row = { custom: {} };
    for (const [k, v] of Object.entries(data)) { if (k.startsWith('custom.')) input.custom[k.slice(7)] = v; else if (known.has(k)) input[k] = v; }
    const r = upsertContact(ws, input, { source: attribution.landing_page ? 'landing_page' : 'website_form', sourceDetail: { form: form.name, formId: form.id, ...attribution }, tags: form.settings.tags, quiet: true });
    const cid = r.contact.id;
    db.insert('form_submissions', { ...base, contact_id: cid, status: 'accepted' });
    if (form.settings.owner && !r.contact.owner) db.update('contacts', cid, { owner: form.settings.owner });
    activity(ws, cid, 'form', `Submitted "${form.name}"`, { formId: form.id, submissionId: id, message: data.message, ...attribution });
    const consent = (form.fields as Row[]).find((f) => f.type === 'consent');
    if (consent && data[consent.key] === 'yes' && r.contact.email) recordConsent(ws, cid, r.contact.email, 'granted', 'form opt-in', `form:${form.name}`, consent.label);
    scoreEvent(ws, cid, 'form_submitted');
    if (r.created) emit(ws, 'contact_created', { contactId: cid, source: r.contact.source });
    emit(ws, 'form_submitted', { contactId: cid, formId: form.id, submissionId: id, fields: data, dedupe: id });
    return { status: 'accepted', contactId: cid, id };
  });
}

/* ---------- snippets and pages ---------- */
function fieldHtml(f: Row) {
  const n = escapeHtml(f.key), l = escapeHtml(f.label), req = f.required ? ' required' : '', star = f.required ? ' <span aria-hidden="true">*</span>' : '', ph = f.placeholder ? ` placeholder="${escapeHtml(f.placeholder)}"` : '';
  if (f.type === 'hidden') return `<input type="hidden" name="${n}" value="${escapeHtml(f.value ?? '')}">`;
  if (f.type === 'consent' || f.type === 'checkbox') return `<label class="lx-full lx-check"><input type="checkbox" name="${n}" value="yes"${req}> <span>${l}${star}</span></label>`;
  const c = `lx-${f.width === 'half' ? 'half' : 'full'}`;
  const auto = ({ email: 'email', phone: 'tel', full_name: 'name', first_name: 'given-name', last_name: 'family-name', company: 'organization' } as Row)[f.key];
  const ac = auto ? ` autocomplete="${auto}"` : '';
  if (f.type === 'textarea') return `<label class="${c}"><span>${l}${star}</span><textarea name="${n}" rows="4"${req}${ph}></textarea></label>`;
  if (f.type === 'select') return `<label class="${c}"><span>${l}${star}</span><select name="${n}"${req}><option value="">Choose</option>${(f.options ?? []).map((o: string) => `<option>${escapeHtml(o)}</option>`).join('')}</select></label>`;
  return `<label class="${c}"><span>${l}${star}</span><input type="${f.type}" name="${n}"${req}${ph}${ac}></label>`;
}
/** A self-contained snippet: no library, no third-party request, works without JavaScript through a plain POST. */
export function formSnippet(form: Row, endpoint: string, landing?: string) {
  const color = form.settings.color ?? workspace(form.workspace_id).branding.color ?? '#1f4fd8', id = `lx-${form.key.slice(0, 10)}`;
  return `<form id="${id}" class="lx-form" method="post" action="${escapeHtml(endpoint)}">
<style>#${id}{display:flex;flex-wrap:wrap;gap:14px;font:inherit}#${id} label{display:flex;flex-direction:column;gap:5px;font-size:14px}#${id} .lx-full{flex:1 1 100%}#${id} .lx-half{flex:1 1 calc(50% - 7px);min-width:200px}#${id} .lx-check{flex-direction:row;align-items:flex-start;gap:8px}#${id} input:not([type=checkbox]),#${id} select,#${id} textarea{font:inherit;padding:10px 12px;border:1px solid #b9c0ca;border-radius:6px;background:#fff;color:#1c2430;width:100%;box-sizing:border-box}#${id} :focus-visible{outline:2px solid ${color};outline-offset:1px}#${id} button{font:inherit;font-weight:600;padding:11px 20px;border:0;border-radius:6px;background:${color};color:#fff;cursor:pointer}#${id} button:disabled{opacity:.6}#${id} .lx-hp{position:absolute;left:-9999px}#${id} .lx-msg{flex:1 1 100%;margin:0;font-size:14px}</style>
${(form.fields as Row[]).map(fieldHtml).join('\n')}
<div class="lx-hp" aria-hidden="true"><label>Leave empty<input name="_hp" tabindex="-1" autocomplete="off"></label></div>
<div class="lx-full"><button type="submit">${escapeHtml(form.settings.button || 'Send')}</button></div>
<p class="lx-msg" role="status"></p>
</form>
<script>(function(){var f=document.getElementById("${id}"),t=Date.now(),rid="",q=new URLSearchParams(location.search),a={page:location.href.slice(0,500),referrer:document.referrer.slice(0,500)${landing ? `,landing_page:${JSON.stringify(landing).replace(/</g, '\\u003c')}` : ''}};
["utm_source","utm_medium","utm_campaign","utm_term","utm_content","gclid","fbclid"].forEach(function(k){var v=q.get(k);if(v)a[k]=v});
f.addEventListener("submit",function(e){e.preventDefault();var b=f.querySelector("button"),m=f.querySelector(".lx-msg"),d={};new FormData(f).forEach(function(v,k){d[k]=v});b.disabled=true;m.textContent="";rid=rid||(globalThis.crypto&&globalThis.crypto.randomUUID?globalThis.crypto.randomUUID():"");
fetch(f.action,{method:"POST",headers:{"content-type":"text/plain"},body:JSON.stringify({data:d,attribution:a,elapsed:Date.now()-t,requestId:rid})}).then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||"")})}).then(function(){${form.settings.redirect ? `location.href=${JSON.stringify(form.settings.redirect).replace(/</g, '\\u003c')}` : `f.reset();rid="";m.textContent=${JSON.stringify(form.settings.success || 'Thank you. We will be in touch soon.').replace(/</g, '\\u003c')};b.disabled=false`}}).catch(function(x){m.textContent=x.message||"This could not be sent. Please try again.";b.disabled=false})})})();</script>`;
}
export const pageInput = z.object({
  name: z.string().min(1).max(120), form_id: z.string().nullish(),
  content: z.object({ title: z.string().max(200), description: z.string().max(400).default(''), headline: z.string().max(300), subheadline: z.string().max(600).default(''), image: z.union([z.literal(''), z.url({ protocol: /^https$/ })]).default(''), sections: z.array(z.object({ heading: z.string().max(200), body: z.string().max(20_000) })).max(12).default([]), formHeading: z.string().max(200).default(''), footer: z.string().max(600).default(''), color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional() }),
});
export function savePage(ws: string, id: string | null, input: unknown, actor: Actor) {
  const p = pageInput.parse(input), now = iso(), pid = id ?? newId('lp');
  if (p.form_id) owned('forms', ws, p.form_id, 'Form');
  p.content.sections.forEach((s) => { s.body = cleanOutgoing(s.body); });
  if (id) { owned('landing_pages', ws, id, 'Landing page'); db.update('landing_pages', id, { ...p, form_id: p.form_id ?? null, updated_at: now }); }
  else db.insert('landing_pages', { id: pid, workspace_id: ws, ...p, form_id: p.form_id ?? null, created_at: now, updated_at: now });
  audit(ws, actor, id ? 'page.updated' : 'page.created', 'landing_page', pid);
  return owned('landing_pages', ws, pid, 'Landing page');
}
export function renderPage(ws: string, p: Row, endpoint: string | null) {
  const c = p.content, w = workspace(ws), color = c.color ?? w.branding.color ?? '#1f4fd8', e = escapeHtml;
  const form = p.form_id && endpoint ? db.get('SELECT * FROM forms WHERE id=? AND workspace_id=?', p.form_id, ws) : null;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${e(c.title)}</title><meta name="description" content="${e(c.description)}">
<style>*{box-sizing:border-box}body{margin:0;font:17px/1.6 system-ui,sans-serif;color:#1c2430;background:#fff}header,main,footer{max-width:1080px;margin:0 auto;padding:0 24px}header{padding-top:28px;font-weight:650}.top{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,1fr);gap:56px;padding:56px 0 64px;align-items:start}h1{font-size:clamp(32px,5vw,52px);line-height:1.1;letter-spacing:-.02em;margin:0 0 18px;text-wrap:balance}h2{font-size:26px;line-height:1.25;margin:0 0 12px}.lead{font-size:20px;color:#465062;margin:0}.top img{width:100%;border-radius:8px;margin-top:28px;display:block}.panel{border:1px solid #d8dde4;border-top:4px solid ${color};border-radius:8px;padding:28px}section{padding:40px 0;border-top:1px solid #e3e6ea;max-width:68ch}a{color:${color}}footer{padding-top:28px;padding-bottom:48px;font-size:14px;color:#5b6472}@media(max-width:820px){.top{grid-template-columns:1fr;gap:32px;padding:32px 0 40px}}</style></head>
<body><header>${e(w.profile.legalName || w.name)}</header><main><div class="top"><div><h1>${e(c.headline)}</h1><p class="lead">${e(c.subheadline)}</p>${c.image ? `<img src="${e(c.image)}" alt="">` : ''}</div>${form ? `<div class="panel">${c.formHeading ? `<h2>${e(c.formHeading)}</h2>` : ''}${formSnippet(form, endpoint!, p.name)}</div>` : ''}</div>
${c.sections.map((s: Row) => `<section><h2>${e(s.heading)}</h2>${s.body}</section>`).join('\n')}</main><footer>${e(c.footer || [w.profile.legalName || w.name, w.profile.address].filter(Boolean).join(', '))}</footer></body></html>`;
}
export const submissionSummary = (ws: string, formId: string) => db.all('SELECT s.*, c.first_name, c.last_name, c.email FROM form_submissions s LEFT JOIN contacts c ON c.id=s.contact_id AND c.workspace_id=s.workspace_id WHERE s.workspace_id=? AND s.form_id=? ORDER BY s.created_at DESC LIMIT 500', ws, formId).map((r) => ({ ...r, contact_name: r.contact_id ? contactName(r) : null }));
