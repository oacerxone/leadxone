import { db, owned, activity, audit, bad, conflict, SYSTEM, workspace, type Actor } from '../ctx.ts';
import { iso, newId, type Row } from '../db.ts';
import type { Cell } from '../office.ts';
import { normEmail, normPhone, validZone, domainOf, path, toCsv } from '../util.ts';
import { emit } from '../engine/events.ts';
import type { Condition } from '../../shared/workflow.ts';
import { LIFECYCLES } from '../../shared/constants.ts';

const TEXT = ['first_name', 'last_name', 'company', 'title', 'location', 'industry', 'service_interest', 'website', 'owner'] as const;
const COLUMNS = ['email', 'phone', 'timezone', ...TEXT] as const;
export interface ContactInput { [k: string]: any; custom?: Record<string, any> }

/** Keep known columns only, normalised. Unknown keys are dropped, never interpolated into SQL. */
export function cleanContact(input: ContactInput): Row {
  const out: Row = {};
  if ('email' in input) {
    const e = normEmail(input.email);
    if (!e && String(input.email ?? '').trim()) throw bad(`"${String(input.email).slice(0, 80)}" is not a valid email address.`);
    out.email = e;
  }
  if ('phone' in input) out.phone = normPhone(input.phone);
  if ('timezone' in input) out.timezone = validZone(input.timezone) ? input.timezone : null;
  for (const k of TEXT) if (k in input) out[k] = String(input[k] ?? '').trim().slice(0, 300) || null;
  if (input.full_name && !out.first_name) {
    const [first, ...rest] = String(input.full_name).trim().split(/\s+/);
    out.first_name = first?.slice(0, 300) || null;
    if (!out.last_name) out.last_name = rest.join(' ').slice(0, 300) || null;
  }
  if (input.custom && typeof input.custom === 'object') {
    out.custom = Object.fromEntries(Object.entries(input.custom).slice(0, 100).map(([k, v]) => [k.slice(0, 60), typeof v === 'string' ? v.slice(0, 4000) : v]));
  }
  return out;
}
export const contactName = (c: Row) => [c.first_name, c.last_name].filter(Boolean).join(' ') || c.email || c.phone || c.company || 'Unnamed contact';
export const getContact = (ws: string, id: string) => owned('contacts', ws, id, 'Contact');

export function findMatch(ws: string, email: string | null, phone: string | null): Row | undefined {
  if (email) return db.get('SELECT * FROM contacts WHERE workspace_id=? AND email=?', ws, email) ?? (phone ? db.get('SELECT * FROM contacts WHERE workspace_id=? AND phone=? AND email IS NULL', ws, phone) : undefined);
  return phone ? db.get('SELECT * FROM contacts WHERE workspace_id=? AND phone=?', ws, phone) : undefined;
}

