import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { cfg, db, owned, bad, audit, activity, conflict, notFound } from '../ctx.ts';
import { iso, newId, type Row } from '../db.ts';
import { csvReply, fileReply, id, route } from '../http.ts';
import { condition } from '../../shared/workflow.ts';
import { LIFECYCLES } from '../../shared/constants.ts';
import * as C from '../services/contacts.ts';
import * as P from '../services/crm.ts';
import { parseFile, suggestMapping, runImport, MAX_ROWS, type Parsed } from '../services/import.ts';
import { blockReason } from '../services/email.ts';
import { xlsx, XLSX_TYPE } from '../office.ts';
import { upload } from './system.ts';

export const audience = z.object({ q: z.string().max(200), lifecycle: z.enum(LIFECYCLES), source: z.string().max(40), tag: z.string().max(60), listId: id, conditions: z.array(condition).max(20), match: z.enum(['all', 'any']), view: z.string().max(40), ids: z.array(id).max(5000) }).partial();
const listQuery = z.object({ q: z.string().max(200).optional(), lifecycle: z.string().optional(), source: z.string().optional(), tag: z.string().optional(), listId: z.string().optional(), view: z.string().optional(), match: z.enum(['all', 'any']).optional(),
  conditions: z.string().max(10_000).transform((s, c) => { try { return z.array(condition).max(20).parse(JSON.parse(s)); } catch { c.addIssue('is not valid'); return z.NEVER; } }).optional(),
  sort: z.string().optional(), dir: z.enum(['asc', 'desc']).optional(), limit: z.coerce.number().int().min(1).max(500).optional(), offset: z.coerce.number().int().min(0).optional() });
const str = z.string().max(500).nullish();
const contactBody = z.object({ email: str, phone: str, first_name: str, last_name: str, full_name: str, company: str, title: str, location: str, timezone: str, industry: str, service_interest: str, website: str, owner: str, custom: z.record(z.string().regex(/^[a-z0-9_]{1,60}$/), z.any()).optional() });

/** Parsed files wait here between the preview and the import. Nothing is written to disk. */
const pending = new Map<string, { ws: string; name: string; parsed: Parsed; at: number }>();
function takeFile(ws: string, key: string) { const f = pending.get(key); if (!f || f.ws !== ws) throw bad('The file is no longer loaded. Choose it again.'); return f; }

