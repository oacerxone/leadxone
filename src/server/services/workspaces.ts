import { zipSync, unzipSync, strToU8, strFromU8 } from 'fflate';
import { backup as sqliteBackup } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { cfg, db, vault, audit, bad, notFound, workspace, SYSTEM, type Actor } from '../ctx.ts';
import { iso, newId, Db, type Row } from '../db.ts';
import { builtinTemplates } from '../../../templates/index.ts';
import { industryTemplate, type IndustryTemplate } from '../../shared/template.ts';
import { savePipeline } from './crm.ts';
import { saveForm } from './forms.ts';
import { createWorkflow } from './workflows.ts';
import { deleteLogoFile, isLogoId, logoOf } from './brand.ts';
import { removeFiles } from './report.ts';

export const DEFAULT_COMPLIANCE = { consentMode: 'legitimate_interest', contentRules: [], adCategories: [], notes: '', regulated: false, requireReviewer: false };
export const DEFAULT_LIMITS = { workspaceDailyEmails: 300, window: { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' }, maxAdDailyBudget: 50, maxAdTotalDaily: 150 };

/* ---------- industry templates ---------- */
export function seedTemplates() {
  for (const raw of builtinTemplates) {
    const t = industryTemplate.parse(raw);
    db.run(`INSERT INTO industry_templates VALUES(?,?,?,1,?,?,?,?) ON CONFLICT(key) DO UPDATE SET name=excluded.name, version=excluded.version, definition=excluded.definition, updated_at=excluded.updated_at
      WHERE industry_templates.builtin=1 AND industry_templates.version<excluded.version`, newId('tpl'), t.key, t.name, t.version, t, iso(), iso());
  }
}
export const listTemplates = () => db.all('SELECT * FROM industry_templates ORDER BY builtin DESC, name').map(({ definition, ...r }) => ({ ...r, description: definition.description, stages: definition.pipeline.stages.length, workflows: definition.workflows.length }));
export function getTemplate(key: string): Row { const t = db.get('SELECT * FROM industry_templates WHERE key=? OR id=?', key, key); if (!t) throw notFound('Industry template'); return t; }
export function assertSafePattern(p: string) {
  // Nested quantifiers can make a pattern take exponential time.
  if (/[+*}]\s*\)\s*[+*{]/.test(p)) throw bad(`The pattern "${p}" is too complex.`);
  try { new RegExp(p, 'i'); } catch { throw bad(`The pattern "${p}" is not valid.`); }
}
export function saveTemplate(input: unknown, actor: Actor) {
  const t = industryTemplate.parse(input);
  t.compliance.contentRules.forEach((r) => assertSafePattern(r.pattern));
  const keys = new Set(t.emailTemplates.map((e) => e.key));
  for (const c of t.campaigns) for (const s of c.steps) if (!keys.has(s.template)) throw bad(`Campaign "${c.name}" uses an email template that does not exist: ${s.template}`);
  const cur = db.get('SELECT * FROM industry_templates WHERE key=?', t.key);
  if (cur?.builtin) throw bad('Built-in templates cannot be changed. Save it under a different key.');
  if (cur) db.update('industry_templates', cur.id, { name: t.name, version: cur.version + 1, definition: t, updated_at: iso() });
  else db.insert('industry_templates', { id: newId('tpl'), key: t.key, name: t.name, builtin: 0, version: 1, definition: t, created_at: iso(), updated_at: iso() });
  audit(null, actor, 'template.saved', 'template', t.key);
  return getTemplate(t.key);
}

/* ---------- workspaces ---------- */
export interface WorkspaceInput { name: string; industry?: string | null; profile?: Row; branding?: Row; withExamples?: boolean }
export function createWorkspace(i: WorkspaceInput, actor: Actor = SYSTEM) {
  return db.tx(() => {
    const id = newId('ws'), now = iso();
    const t: IndustryTemplate | null = i.industry ? getTemplate(i.industry).definition : null;
    db.insert('workspaces', { id, name: i.name.trim(), industry_key: t?.key, profile: { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, currency: 'USD', ...i.profile }, branding: { color: '#1f4fd8', ...i.branding },
      compliance: { ...DEFAULT_COMPLIANCE, ...(t?.compliance ?? {}) }, limits: DEFAULT_LIMITS, ai: { provider: 'none' }, created_at: now, updated_at: now,
      settings: { scoring: t?.scoring ?? [], qualifyScore: t?.qualifyScore ?? 50, qualification: t?.qualification ?? '', conversionGoals: t?.conversionGoals ?? [], approvedHosts: [] } });
    if (t) applyTemplate(id, t, actor);
    else savePipeline(id, null, { name: 'Sales', stages: [{ name: 'New', kind: 'open', probability: 10 }, { name: 'In progress', kind: 'open', probability: 50 }, { name: 'Won', kind: 'won', probability: 100 }, { name: 'Lost', kind: 'lost', probability: 0 }] });
    audit(id, actor, 'workspace.created', 'workspace', id, { industry: t?.key });
    return workspace(id);
  });
}
/** Adds a template's assets as editable copies. Everything arrives as a draft. */
export function applyTemplate(ws: string, t: IndustryTemplate, actor: Actor) {
  t.contactFields.forEach((f, position) => db.run('INSERT INTO custom_fields VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING', newId('fld'), ws, f.key, f.label, f.type, f.options ?? null, position));
  const pipe = savePipeline(ws, null, t.pipeline);
  const now = iso();
  for (const e of t.emailTemplates) db.insert('email_templates', { id: newId('etp'), workspace_id: ws, name: e.name, subject: e.subject, html: e.html, created_at: now, updated_at: now });
  for (const c of t.campaigns) {
    const cid = newId('cmp');
    db.insert('campaigns', { id: cid, workspace_id: ws, name: c.name, objective: c.objective, settings: { stopOnReply: true }, created_by: 'Industry template', created_at: now, updated_at: now });
    c.steps.forEach((s, position) => {
      const e = t.emailTemplates.find((x) => x.key === s.template)!;
      db.insert('campaign_steps', { id: newId('stp'), workspace_id: ws, campaign_id: cid, position, delay_hours: s.delay_hours, subject: e.subject, html: e.html, same_thread: position > 0 });
    });
  }
  const base = [{ key: 'full_name', label: 'Full name', type: 'text', required: true, width: 'full' }, { key: 'email', label: 'Email', type: 'email', required: true, width: 'half' }, { key: 'phone', label: 'Phone', type: 'tel', required: false, width: 'half' }];
  for (const f of t.forms) {
    const extra = f.fields.flatMap((k) => { const d = t.contactFields.find((x) => x.key === k); return d ? [{ key: `custom.${k}`, label: d.label, type: d.type, required: false, width: 'half', options: d.options }] : []; });
    saveForm(ws, null, { name: f.name, status: 'active', fields: [...base, ...extra, { key: 'message', label: 'Message', type: 'textarea', required: false, width: 'full' }, { key: 'consent', label: 'You may email me about your products and services. I can unsubscribe at any time.', type: 'consent', required: false, width: 'full' }] as any, settings: {} }, actor);
  }
  for (const w of t.workflows) {
    const spec = structuredClone(w);
    for (const n of spec.nodes) if (String(n.config.stageId ?? '').startsWith('stage:')) n.config.stageId = pipe.stages.find((s: Row) => s.name === n.config.stageId.slice(6))?.id ?? '';
    createWorkflow(ws, spec, { ...actor, name: 'Industry template' });
  }
}
export function deleteWorkspace(ws: string, confirmName: string, actor: Actor) {
  const w = workspace(ws);
  if (confirmName !== w.name) throw bad('Type the workspace name exactly to delete it.');
  const files = db.all('SELECT id FROM attachments WHERE workspace_id=?', ws);
  // Deals reference stages without cascade, so remove them first.
  db.tx(() => { db.run('DELETE FROM deals WHERE workspace_id=?', ws); db.run('DELETE FROM workspaces WHERE id=?', ws); audit(null, actor, 'workspace.deleted', 'workspace', ws, { name: w.name }); });
  deleteLogoFile(w.branding.logoFile);
  removeFiles(ws);
  for (const f of files) fs.rmSync(path.join(cfg.dataDir, 'files', f.id), { force: true });
}

/* ---------- export, import, duplicate ---------- */
/** Parents before children so foreign keys hold on import. */
const TABLES = ['custom_fields', 'contacts', 'tags', 'lists', 'activities', 'notes', 'attachments', 'tasks', 'pipelines', 'stages', 'deals', 'suppressions', 'consents', 'imports', 'email_accounts', 'email_templates',
  'campaigns', 'campaign_steps', 'enrollments', 'threads', 'messages', 'workflows', 'workflow_versions', 'webhooks', 'forms', 'form_submissions', 'landing_pages', 'integrations', 'ad_campaigns', 'ad_insights', 'sheet_sources'];
const CONFIG_ONLY = new Set(['custom_fields', 'pipelines', 'stages', 'email_templates', 'campaigns', 'campaign_steps', 'workflows', 'forms', 'landing_pages', 'lists']);
const LINKS = { contact_tags: 'contact_id IN (SELECT id FROM contacts WHERE workspace_id=?)', list_members: 'list_id IN (SELECT id FROM lists WHERE workspace_id=?)', sheet_rows: 'source_id IN (SELECT id FROM sheet_sources WHERE workspace_id=?)' };

export function dumpWorkspace(ws: string, o: { contacts: boolean }) {
  const w = workspace(ws);
  const tables: Record<string, Row[]> = {};
  for (const t of TABLES) if (o.contacts || CONFIG_ONLY.has(t)) tables[t] = db.all(`SELECT * FROM ${t} WHERE workspace_id=?`, ws);
  if (o.contacts) for (const [t, where] of Object.entries(LINKS)) tables[t] = db.all(`SELECT * FROM ${t} WHERE ${where}`, ws);
  return { format: 'leadxone-workspace', formatVersion: 1, schema: db.scalar('SELECT MAX(version) FROM schema_migrations'), exportedAt: iso(), workspace: w, tables };
}
export function exportWorkspace(ws: string, actor: Actor): Buffer {
  const files: Record<string, Uint8Array> = { 'workspace.json': strToU8(JSON.stringify(dumpWorkspace(ws, { contacts: true }))) };
  for (const a of db.all('SELECT id FROM attachments WHERE workspace_id=?', ws)) {
    const f = path.join(cfg.dataDir, 'files', a.id);
    if (fs.existsSync(f)) files[`files/${a.id}`] = fs.readFileSync(f);
  }
  const logo = logoFiles(ws); Object.assign(files, logo);
  audit(ws, actor, 'workspace.exported', 'workspace', ws);
  return Buffer.from(zipSync(files));
}
function logoFiles(ws: string): Record<string, Uint8Array> { const id = workspace(ws).branding.logoFile, l = logoOf(workspace(ws)); return l ? { [`files/${id}`]: l.data } : {}; }
/** Loads a dump as a new workspace. Every id is replaced, everything live is put back to draft or paused, and no credentials travel. */
export function loadWorkspace(dump: any, name: string | null, actor: Actor, files: Record<string, Uint8Array> = {}) {
  if (dump?.format !== 'leadxone-workspace' || dump.formatVersion !== 1) throw bad('This is not a Leadxone workspace file.');
  if (dump.schema > db.scalar('SELECT MAX(version) FROM schema_migrations')) throw bad('This file comes from a newer version of Leadxone. Update first.');
  const ids = new Map<string, string>([[dump.workspace.id, newId('ws')]]);
  for (const rows of Object.values(dump.tables) as Row[][]) for (const r of rows) if (typeof r.id === 'string' && /^[a-z]+_[0-9a-z]{20,30}$/.test(r.id)) ids.set(r.id, newId(r.id.split('_')[0]));
  const logo = dump.workspace.branding?.logoFile;
  if (isLogoId(logo)) ids.set(logo, newId('brd'));
  const text = JSON.stringify(dump).replace(/\b[a-z]+_[0-9a-z]{20,30}\b/g, (m) => ids.get(m) ?? m);
  const d = JSON.parse(text);
  if (d.workspace.branding && !isLogoId(logo)) delete d.workspace.branding.logoFile;
  const ws = d.workspace.id as string;
  return db.tx(() => {
    const now = iso();
    const pick = (table: string, r: Row) => { const cols = new Set(db.all(`PRAGMA table_info(${table})`).map((c) => c.name)); return Object.fromEntries(Object.entries(r).filter(([k]) => cols.has(k))); };
    db.insert('workspaces', { ...pick('workspaces', d.workspace), name: name ?? d.workspace.name, created_at: now, updated_at: now, archived_at: null, ai: { provider: 'none' }, settings: { ...d.workspace.settings, approvedHosts: [] } });
    for (const t of [...TABLES, ...Object.keys(LINKS)]) for (const raw of d.tables[t] ?? []) {
      const r = pick(t, raw);
      if ('workspace_id' in r) r.workspace_id = ws;
      if ('secret_id' in r && r.provider !== 'sandbox') { r.secret_id = null; r.status = 'needs_credentials'; }
      if (t === 'workflows') { if (r.status !== 'draft') r.status = r.version ? 'paused' : 'draft'; if (!d.tables.workflow_versions) { r.version = 0; r.status = 'draft'; } r.next_at = null; }
      if (t === 'campaigns') { if (['active', 'scheduled', 'pending_approval'].includes(r.status)) r.status = d.tables.enrollments ? 'paused' : 'draft'; if (!d.tables.enrollments) r.status = 'draft'; r.approved_hash = null; if (!d.tables.email_accounts) r.account_id = null; if (!d.tables.contacts) r.audience = {}; }
      if (t === 'messages') { r.track_token = null; r.idempotency_key = r.idempotency_key ? `imported:${r.id}` : null; if (['queued', 'sending', 'unknown'].includes(r.status)) r.status = 'cancelled'; }
      if (t === 'tasks') r.dedupe_key = null;
      if (t === 'sheet_sources') r.status = 'paused';
      // The copy must not write to the files of the original.
      if (t === 'integrations' && r.provider === 'google') r.config = { ...r.config, files: {}, auto: [] };
      if (t === 'forms') r.key = `f${randomBytes(12).toString('hex')}`;
      if (t === 'webhooks') r.key = randomBytes(18).toString('hex');
      db.insert(t, r);
    }
    for (const [name, data] of Object.entries(files)) {
      const id = ids.get(name.replace(/^files\//, ''));
      if (id) fs.writeFileSync(path.join(cfg.dataDir, 'files', id), data, { mode: 0o600 });
    }
    audit(ws, actor, 'workspace.imported', 'workspace', ws);
    return workspace(ws);
  });
}
export function importWorkspace(buf: Buffer, name: string | null, actor: Actor) {
  let files: Record<string, Uint8Array>, total = 0;
  try { files = unzipSync(buf, { filter: (f) => { total += f.originalSize; if (total > 2e9) throw new Error('too large'); return f.name === 'workspace.json' || /^files\/[a-z]+_[0-9a-z]+$/.test(f.name); } }); } catch { throw bad('The file is damaged or is not a workspace export.'); }
  if (!files['workspace.json']) throw bad('This is not a Leadxone workspace file.');
  const { 'workspace.json': main, ...rest } = files;
  let dump; try { dump = JSON.parse(strFromU8(main)); } catch { throw bad('The workspace file is damaged.'); }
  return loadWorkspace(dump, name, actor, rest);
}
export const duplicateWorkspace = (ws: string, name: string, contacts: boolean, actor: Actor) => {
  const dump = dumpWorkspace(ws, { contacts });
  // History belongs to the original. A copy with contacts keeps people and suppression, not conversations.
  if (contacts) for (const t of ['messages', 'threads', 'enrollments', 'activities', 'attachments', 'form_submissions', 'workflow_versions', 'ad_insights', 'ad_campaigns']) delete dump.tables[t];
  return loadWorkspace(JSON.parse(JSON.stringify(dump)), name, actor, logoFiles(ws));
};

/* ---------- full backup ---------- */
const backupDir = () => path.join(cfg.dataDir, 'backups');
export async function createBackup(label = 'manual') {
  const name = `leadxone-${iso().replace(/[:.]/g, '-')}-${label}.zip`;
  const tmp = path.join(backupDir(), `tmp-${newId('b')}.db`);
  await sqliteBackup(db.raw, tmp);
  try {
    const files: Record<string, Uint8Array> = { 'leadxone.db': fs.readFileSync(tmp), 'manifest.json': strToU8(JSON.stringify({ format: 'leadxone-backup', createdAt: iso(), schema: db.scalar('SELECT MAX(version) FROM schema_migrations'), vaultKey: vault.keySource })) };
    const dir = path.join(cfg.dataDir, 'files');
    for (const f of fs.readdirSync(dir)) if (!f.startsWith('.')) files[`files/${f}`] = fs.readFileSync(path.join(dir, f));
    fs.writeFileSync(path.join(backupDir(), name), zipSync(files, { level: 3 }), { mode: 0o600 });
  } finally { fs.rmSync(tmp, { force: true }); }
  return { name };
}
export const listBackups = () => fs.readdirSync(backupDir()).filter((f) => /^leadxone-.*\.zip$/.test(f)).map((name) => { const s = fs.statSync(path.join(backupDir(), name)); return { name, size: s.size, created_at: s.mtime.toISOString() }; }).sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
export function backupPath(name: string) {
  if (!/^leadxone-[\w-]+\.zip$/.test(name)) throw bad('Unknown backup.');
  const p = path.join(backupDir(), name);
  if (!fs.existsSync(p)) throw notFound('Backup');
  return p;
}
/** Verifies the file, keeps a safety copy of current data, then swaps the database. The engine must be stopped by the caller. */
export async function restoreBackup(buf: Buffer) {
  let files: Record<string, Uint8Array>;
  try { files = unzipSync(buf); } catch { throw bad('The backup file is damaged.'); }
  if (!files['leadxone.db'] || !files['manifest.json'] || JSON.parse(strFromU8(files['manifest.json'])).format !== 'leadxone-backup') throw bad('This is not a Leadxone backup.');
  const probe = fs.mkdtempSync(path.join(backupDir(), 'probe-'));
  try {
    fs.writeFileSync(path.join(probe, 'leadxone.db'), files['leadxone.db']);
    fs.mkdirSync(path.join(probe, 'backups'));
    const t = new Db(probe);
    const ok = t.get('PRAGMA integrity_check')?.integrity_check === 'ok';
    t.close();
    if (!ok) throw bad('The database inside this backup is damaged.');
  } catch (e) { if ((e as any).status) throw e; throw bad(`This backup cannot be opened: ${(e as Error).message}`); } finally { fs.rmSync(probe, { recursive: true, force: true }); }
  await createBackup('before-restore');
  const optOuts = db.all('SELECT * FROM suppressions');
  db.close();
  for (const s of ['-wal', '-shm']) fs.rmSync(db.file + s, { force: true });
  fs.writeFileSync(db.file, files['leadxone.db'], { mode: 0o600 });
  for (const [n, data] of Object.entries(files)) if (/^files\/[a-z]+_[0-9a-z]+$/.test(n)) fs.writeFileSync(path.join(cfg.dataDir, n), data, { mode: 0o600 });
  db.open();
  // Work that was live at backup time may already have happened since. Hold it for a person.
  db.tx(() => {
    // Anyone who opted out after the backup was made stays opted out.
    for (const s of optOuts) if (db.get('SELECT 1 FROM workspaces WHERE id=?', s.workspace_id) && db.run('INSERT INTO suppressions VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING', s.id, s.workspace_id, s.kind, s.value, s.reason, s.source, s.created_at)) stopSuppressed(s);
    db.run("UPDATE campaigns SET status='paused' WHERE status='active'");
    db.run("UPDATE workflows SET status='paused' WHERE status='published'");
    db.run("UPDATE messages SET status='unknown', error='Restored from backup; may have been sent already' WHERE status IN ('queued','sending')");
    db.run("UPDATE jobs SET status='cancelled' WHERE status IN ('queued','running')");
  });
}
function stopSuppressed(s: Row) {
  for (const c of s.kind === 'email' ? db.all('SELECT id FROM contacts WHERE workspace_id=? AND email=?', s.workspace_id, s.value) : db.all('SELECT id FROM contacts WHERE workspace_id=? AND email LIKE ?', s.workspace_id, `%@${s.value}`)) {
    db.run("UPDATE contacts SET consent='withdrawn' WHERE id=?", c.id);
    db.run("UPDATE enrollments SET status='unsubscribed', stop_reason=?, next_at=NULL WHERE contact_id=? AND status='active'", s.reason, c.id);
  }
}