export interface UpsertOptions { source: string; sourceDetail?: object; actor?: Actor; mode?: 'fill' | 'overwrite' | 'skip'; tags?: string[]; quiet?: boolean }
/** The single way contacts enter the system. Matches on email, then phone. */
export function upsertContact(ws: string, input: ContactInput, o: UpsertOptions): { contact: Row; created: boolean; changed: boolean } {
  return db.tx(() => {
    const data = cleanContact(input);
    if (!data.email && !data.phone && !data.first_name && !data.company) throw bad('A contact needs at least an email, phone, name or company.');
    const existing = findMatch(ws, data.email ?? null, data.phone ?? null);
    const now = iso();
    if (existing) {
      const patch: Row = {};
      if (o.mode !== 'skip') for (const k of COLUMNS) if (data[k] && data[k] !== existing[k] && (o.mode === 'overwrite' || !existing[k])) patch[k] = data[k];
      if (data.custom && o.mode !== 'skip') patch.custom = o.mode === 'overwrite' ? { ...existing.custom, ...data.custom } : { ...data.custom, ...existing.custom };
      const changed = Object.keys(patch).some((k) => JSON.stringify(patch[k]) !== JSON.stringify(existing[k]));
      const contact = changed ? applyUpdate(ws, existing, patch) : existing;
      if (o.tags?.length) setTags(ws, existing.id, o.tags, []);
      return { contact, created: false, changed };
    }
    const id = newId('ct');
    const suppressed = data.email ? isSuppressed(ws, data.email) : null;
    db.insert('contacts', { id, workspace_id: ws, ...data, custom: data.custom ?? {}, source: o.source, source_detail: o.sourceDetail ?? {}, consent: suppressed ? 'withdrawn' : 'unknown', created_at: now, updated_at: now });
    activity(ws, id, 'created', 'Contact created', { source: o.source, ...(o.sourceDetail ?? {}) }, o.actor);
    if (o.tags?.length) setTags(ws, id, o.tags, []);
    const contact = getContact(ws, id);
    rescoreFields(ws, {}, contact);
    if (!o.quiet) emit(ws, 'contact_created', { contactId: id, source: o.source });
    return { contact: getContact(ws, id), created: true, changed: true };
  });
}
function applyUpdate(ws: string, before: Row, patch: Row) {
  db.update('contacts', before.id, { ...patch, updated_at: iso() }, ws);
  const after = getContact(ws, before.id);
  rescoreFields(ws, before, after);
  return getContact(ws, before.id);
}
export function updateContact(ws: string, id: string, input: ContactInput, actor: Actor) {
  return db.tx(() => {
    const before = getContact(ws, id);
    const patch = cleanContact(input);
    if (patch.email && patch.email !== before.email && db.get('SELECT 1 FROM contacts WHERE workspace_id=? AND email=? AND id<>?', ws, patch.email, id)) throw conflict('Another contact already uses that email. Merge them instead.');
    if (patch.email && patch.email !== before.email) patch.email_status = 'unknown';
    if (patch.custom) patch.custom = { ...before.custom, ...patch.custom };
    const after = applyUpdate(ws, before, patch);
    const changed = Object.keys(patch).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
    if (changed.length) activity(ws, id, 'updated', `Updated ${changed.join(', ').replaceAll('_', ' ')}`, undefined, actor);
    if (input.lifecycle && input.lifecycle !== before.lifecycle) setLifecycle(ws, id, input.lifecycle, actor);
    if (typeof input.score === 'number' && input.score !== before.score) changeScore(ws, id, input.score - before.score, 'Set by hand', actor);
    return getContact(ws, id);
  });
}

/* ---------- scoring and lifecycle ---------- */
export function matches(c: Condition, data: any, tags: string[] = []): boolean {
  if (c.op === 'has_tag' || c.op === 'not_has_tag') {
    const has = tags.some((t) => t.toLowerCase() === String(c.value ?? '').toLowerCase());
    return c.op === 'has_tag' ? has : !has;
  }
  const raw = path(data, c.field);
  const v = raw === undefined || raw === null ? '' : typeof raw === 'object' ? JSON.stringify(raw) : String(raw);
  const a = v.toLowerCase(), b = String(c.value ?? '').toLowerCase();
  switch (c.op) {
    case 'equals': return a === b;
    case 'not_equals': return a !== b;
    case 'contains': return b !== '' && a.includes(b);
    case 'not_contains': return !a.includes(b);
    case 'gt': return v !== '' && Number(v) > Number(b);
    case 'lt': return v !== '' && Number(v) < Number(b);
    case 'exists': return v !== '';
    case 'not_exists': return v === '';
  }
}
interface ScoreRule { event?: string; when?: Condition; points: number; label: string }
const rules = (ws: string): ScoreRule[] => workspace(ws).settings.scoring ?? [];
function rescoreFields(ws: string, before: Row, after: Row) {
  const delta: ScoreRule[] = [];
  for (const r of rules(ws)) {
    if (!r.when) continue;
    const was = before.id ? matches(r.when, before) : false, is = matches(r.when, after);
    if (was !== is) delta.push({ ...r, points: is ? r.points : -r.points });
  }
  const total = delta.reduce((s, r) => s + r.points, 0);
  if (total) changeScore(ws, after.id, total, delta.map((r) => r.label).join(', '));
}
export function scoreEvent(ws: string, contactId: string, event: string) {
  for (const r of rules(ws)) if (r.event === event) changeScore(ws, contactId, r.points, r.label);
}
export function changeScore(ws: string, id: string, delta: number, reason: string, actor: Actor = SYSTEM): number {
  const c = getContact(ws, id);
  const score = Math.max(0, Math.min(1000, Math.round(c.score + delta)));
  if (score === c.score) return score;
  db.run('UPDATE contacts SET score=?, updated_at=? WHERE id=? AND workspace_id=?', score, iso(), id, ws);
  activity(ws, id, 'score', `Score ${c.score} to ${score}`, { reason }, actor);
  if (score > c.score) emit(ws, 'score_reached', { contactId: id, from: c.score, to: score });
  const q = workspace(ws).settings.qualifyScore;
  if (q && score >= q && c.score < q) raiseLifecycle(ws, id, 'qualified');
  return score;
}
export function setLifecycle(ws: string, id: string, lifecycle: string, actor: Actor = SYSTEM) {
  if (!(LIFECYCLES as readonly string[]).includes(lifecycle)) throw bad('Unknown lead status.');
  const c = getContact(ws, id);
  if (c.lifecycle === lifecycle) return;
  const now = iso();
  db.run('UPDATE contacts SET lifecycle=?, updated_at=?, qualified_at=CASE WHEN ? IN (\'qualified\',\'customer\') THEN COALESCE(qualified_at,?) ELSE qualified_at END, converted_at=CASE WHEN ?=\'customer\' THEN COALESCE(converted_at,?) ELSE converted_at END, lost_at=CASE WHEN ?=\'lost\' THEN ? ELSE NULL END WHERE id=? AND workspace_id=?',
    lifecycle, now, lifecycle, now, lifecycle, now, lifecycle, now, id, ws);
  activity(ws, id, 'lifecycle', `Status changed to ${lifecycle}`, { from: c.lifecycle }, actor);
}
/** Automatic changes only ever move a lead forward, and never reopen a lost one. */
export function raiseLifecycle(ws: string, id: string, to: string) {
  const order = ['new', 'engaged', 'interested', 'qualified', 'customer'];
  const cur = getContact(ws, id).lifecycle;
  if (cur !== 'lost' && order.indexOf(to) > order.indexOf(cur)) setLifecycle(ws, id, to);
}