export function crmRoutes() {
  route('GET', '/w/:ws/contacts', { scope: 'leads', query: listQuery }, ({ ws, q }) => C.listContacts(ws, q as any));
  route('GET', '/w/:ws/contacts.csv', { scope: 'human', query: listQuery }, ({ ws, q, reply, actor }) => { const r = C.exportCsv(ws, q as any); audit(ws, actor, 'contacts.exported', 'contact', undefined, { count: r.count }); return csvReply(reply, `contacts-${iso().slice(0, 10)}.csv`, r.csv); });
  route('GET', '/w/:ws/contacts.xlsx', { scope: 'human', query: listQuery }, ({ ws, q, reply, actor }) => { const t = C.exportTable(ws, q as any); audit(ws, actor, 'contacts.exported', 'contact', undefined, { count: t.rows.length }); return fileReply(reply, `contacts-${iso().slice(0, 10)}.xlsx`, xlsx([{ name: 'Contacts', columns: t.columns, rows: t.rows }]), XLSX_TYPE); });
  route('GET', '/w/:ws/contact-counts', { scope: 'read' }, ({ ws }) => Object.fromEntries(['', 'new', 'replied', 'interested', 'qualified', 'followups', 'converted', 'lost'].map((v) => [v || 'all', C.listContacts(ws, { view: v, limit: 1 }).total])));
  route('POST', '/w/:ws/contacts', { scope: 'execute', body: contactBody.extend({ tags: z.array(z.string().max(60)).max(30).optional(), source: z.enum(['manual', 'api']).optional(), consent: z.object({ basis: z.string().min(2).max(200), evidence: z.string().max(1000).optional() }).optional() }) }, ({ ws, body, actor }) => db.tx(() => {
    const { tags, source, consent, ...input } = body;
    const r = C.upsertContact(ws, input, { source: actor.type === 'user' ? source ?? 'manual' : 'api', actor, tags, mode: 'fill' });
    if (!r.created && actor.type === 'user') throw conflict(`${C.contactName(r.contact)} already has this email or phone number.`);
    if (consent && r.contact.email) C.recordConsent(ws, r.contact.id, r.contact.email, 'granted', consent.basis, actor.name, consent.evidence);
    return { ...C.getContact(ws, r.contact.id), created: r.created };
  }));
  route('GET', '/w/:ws/contacts/:id', { scope: 'leads' }, ({ ws, p }) => {
    const c = C.getContact(ws, p.id);
    return { ...c, tags: C.tagsOf(c.id), suppressed: C.isSuppressed(ws, c.email), sendBlock: blockReason(ws, c, true), timeline: C.timeline(ws, c.id), deals: P.listDeals(ws, { contactId: c.id }), tasks: db.all("SELECT * FROM tasks WHERE contact_id=? AND kind<>'reminder' ORDER BY status DESC, due_at", c.id), notes: db.all('SELECT * FROM notes WHERE contact_id=? ORDER BY created_at DESC', c.id),
      attachments: db.all('SELECT * FROM attachments WHERE contact_id=? ORDER BY created_at DESC', c.id), consents: db.all('SELECT * FROM consents WHERE contact_id=? ORDER BY created_at DESC', c.id), lists: db.all("SELECT l.id,l.name FROM lists l JOIN list_members m ON m.list_id=l.id WHERE m.contact_id=?", c.id),
      campaigns: db.all('SELECT e.*, k.name FROM enrollments e JOIN campaigns k ON k.id=e.campaign_id WHERE e.contact_id=? ORDER BY e.created_at DESC', c.id), runs: db.all("SELECT r.id,r.status,r.started_at,r.workflow_id,w.name FROM workflow_runs r JOIN workflows w ON w.id=r.workflow_id WHERE r.contact_id=? AND r.mode='live' ORDER BY r.started_at DESC LIMIT 20", c.id) };
  });
  route('PATCH', '/w/:ws/contacts/:id', { scope: 'human', body: contactBody.partial() }, ({ ws, p, body, actor }) => C.updateContact(ws, p.id, body, actor));
  route('POST', '/w/:ws/contacts/:id/lifecycle', { scope: 'human', body: z.object({ lifecycle: z.enum(LIFECYCLES) }) }, ({ ws, p, body, actor }) => { C.setLifecycle(ws, p.id, body.lifecycle, actor); return C.getContact(ws, p.id); });
  route('POST', '/w/:ws/contacts/:id/score', { scope: 'human', body: z.object({ delta: z.number().int().min(-1000).max(1000), reason: z.string().max(200).default('Changed by hand') }) }, ({ ws, p, body, actor }) => ({ score: C.changeScore(ws, p.id, body.delta, body.reason, actor) }));
  route('POST', '/w/:ws/contacts/:id/consent', { scope: 'human', body: z.object({ status: z.enum(['granted', 'withdrawn']), basis: z.string().min(2).max(200), evidence: z.string().max(1000).optional() }) }, ({ ws, p, body, actor }) => {
    const c = C.getContact(ws, p.id);
    if (body.status === 'granted' && C.isSuppressed(ws, c.email)) throw bad('This person is on the do-not-email list. Remove that entry first, with a reason.');
    C.recordConsent(ws, c.id, c.email, body.status, body.basis, actor.name, body.evidence);
    if (body.status === 'withdrawn' && c.email) C.suppress(ws, c.email, 'unsubscribe', 'manual', actor);
    return C.getContact(ws, c.id);
  });
  route('POST', '/w/:ws/contacts/:id/notes', { scope: 'execute', body: z.object({ body: z.string().trim().min(1).max(20_000) }) }, ({ ws, p, body, actor }) => { C.getContact(ws, p.id); const n = { id: newId('note'), workspace_id: ws, contact_id: p.id, body: body.body, actor: actor.name, created_at: iso() }; db.insert('notes', n); db.run('UPDATE contacts SET last_activity_at=? WHERE id=?', iso(), p.id); return n; });
  route('DELETE', '/w/:ws/notes/:id', { scope: 'human' }, ({ ws, p }) => { owned('notes', ws, p.id, 'Note'); db.run('DELETE FROM notes WHERE id=?', p.id); });
  route('POST', '/w/:ws/contacts/:id/attachments', { scope: 'human' }, async ({ ws, p, req, actor }) => {
    C.getContact(ws, p.id);
    const f = await upload(req);
    if (f.buf.length > 25 * 1048576) throw bad('Attachments can be at most 25 MB.');
    const aid = newId('att');
    fs.writeFileSync(path.join(cfg.dataDir, 'files', aid), f.buf, { mode: 0o600 });
    db.insert('attachments', { id: aid, workspace_id: ws, contact_id: p.id, filename: f.name, size: f.buf.length, created_at: iso() });
    activity(ws, p.id, 'attachment', `Attached ${f.name}`, { attachmentId: aid }, actor);
    return owned('attachments', ws, aid, 'Attachment');
  });
  // Always downloaded, never displayed, so an uploaded HTML file cannot run inside Leadxone.
  route('GET', '/w/:ws/attachments/:id', { scope: 'human' }, ({ ws, p, reply }) => { const a = owned('attachments', ws, p.id, 'Attachment'), f = path.join(cfg.dataDir, 'files', a.id); if (!fs.existsSync(f)) throw notFound('File'); return fileReply(reply, a.filename, fs.createReadStream(f)); });
  route('DELETE', '/w/:ws/attachments/:id', { scope: 'human' }, ({ ws, p }) => { const a = owned('attachments', ws, p.id, 'Attachment'); fs.rmSync(path.join(cfg.dataDir, 'files', a.id), { force: true }); db.run('DELETE FROM attachments WHERE id=?', a.id); });
  route('POST', '/w/:ws/contacts/merge', { scope: 'human', body: z.object({ keep: id, drop: id }) }, ({ ws, body, actor }) => C.mergeContacts(ws, body.keep, body.drop, actor));
  route('POST', '/w/:ws/contacts/bulk', { scope: 'human', body: z.object({ filter: audience, action: z.enum(['tag', 'untag', 'add_to_list', 'remove_from_list', 'lifecycle', 'owner', 'delete']), value: z.string().max(200).optional() }) }, ({ ws, body, actor }) => {
    if (!Object.keys(body.filter).length) throw bad('Select contacts first.');
    const ids = C.contactIds(ws, body.filter), v = body.value ?? '';
    if (body.action === 'delete') return { count: deleteWithFiles(ws, ids, actor) };
    if (!v && body.action !== 'owner') throw bad('Choose a value.');
    if (body.action.endsWith('_list')) { const l = owned('lists', ws, v, 'List'); if (l.kind !== 'static') throw bad('Segments update themselves. Choose a list.'); }
    db.tx(() => { for (const cid of ids) {
      if (body.action === 'tag') C.setTags(ws, cid, [v], [], actor);
      if (body.action === 'untag') C.setTags(ws, cid, [], [v], actor);
      if (body.action === 'add_to_list') db.run('INSERT OR IGNORE INTO list_members VALUES(?,?,?)', v, cid, iso());
      if (body.action === 'remove_from_list') db.run('DELETE FROM list_members WHERE list_id=? AND contact_id=?', v, cid);
      if (body.action === 'lifecycle') C.setLifecycle(ws, cid, z.enum(LIFECYCLES).parse(v), actor);
      if (body.action === 'owner') db.run('UPDATE contacts SET owner=?, updated_at=? WHERE id=?', v || null, iso(), cid);
    } });
    audit(ws, actor, `contacts.bulk_${body.action}`, 'contact', undefined, { count: ids.length, value: v });
    return { count: ids.length };
  });
  route('GET', '/w/:ws/contacts/:id/export', { scope: 'human' }, ({ ws, p, reply, actor }) => {
    // Everything held about one person, for access requests.
    const c = C.getContact(ws, p.id), all = (t: string) => db.all(`SELECT * FROM ${t} WHERE contact_id=? AND workspace_id=?`, c.id, ws);
    audit(ws, actor, 'contact.data_exported', 'contact', c.id);
    return fileReply(reply, `contact-${c.id}.json`, Buffer.from(JSON.stringify({ contact: c, tags: C.tagsOf(c.id), suppression: C.isSuppressed(ws, c.email), ...Object.fromEntries(['activities', 'notes', 'tasks', 'deals', 'messages', 'consents', 'form_submissions', 'enrollments'].map((t) => [t, all(t)])) }, null, 2)), 'application/json');
  });

  route('POST', '/w/:ws/import/parse', { scope: 'human' }, async ({ ws, req }) => {
    const f = await upload(req), parsed = await parseFile(f.name, f.buf);
    if (!parsed.rows.length) throw bad('The file has no rows.');
    for (const [k, v] of pending) if (Date.now() - v.at > 36e5) pending.delete(k);
    while (pending.size >= 4) pending.delete(pending.keys().next().value!);
    const key = newId('file');
    pending.set(key, { ws, name: f.name, parsed, at: Date.now() });
    return { key, filename: f.name, headers: parsed.headers, sample: parsed.rows.slice(0, 5), total: parsed.rows.length, max: MAX_ROWS, mapping: suggestMapping(ws, parsed) };
  });
  const importBody = z.object({ key: z.string(), mapping: z.array(z.string().max(70).nullable()).max(500), mode: z.enum(['fill', 'overwrite', 'skip']).default('fill'), tags: z.array(z.string().max(60)).max(20).default([]), listName: z.string().max(100).optional(), consent: z.object({ basis: z.string().min(2).max(200), evidence: z.string().min(5, 'needs a short explanation').max(1000) }).nullish(), dryRun: z.boolean().default(false) });
  route('POST', '/w/:ws/import', { scope: 'human', body: importBody }, ({ ws, body, actor }) => { const f = takeFile(ws, body.key), r = runImport(ws, f.parsed, { ...body, filename: f.name }, actor, body.dryRun); if (!body.dryRun) pending.delete(body.key); return r; });
  route('GET', '/w/:ws/imports', { scope: 'read' }, ({ ws }) => db.all('SELECT id,filename,stats,created_at FROM imports WHERE workspace_id=? ORDER BY created_at DESC LIMIT 50', ws));

  route('GET', '/w/:ws/lists', { scope: 'read' }, ({ ws }) => db.all('SELECT * FROM lists WHERE workspace_id=? ORDER BY name', ws).map((l) => ({ ...l, count: C.listContacts(ws, { listId: l.id, limit: 1 }).total })));
  route('POST', '/w/:ws/lists', { scope: 'draft', body: z.object({ name: z.string().trim().min(1).max(100), kind: z.enum(['static', 'segment']), filter: audience.optional(), ids: z.array(id).max(50_000).optional() }) }, ({ ws, body }) => db.tx(() => {
    if (body.kind === 'segment') { if (!body.filter || !Object.keys(body.filter).length) throw bad('A segment needs at least one condition.'); if (body.filter.listId) throw bad('A segment cannot be built on another list.'); C.buildWhere(ws, body.filter); }
    const lid = newId('lst');
    db.insert('lists', { id: lid, workspace_id: ws, name: body.name, kind: body.kind, filter: body.filter ?? null, created_at: iso() });
    for (const c of body.ids?.length ? C.contactIds(ws, { ids: body.ids }) : []) db.run('INSERT OR IGNORE INTO list_members VALUES(?,?,?)', lid, c, iso());
    return owned('lists', ws, lid, 'List');
  }));
  route('DELETE', '/w/:ws/lists/:id', { scope: 'human' }, ({ ws, p }) => {
    owned('lists', ws, p.id, 'List');
    const used = db.get("SELECT name FROM campaigns WHERE workspace_id=? AND json_extract(audience,'$.listId')=? AND status IN ('pending_approval','active','paused')", ws, p.id) ?? db.get("SELECT name FROM workflows WHERE workspace_id=? AND status='published' AND instr(draft,?)>0", ws, p.id);
    if (used) throw bad(`"${used.name}" uses this list.`);
    db.run('DELETE FROM lists WHERE id=?', p.id);
  });

  route('GET', '/w/:ws/suppressions', { scope: 'leads', query: z.object({ q: z.string().max(200).default(''), offset: z.coerce.number().int().min(0).default(0) }) }, ({ ws, q }) => ({ total: db.scalar('SELECT count(*) FROM suppressions WHERE workspace_id=? AND instr(value,?)>0', ws, q.q.toLowerCase()), rows: db.all('SELECT * FROM suppressions WHERE workspace_id=? AND instr(value,?)>0 ORDER BY created_at DESC, id LIMIT 100 OFFSET ?', ws, q.q.toLowerCase(), q.offset) }));
  // Agents may add to the list but never take anyone off it.
  route('POST', '/w/:ws/suppressions', { scope: 'execute', body: z.object({ values: z.array(z.string().max(254)).min(1).max(20_000), reason: z.string().max(100).default('manual') }) }, ({ ws, body, actor }) => db.tx(() => ({ added: body.values.filter((v) => v.trim()).reduce((n, v) => n + (C.suppress(ws, v, body.reason, actor.name, actor) ? 1 : 0), 0) })));
  route('DELETE', '/w/:ws/suppressions/:id', { scope: 'human', passcode: true, body: z.object({ justification: z.string().max(1000) }) }, ({ ws, p, body, actor }) => C.unsuppress(ws, p.id, body.justification, actor));

  const stage = z.object({ id: id.optional(), name: z.string().trim().min(1).max(60), kind: z.enum(['open', 'won', 'lost']), probability: z.number().min(0).max(100) });
  const pipeBody = z.object({ name: z.string().trim().min(1).max(80), stages: z.array(stage).min(2).max(20) });
  route('GET', '/w/:ws/pipelines', { scope: 'read' }, ({ ws }) => P.listPipelines(ws));
  route('POST', '/w/:ws/pipelines', { scope: 'human', body: pipeBody }, ({ ws, body }) => P.savePipeline(ws, null, body));
  route('PUT', '/w/:ws/pipelines/:id', { scope: 'human', body: pipeBody }, ({ ws, p, body }) => P.savePipeline(ws, p.id, body));
  route('DELETE', '/w/:ws/pipelines/:id', { scope: 'human' }, ({ ws, p }) => { owned('pipelines', ws, p.id, 'Pipeline'); if (db.scalar('SELECT count(*) FROM deals WHERE pipeline_id=?', p.id)) throw bad('Move or delete the deals in this pipeline first.'); if (db.scalar('SELECT count(*) FROM pipelines WHERE workspace_id=?', ws) < 2) throw bad('A workspace needs at least one pipeline.'); db.run('DELETE FROM pipelines WHERE id=?', p.id); });
  const dealBody = z.object({ contactId: id, stageId: id.optional(), title: z.string().trim().min(1).max(200), value: z.number().min(0).max(1e12).optional(), currency: z.string().regex(/^[A-Z]{3}$/).optional(), owner: z.string().max(100).optional(), expected_close: z.string().max(40).optional() });
  route('GET', '/w/:ws/deals', { scope: 'leads', query: z.object({ pipelineId: z.string().optional(), contactId: z.string().optional() }) }, ({ ws, q }) => P.listDeals(ws, q));
  route('POST', '/w/:ws/deals', { scope: 'execute', body: dealBody }, ({ ws, body, actor }) => P.createDeal(ws, body, actor));
  route('PATCH', '/w/:ws/deals/:id', { scope: 'human', body: dealBody.omit({ contactId: true }).partial().extend({ expected_close: z.string().max(40).nullish(), owner: z.string().max(100).nullish(), lostReason: z.string().max(300).optional() }) }, ({ ws, p, body, actor }) => db.tx(() => {
    const { stageId, lostReason, ...rest } = body;
    owned('deals', ws, p.id, 'Deal');
    if (Object.keys(rest).length) db.update('deals', p.id, { ...rest, updated_at: iso() });
    return stageId ? P.moveDeal(ws, p.id, stageId, actor, lostReason) : P.getDeal(ws, p.id);
  }));
  route('DELETE', '/w/:ws/deals/:id', { scope: 'human' }, ({ ws, p, actor }) => { const d = owned('deals', ws, p.id, 'Deal'); db.run('DELETE FROM deals WHERE id=?', p.id); audit(ws, actor, 'deal.deleted', 'deal', p.id, { title: d.title, value: d.value }); });

  route('GET', '/w/:ws/tasks', { scope: 'leads', query: z.object({ status: z.enum(['open', 'done']).default('open') }) }, ({ ws, q }) => db.all("SELECT t.*, c.first_name, c.last_name, c.email, c.company FROM tasks t LEFT JOIN contacts c ON c.id=t.contact_id WHERE t.workspace_id=? AND t.status=? AND t.kind<>'reminder' ORDER BY t.due_at IS NULL, t.due_at LIMIT 500", ws, q.status));
  const taskBody = z.object({ title: z.string().trim().min(1).max(300), body: z.string().max(5000).optional(), contactId: id.nullish(), due_at: z.iso.datetime({ offset: true }).nullish(), owner: z.string().max(100).optional() });
  route('POST', '/w/:ws/tasks', { scope: 'execute', body: taskBody }, ({ ws, body, actor }) => P.createTask(ws, body, actor));
  route('PATCH', '/w/:ws/tasks/:id', { scope: 'human', body: taskBody.omit({ contactId: true }).partial().extend({ status: z.enum(['open', 'done']).optional() }) }, ({ ws, p, body, actor }) => {
    const t = owned('tasks', ws, p.id, 'Task');
    db.update('tasks', t.id, { ...body, ...(body.status ? { completed_at: body.status === 'done' ? iso() : null } : {}) });
    if (body.due_at) db.run('UPDATE tasks SET reminded_at=NULL WHERE id=?', t.id);
    if (body.status === 'done' && t.status !== 'done' && t.contact_id) activity(ws, t.contact_id, 'task', `Finished: ${t.title}`, { taskId: t.id }, actor);
    return owned('tasks', ws, t.id, 'Task');
  });
  route('DELETE', '/w/:ws/tasks/:id', { scope: 'human' }, ({ ws, p }) => { owned('tasks', ws, p.id, 'Task'); db.run('DELETE FROM tasks WHERE id=?', p.id); });

  route('GET', '/w/:ws/search', { scope: 'leads', query: z.object({ q: z.string().trim().min(1).max(100) }) }, ({ ws, q }) => {
    const l = `%${q.q.replace(/[%_\\]/g, '\\$&')}%`;
    const by = (t: string, cols = 'id,name') => db.all(`SELECT ${cols} FROM ${t} WHERE workspace_id=? AND name LIKE ? ESCAPE '\\' ORDER BY name LIMIT 5`, ws, l);
    return { contacts: C.listContacts(ws, { q: q.q, limit: 8 }).rows.map((c: Row) => ({ id: c.id, name: C.contactName(c), detail: c.company || c.email })), campaigns: by('campaigns'), workflows: by('workflows'), forms: by('forms'),
      deals: db.all("SELECT id,title name,contact_id FROM deals WHERE workspace_id=? AND title LIKE ? ESCAPE '\\' LIMIT 5", ws, l), threads: db.all("SELECT id,subject name FROM threads WHERE workspace_id=? AND has_inbound=1 AND subject LIKE ? ESCAPE '\\' ORDER BY last_message_at DESC LIMIT 5", ws, l) };
  });
}
function deleteWithFiles(ws: string, ids: string[], actor: any) {
  const files = db.all('SELECT id FROM attachments WHERE workspace_id=? AND contact_id IN (SELECT value FROM json_each(?))', ws, JSON.stringify(ids));
  const n = C.deleteContacts(ws, ids, actor);
  for (const f of files) fs.rmSync(path.join(cfg.dataDir, 'files', f.id), { force: true });
  return n;
}