/* ---------- tags and lists ---------- */
export const tagsOf = (id: string) => db.all('SELECT t.name FROM contact_tags ct JOIN tags t ON t.id=ct.tag_id WHERE ct.contact_id=? ORDER BY t.name', id).map((r) => r.name as string);
export function setTags(ws: string, contactId: string, add: string[], remove: string[], actor: Actor = SYSTEM) {
  getContact(ws, contactId);
  const added: string[] = [];
  for (const raw of add) {
    const name = raw.trim().slice(0, 60);
    if (!name) continue;
    db.run('INSERT INTO tags VALUES(?,?,?) ON CONFLICT DO NOTHING', newId('tag'), ws, name);
    if (db.run('INSERT OR IGNORE INTO contact_tags SELECT ?, id FROM tags WHERE workspace_id=? AND name=?', contactId, ws, name)) added.push(name);
  }
  for (const name of remove) db.run('DELETE FROM contact_tags WHERE contact_id=? AND tag_id IN (SELECT id FROM tags WHERE workspace_id=? AND name=?)', contactId, ws, name.trim());
  if (added.length) activity(ws, contactId, 'tag', `Tagged ${added.join(', ')}`, undefined, actor);
}

const COLUMN_FILTERS = new Set<string>([...COLUMNS, 'lifecycle', 'score', 'source', 'consent', 'email_status', 'created_at', 'last_activity_at']);
export interface ContactQuery { q?: string; lifecycle?: string; source?: string; tag?: string; listId?: string; conditions?: Condition[]; match?: 'all' | 'any'; view?: string; ids?: string[] }
function conditionSql(c: Condition): { sql: string; args: any[] } {
  if (c.op === 'has_tag' || c.op === 'not_has_tag') {
    return { sql: `c.id ${c.op === 'has_tag' ? '' : 'NOT '}IN (SELECT ct.contact_id FROM contact_tags ct JOIN tags t ON t.id=ct.tag_id WHERE t.workspace_id=c.workspace_id AND t.name=?)`, args: [String(c.value ?? '')] };
  }
  const key = c.field.replace(/^contact\./, '');
  const args: any[] = [];
  let col: string;
  if (COLUMN_FILTERS.has(key)) col = `c.${key}`;
  else if (/^custom\.[\w -]{1,60}$/.test(key)) { col = 'json_extract(c.custom, ?)'; args.push(`$."${key.slice(7)}"`); }
  else throw bad(`Cannot filter on "${c.field}".`);
  const v = c.value ?? '';
  const like = (s: unknown) => `%${String(s).replace(/[%_\\]/g, '\\$&')}%`;
  switch (c.op) {
    case 'equals': return { sql: `COALESCE(CAST(${col} AS TEXT),'') = ? COLLATE NOCASE`, args: [...args, String(v)] };
    case 'not_equals': return { sql: `COALESCE(CAST(${col} AS TEXT),'') <> ? COLLATE NOCASE`, args: [...args, String(v)] };
    case 'contains': return { sql: `${col} LIKE ? ESCAPE '\\'`, args: [...args, like(v)] };
    case 'not_contains': return { sql: `COALESCE(${col},'') NOT LIKE ? ESCAPE '\\'`, args: [...args, like(v)] };
    case 'gt': case 'lt': {
      const s = c.op === 'gt' ? '>' : '<';
      return key.endsWith('_at') ? { sql: `${col} ${s} ?`, args: [...args, String(v)] } : { sql: `CAST(${col} AS REAL) ${s} ?`, args: [...args, Number(v)] };
    }
    case 'exists': return { sql: `COALESCE(${col},'') <> ''`, args };
    default: return { sql: `COALESCE(${col},'') = ''`, args };
  }
}
const VIEWS: Record<string, string> = {
  new: "c.lifecycle='new'", interested: "c.lifecycle='interested'", qualified: "c.lifecycle='qualified'", converted: "c.lifecycle='customer'", lost: "c.lifecycle='lost'",
  replied: "EXISTS(SELECT 1 FROM messages m WHERE m.contact_id=c.id AND m.direction='in')",
  followups: "EXISTS(SELECT 1 FROM tasks t WHERE t.contact_id=c.id AND t.status='open')",
};
export function buildWhere(ws: string, f: ContactQuery): { where: string; args: any[] } {
  const parts = ['c.workspace_id=?'], args: any[] = [ws];
  const add = (sql: string, ...a: any[]) => { parts.push(sql); args.push(...a); };
  for (const word of (f.q ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 6)) {
    const l = `%${word.replace(/[%_\\]/g, '\\$&')}%`;
    add(`(c.first_name LIKE ? ESCAPE '\\' OR c.last_name LIKE ? ESCAPE '\\' OR c.email LIKE ? ESCAPE '\\' OR c.company LIKE ? ESCAPE '\\' OR c.phone LIKE ? ESCAPE '\\')`, l, l, l, l, l);
  }
  if (f.lifecycle) add('c.lifecycle=?', f.lifecycle);
  if (f.source) add('c.source=?', f.source);
  if (f.tag) { const x = conditionSql({ field: 'tag', op: 'has_tag', value: f.tag }); add(x.sql, ...x.args); }
  if (f.view && VIEWS[f.view]) add(VIEWS[f.view]);
  if (f.ids) add(`c.id IN (${f.ids.map(() => '?').join(',') || "''"})`, ...f.ids);
  if (f.listId) {
    const l = owned('lists', ws, f.listId, 'List');
    if (l.kind === 'static') add('c.id IN (SELECT contact_id FROM list_members WHERE list_id=?)', l.id);
    else { const s = buildWhere(ws, l.filter ?? {}); add(`(${s.where})`, ...s.args); }
  }
  if (f.conditions?.length) {
    const cs = f.conditions.map(conditionSql);
    add(`(${cs.map((c) => c.sql).join(f.match === 'any' ? ' OR ' : ' AND ')})`, ...cs.flatMap((c) => c.args));
  }
  return { where: parts.join(' AND '), args };
}
const SORTS: Record<string, string> = { created_at: 'c.created_at', score: 'c.score', name: "COALESCE(c.first_name,c.email,c.phone,'')", company: 'c.company', last_activity_at: 'c.last_activity_at' };
export function listContacts(ws: string, f: ContactQuery & { sort?: string; dir?: string; limit?: number; offset?: number }) {
  const { where, args } = buildWhere(ws, f);
  const total = db.scalar(`SELECT count(*) FROM contacts c WHERE ${where}`, ...args);
  const rows = db.all(`SELECT c.*, (SELECT group_concat(t.name, char(31)) FROM contact_tags ct JOIN tags t ON t.id=ct.tag_id WHERE ct.contact_id=c.id AND t.workspace_id=c.workspace_id) tag_names
    FROM contacts c WHERE ${where} ORDER BY ${SORTS[f.sort ?? ''] ?? 'c.created_at'} ${f.dir === 'asc' ? 'ASC' : 'DESC'}, c.id LIMIT ? OFFSET ?`, ...args, Math.min(f.limit ?? 50, 500), f.offset ?? 0);
  return { total, rows: rows.map(({ tag_names, ...r }) => ({ ...r, tags: tag_names ? tag_names.split('\x1f') : [] })) };
}
export function inList(ws: string, listId: string, contactId: string) {
  const { where, args } = buildWhere(ws, { listId, ids: [contactId] });
  return db.scalar(`SELECT count(*) FROM contacts c WHERE ${where}`, ...args) > 0;
}
export function contactIds(ws: string, f: ContactQuery): string[] {
  const { where, args } = buildWhere(ws, f);
  return db.all(`SELECT c.id FROM contacts c WHERE ${where} ORDER BY c.created_at, c.rowid`, ...args).map((r) => r.id);
}
export function exportTable(ws: string, f: ContactQuery) {
  const { where, args } = buildWhere(ws, f);
  const fields = db.all('SELECT key,label FROM custom_fields WHERE workspace_id=? ORDER BY position', ws);
  const cols = [...COLUMNS, 'lifecycle', 'score', 'source', 'consent', 'created_at'];
  const rows = db.all(`SELECT c.* FROM contacts c WHERE ${where} ORDER BY c.created_at, c.rowid`, ...args);
  return { columns: [...cols, 'tags', ...fields.map((x) => x.label as string)], rows: rows.map((r) => [...cols.map((k) => r[k]), tagsOf(r.id).join('; '), ...fields.map((x) => { const v = r.custom?.[x.key]; return v !== null && typeof v === 'object' ? JSON.stringify(v) : v; })]) as Cell[][] };
}
export function exportCsv(ws: string, f: ContactQuery) { const t = exportTable(ws, f); return { count: t.rows.length, csv: toCsv(t.columns, t.rows) }; }

/* ---------- suppression and consent ---------- */
export function isSuppressed(ws: string, email: string | null | undefined): Row | null {
  const e = normEmail(email);
  if (!e) return null;
  return db.get("SELECT * FROM suppressions WHERE workspace_id=? AND ((kind='email' AND value=?) OR (kind='domain' AND value=?))", ws, e, domainOf(e)) ?? null;
}
/** Records the suppression and stops everything already scheduled for that address. */
export function suppress(ws: string, value: string, reason: string, source: string, actor: Actor = SYSTEM) {
  return db.tx(() => {
    const email = normEmail(value);
    const domain = value.trim().toLowerCase().replace(/^@/, '');
    if (!email && !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) throw bad('Enter an email address or a domain.');
    const isNew = db.run('INSERT INTO suppressions VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING', newId('sup'), ws, email ? 'email' : 'domain', email ?? domain, reason, source, iso());
    const affected = email ? db.all('SELECT * FROM contacts WHERE workspace_id=? AND email=?', ws, email) : db.all("SELECT * FROM contacts WHERE workspace_id=? AND email LIKE ?", ws, `%@${domain}`);
    for (const c of affected) {
      db.run("UPDATE contacts SET consent='withdrawn' WHERE id=?", c.id);
      stopEnrollments(ws, c.id, reason === 'bounce' ? 'bounced' : 'unsubscribed', reason);
      if (isNew) {
        recordConsent(ws, c.id, c.email, 'withdrawn', reason, source);
        activity(ws, c.id, 'suppressed', reason === 'bounce' ? 'Address bounced; no more email will be sent' : 'Will not be emailed again', { reason, source }, actor);
      }
    }
    if (isNew) audit(ws, actor, 'suppression.added', 'suppression', undefined, { value: email ?? domain, reason, source });
    return !!isNew;
  });
}
export function unsuppress(ws: string, id: string, justification: string, actor: Actor) {
  const s = owned('suppressions', ws, id, 'Suppression');
  if (justification.trim().length < 10) throw bad('Say why this person may be emailed again, for example how and when they opted back in.');
  db.run('DELETE FROM suppressions WHERE id=?', id);
  audit(ws, actor, 'suppression.removed', 'suppression', id, { value: s.value, reason: s.reason, justification });
}
export function recordConsent(ws: string, contactId: string | null, email: string | null, status: 'granted' | 'withdrawn', basis: string, source: string, evidence?: string) {
  db.insert('consents', { id: newId('con'), workspace_id: ws, contact_id: contactId, email, status, basis, source, evidence, created_at: iso() });
  if (contactId && !(status === 'granted' && isSuppressed(ws, email))) db.run('UPDATE contacts SET consent=? WHERE id=? AND workspace_id=?', status, contactId, ws);
}
export function stopEnrollments(ws: string, contactId: string, status: string, reason: string) {
  db.run("UPDATE enrollments SET status=?, stop_reason=?, next_at=NULL, updated_at=? WHERE workspace_id=? AND contact_id=? AND status='active'", status, reason, iso(), ws, contactId);
  db.run("UPDATE messages SET status='cancelled', error=? WHERE workspace_id=? AND contact_id=? AND status='queued' AND kind IN ('campaign','workflow')", `Cancelled: ${reason}`, ws, contactId);
}

/* ---------- merge and delete ---------- */
export function mergeContacts(ws: string, keepId: string, dropId: string, actor: Actor) {
  if (keepId === dropId) throw bad('Choose two different contacts.');
  return db.tx(() => {
    const keep = getContact(ws, keepId), drop = getContact(ws, dropId);
    const patch: Row = { custom: { ...drop.custom, ...keep.custom }, score: Math.max(keep.score, drop.score) };
    for (const k of COLUMNS) if (!keep[k] && drop[k]) patch[k] = drop[k];
    if (keep.consent !== 'withdrawn' && drop.consent === 'withdrawn' && !keep.email) patch.consent = 'withdrawn';
    for (const t of ['activities', 'notes', 'attachments', 'tasks', 'deals', 'messages', 'threads', 'form_submissions', 'consents', 'workflow_runs']) db.run(`UPDATE ${t} SET contact_id=? WHERE contact_id=? AND workspace_id=?`, keepId, dropId, ws);
    for (const t of ['enrollments', 'list_members', 'contact_tags']) db.run(`UPDATE OR IGNORE ${t} SET contact_id=? WHERE contact_id=?`, keepId, dropId);
    db.run('DELETE FROM contacts WHERE id=?', dropId);
    db.update('contacts', keepId, { ...patch, updated_at: iso() }, ws);
    activity(ws, keepId, 'merged', `Merged with ${contactName(drop)}`, { email: drop.email }, actor);
    audit(ws, actor, 'contact.merged', 'contact', keepId, { merged: dropId });
    return getContact(ws, keepId);
  });
}
/** Removes personal data. The suppression entry stays, so the address is not mailed if it is imported again. */
export function deleteContacts(ws: string, ids: string[], actor: Actor) {
  return db.tx(() => {
    let n = 0;
    for (const id of ids) {
      const c = getContact(ws, id);
      db.run('DELETE FROM workflow_runs WHERE contact_id=? AND workspace_id=?', id, ws);
      db.run('UPDATE consents SET email=NULL, evidence=NULL WHERE contact_id=?', id);
      n += db.run('DELETE FROM contacts WHERE id=?', c.id);
    }
    audit(ws, actor, 'contact.deleted', 'contact', undefined, { count: n });
    return n;
  });
}
export function timeline(ws: string, id: string, limit = 200) {
  getContact(ws, id);
  const a = db.all('SELECT id,type,title,data,actor,created_at FROM activities WHERE contact_id=? ORDER BY created_at DESC, id DESC LIMIT ?', id, limit);
  const m = db.all("SELECT id, CASE direction WHEN 'in' THEN 'email_in' ELSE 'email_out' END type, subject title, status, substr(text,1,400) preview, thread_id, simulated, COALESCE(sent_at,created_at) created_at FROM messages WHERE contact_id=? AND status<>'draft' ORDER BY created_at DESC LIMIT ?", id, limit)
    .map((x) => ({ id: x.id, type: x.type, title: x.title, created_at: x.created_at, actor: '', data: { status: x.status, preview: x.preview, threadId: x.thread_id, simulated: !!x.simulated } }));
  const n = db.all('SELECT id, body, actor, created_at FROM notes WHERE contact_id=?', id).map((x) => ({ id: x.id, type: 'note', title: x.body, created_at: x.created_at, actor: x.actor, data: null }));
  return [...a, ...m, ...n].sort((x: any, y: any) => (x.created_at < y.created_at ? 1 : -1)).slice(0, limit);
}
