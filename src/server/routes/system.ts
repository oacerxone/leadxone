import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { cfg, db, vault, audit, bad, getSetting, setSetting, workspace, type Actor } from '../ctx.ts';
import { iso, type Row } from '../db.ts';
import { COOKIE, csvReply, fileReply, id, route } from '../http.ts';
import { createToken, endSession, issueLoginCode, redeemLoginCode, setPasscode } from '../auth.ts';
import * as W from '../services/workspaces.ts';
import { assertSafePattern } from '../services/workspaces.ts';
import { publicAi } from '../services/ai.ts';
import { reschedule } from '../services/campaigns.ts';
import { unreadCount } from '../services/inbox.ts';
import { analytics, analyticsCsv, overview } from '../services/analytics.ts';
import { recommendations } from '../services/recommend.ts';
import { engine, emergencyStop, startEngine, stopEngine } from '../engine/worker.ts';
import { validZone, toCsv } from '../util.ts';
import { AGENT_SCOPES } from '../../shared/constants.ts';
import { getIntegration } from '../services/collector.ts';

declare const __VERSION__: string | undefined;
export const VERSION = typeof __VERSION__ === 'string' ? __VERSION__ : 'dev';
/** Credential references and internal state never leave the server. */
export const publicWorkspace = (w: Row) => ({ ...w, ai: publicAi(w.ai) });
async function upload(req: any): Promise<{ name: string; buf: Buffer; fields: Row }> {
  const f = await req.file();
  if (!f) throw bad('Choose a file.');
  const buf = await f.toBuffer();
  return { name: path.basename(f.filename || 'file'), buf, fields: Object.fromEntries(Object.entries(f.fields as Row).filter(([, v]: any) => v?.type === 'field').map(([k, v]: any) => [k, v.value])) };
}
export { upload };
const profile = z.object({ legalName: z.string().max(200), address: z.string().max(500), website: z.string().max(300), phone: z.string().max(60), contactEmail: z.string().max(254), description: z.string().max(4000), services: z.string().max(4000), tone: z.string().max(1000), timezone: z.string().refine(validZone, 'is not a known time zone'), currency: z.string().regex(/^[A-Z]{3}$/, 'is a three-letter code'), signature: z.string().max(5000) }).partial();

export function systemRoutes() {
  route('POST', '/auth/code', { scope: 'public', body: z.object({ key: z.string() }) }, ({ body }) => ({ code: issueLoginCode(body.key) }));
  route('POST', '/auth/session', { scope: 'public', body: z.object({ code: z.string().max(100) }) }, ({ body, reply }) => {
    reply.setCookie(COOKIE, redeemLoginCode(body.code), { path: '/', httpOnly: true, sameSite: 'strict', secure: cfg.publicOrigin.startsWith('https:'), maxAge: 30 * 86400 });
  });
  route('POST', '/auth/logout', { scope: 'human' }, ({ req, reply }) => { endSession(req.cookies[COOKIE]); reply.clearCookie(COOKIE, { path: '/' }); });
  route('GET', '/health', { scope: 'public' }, () => ({ ok: true, app: 'leadxone', version: VERSION }));
  route('GET', '/me', { scope: 'any' }, ({ actor }) => ({
    actor: { type: actor.type, name: actor.name, scopes: actor.scopes ?? null }, version: VERSION,
    workspaces: db.all('SELECT id,name,industry_key,branding FROM workspaces WHERE archived_at IS NULL ORDER BY created_at').filter((w) => !actor.workspaces || actor.workspaces.includes(w.id)),
    stopped: getSetting('emergencyStop', false), passcode: !!getSetting('passcode', null), publicOrigin: cfg.publicOrigin,
    // What an MCP client has to start. Under Electron the same program runs as plain Node.
    ...(actor.type === 'user' ? { cli: { command: process.execPath, entry: path.resolve(process.argv[1] ?? 'dist/cli.mjs'), port: cfg.port, env: process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {} } } : {}),
  }));
  route('POST', '/system/stop', { scope: 'execute' }, ({ actor }) => emergencyStop(true, actor));
  route('POST', '/system/resume', { scope: 'human', passcode: true }, ({ actor }) => emergencyStop(false, actor));
  route('GET', '/system/status', { scope: 'read' }, ({ actor }) => status(actor));
  route('PUT', '/system/settings', { scope: 'human', body: z.object({ autoBackup: z.boolean().optional() }) }, ({ body }) => { if (body.autoBackup !== undefined) setSetting('autoBackup', body.autoBackup); });
  route('PUT', '/system/passcode', { scope: 'human', body: z.object({ current: z.string().optional(), next: z.string().max(200).nullable() }) }, ({ body, actor }) => { setPasscode(body.current, body.next); audit(null, actor, body.next ? 'passcode.set' : 'passcode.removed'); });
  route('POST', '/system/shutdown', { scope: 'human' }, () => { setTimeout(() => process.emit('SIGTERM' as any), 100); });
  route('GET', '/system/diagnostics', { scope: 'human' }, () => diagnostics());

  route('GET', '/tokens', { scope: 'human' }, () => db.all('SELECT id,name,scopes,workspaces,created_at,last_used_at,expires_at,revoked_at FROM api_tokens ORDER BY created_at DESC').map((t) => ({ ...t, workspaces: t.workspaces.only })));
  route('POST', '/tokens', { scope: 'human', passcode: true, body: z.object({ name: z.string().min(1).max(80), scopes: z.array(z.enum(Object.keys(AGENT_SCOPES) as [string, ...string[]])).min(1), workspaces: z.array(id).nullable(), expiresInDays: z.number().int().min(1).max(3650).nullable().optional() }) }, ({ body, actor }) => createToken(actor, body));
  route('DELETE', '/tokens/:id', { scope: 'human' }, ({ p, actor }) => { db.run('UPDATE api_tokens SET revoked_at=? WHERE id=?', iso(), p.id); audit(null, actor, 'token.revoked', 'token', p.id); });

  route('POST', '/system/vault-key', { scope: 'human', passcode: true }, ({ actor }) => { audit(null, actor, 'vault.key_exported'); return { key: vault.exportKey() }; });
  route('PUT', '/system/vault-key', { scope: 'human', passcode: true, body: z.object({ key: z.string().regex(/^[A-Za-z0-9+/]{43}=$/, 'is not a Leadxone recovery key') }) }, async ({ body, actor }) => { await vault.importKey(body.key); audit(null, actor, 'vault.key_imported'); });

  route('GET', '/backups', { scope: 'human' }, () => ({ rows: W.listBackups(), auto: getSetting('autoBackup', true), keySource: vault.keySource, folder: path.join(cfg.dataDir, 'backups') }));
  route('POST', '/backups', { scope: 'human' }, async ({ actor }) => { const b = await W.createBackup(); audit(null, actor, 'backup.created', 'backup', b.name); return b; });
  route('GET', '/backups/:name', { scope: 'human' }, ({ p, reply }) => fileReply(reply, p.name, fs.createReadStream(W.backupPath(p.name)), 'application/zip'));
  route('DELETE', '/backups/:name', { scope: 'human' }, ({ p }) => fs.rmSync(W.backupPath(p.name)));
  const restore = async (buf: Buffer, actor: Actor) => { await stopEngine(); try { await W.restoreBackup(buf); audit(null, actor, 'backup.restored'); } finally { startEngine(); } };
  route('POST', '/backups/:name/restore', { scope: 'human', passcode: true }, ({ p, actor }) => restore(fs.readFileSync(W.backupPath(p.name)), actor));
  route('POST', '/backups/restore', { scope: 'human', passcode: true }, async ({ req, actor }) => restore((await upload(req)).buf, actor));

  route('GET', '/templates', { scope: 'read' }, () => W.listTemplates());
  route('GET', '/templates/:key', { scope: 'read' }, ({ p }) => W.getTemplate(p.key));
  route('PUT', '/templates', { scope: 'draft' }, ({ body, actor }) => W.saveTemplate(body, actor));
  route('DELETE', '/templates/:key', { scope: 'human' }, ({ p, actor }) => { if (W.getTemplate(p.key).builtin) throw bad('Built-in templates cannot be deleted.'); db.run('DELETE FROM industry_templates WHERE key=?', p.key); audit(null, actor, 'template.deleted', 'template', p.key); });

  route('POST', '/workspaces', { scope: 'human', body: z.object({ name: z.string().trim().min(1).max(100), industry: z.string().nullish(), profile: profile.optional(), branding: z.object({ color: z.string().regex(/^#[0-9a-fA-F]{6}$/) }).partial().optional() }) }, ({ body, actor }) => publicWorkspace(W.createWorkspace(body, actor)));
  route('POST', '/workspaces/import', { scope: 'human' }, async ({ req, actor }) => { const f = await upload(req); return publicWorkspace(W.importWorkspace(f.buf, f.fields.name || null, actor)); });
  route('GET', '/w/:ws', { scope: 'read' }, ({ ws }) => publicWorkspace(workspace(ws)));
  route('GET', '/w/:ws/badges', { scope: 'read' }, ({ ws }) => ({
    unread: unreadCount(ws), approvals: db.scalar("SELECT count(*) FROM approvals WHERE workspace_id=? AND status='pending'", ws), stopped: getSetting('emergencyStop', false), paused: !!workspace(ws).settings.paused,
    notifications: db.scalar('SELECT count(*) FROM notifications WHERE (workspace_id=? OR workspace_id IS NULL) AND read_at IS NULL', ws), tasks: db.scalar("SELECT count(*) FROM tasks WHERE workspace_id=? AND status='open' AND kind<>'reminder' AND due_at<=?", ws, iso()),
    problems: db.scalar("SELECT count(*) FROM email_accounts WHERE workspace_id=? AND status IN ('error','needs_credentials')", ws) + db.scalar("SELECT count(*) FROM integrations WHERE workspace_id=? AND status IN ('error','needs_credentials')", ws),
  }));
  const settings = z.object({ conversionGoals: z.array(z.object({ name: z.string().min(1).max(80), kind: z.enum(['stage', 'won']), stage: z.string().optional() })).max(10), scoring: z.array(z.object({ event: z.string().optional(), when: z.any().optional(), points: z.number().min(-100).max(100), label: z.string().max(80) })).max(50), qualifyScore: z.number().min(1).max(1000), qualification: z.string().max(2000), approvedHosts: z.array(z.string().regex(/^(?=.{1,253}$)([a-z0-9-]+\.)+[a-z]{2,}$/i, 'is not a host name')).max(50), tracking: z.object({ opens: z.boolean(), clicks: z.boolean() }), paused: z.boolean(), owners: z.array(z.string().max(100)).max(50),
    brand: z.object({ audience: z.string().max(2000), facts: z.string().max(6000), avoid: z.array(z.string().trim().min(1).max(100)).max(100), guidelines: z.string().max(20_000), questions: z.string().max(20_000), secondColor: z.union([z.literal(''), z.string().regex(/^#[0-9a-fA-F]{6}$/)]), bookingUrl: z.union([z.literal(''), z.url({ protocol: /^https$/ })]) }).partial() }).partial();
  route('PATCH', '/w/:ws', { scope: 'human', body: z.object({ name: z.string().trim().min(1).max(100), profile, branding: z.object({ color: z.string().regex(/^#[0-9a-fA-F]{6}$/), logoUrl: z.union([z.literal(''), z.url({ protocol: /^https$/ })]) }).partial(),
    compliance: z.object({ consentMode: z.enum(['legitimate_interest', 'opt_in']), regulated: z.boolean(), requireReviewer: z.boolean(), audienceStatement: z.string().max(500), contentRules: z.array(z.object({ pattern: z.string().min(1).max(200), message: z.string().max(300), block: z.boolean().optional() })).max(50), adCategories: z.array(z.enum(['HOUSING', 'EMPLOYMENT', 'FINANCIAL_PRODUCTS_SERVICES', 'ISSUES_ELECTIONS_POLITICS'])), notes: z.string().max(2000) }).partial(),
    limits: z.object({ workspaceDailyEmails: z.number().int().min(1).max(1_000_000), window: z.object({ days: z.array(z.number().int().min(1).max(7)).min(1), start: z.string().regex(/^\d\d:\d\d$/), end: z.string().regex(/^\d\d:\d\d$/) }).nullable(), maxAdDailyBudget: z.number().min(0).max(1e6), maxAdTotalDaily: z.number().min(0).max(1e7) }).partial(), settings }).partial() }, ({ ws, body, actor }) => {
    const w = workspace(ws), patch: Row = { updated_at: iso() };
    body.compliance?.contentRules?.forEach((r) => assertSafePattern(r.pattern));
    const win = body.limits?.window; if (win && win.start >= win.end) throw bad('The sending window must end after it starts.');
    if (body.name) patch.name = body.name;
    for (const k of ['profile', 'branding', 'compliance', 'limits', 'settings'] as const) if (body[k]) patch[k] = { ...w[k], ...body[k] };
    db.update('workspaces', ws, patch);
    if (body.limits?.window !== undefined || body.profile?.timezone) reschedule(ws);
    audit(ws, actor, 'workspace.updated', 'workspace', ws, { sections: Object.keys(body) });
    return publicWorkspace(workspace(ws));
  });
  route('DELETE', '/w/:ws', { scope: 'human', passcode: true, body: z.object({ name: z.string() }) }, ({ ws, body, actor }) => W.deleteWorkspace(ws, body.name, actor));
  route('POST', '/w/:ws/duplicate', { scope: 'human', body: z.object({ name: z.string().trim().min(1).max(100), contacts: z.boolean().default(false) }) }, ({ ws, body, actor }) => publicWorkspace(W.duplicateWorkspace(ws, body.name, body.contacts, actor)));
  route('GET', '/w/:ws/export', { scope: 'human' }, ({ ws, actor, reply }) => fileReply(reply, `${workspace(ws).name}.leadxone.zip`, W.exportWorkspace(ws, actor), 'application/zip'));

  route('GET', '/w/:ws/overview', { scope: 'leads' }, ({ ws }) => overview(ws, iso(Date.now() - 7 * 864e5)));
  const range = z.object({ from: z.iso.datetime(), to: z.iso.datetime() }).refine((r) => r.from < r.to, 'The end must be after the start.');
  route('GET', '/w/:ws/analytics', { scope: 'read', query: range }, ({ ws, q }) => analytics(ws, q.from, q.to));
  route('GET', '/w/:ws/analytics.csv', { scope: 'read', query: range }, ({ ws, q, reply }) => csvReply(reply, `report-${q.from.slice(0, 10)}-${q.to.slice(0, 10)}.csv`, analyticsCsv(ws, q.from, q.to)));
  route('GET', '/w/:ws/recommendations', { scope: 'read' }, ({ ws }) => recommendations(ws));
  route('GET', '/w/:ws/notifications', { scope: 'read' }, ({ ws }) => db.all('SELECT * FROM notifications WHERE workspace_id=? OR workspace_id IS NULL ORDER BY created_at DESC LIMIT 100', ws));
  route('POST', '/w/:ws/notifications/read', { scope: 'human', body: z.object({ ids: z.array(id).optional() }) }, ({ ws, body }) => { db.run('UPDATE notifications SET read_at=? WHERE (workspace_id=? OR workspace_id IS NULL) AND read_at IS NULL AND (? IS NULL OR id IN (SELECT value FROM json_each(?)))', iso(), ws, body.ids ? 1 : null, JSON.stringify(body.ids ?? [])); });
  route('GET', '/w/:ws/audit', { scope: 'human', query: z.object({ limit: z.coerce.number().max(1000).default(200), action: z.string().optional() }) }, ({ ws, q }) => db.all("SELECT * FROM audit_log WHERE (workspace_id=? OR workspace_id IS NULL) AND (? IS NULL OR action LIKE ?||'%') ORDER BY created_at DESC LIMIT ?", ws, q.action, q.action, q.limit));
  route('GET', '/w/:ws/audit.csv', { scope: 'human' }, ({ ws, reply }) => csvReply(reply, 'audit-log.csv', toCsv(['Time', 'Actor', 'Type', 'Action', 'Entity', 'Id', 'Detail'], db.all('SELECT * FROM audit_log WHERE workspace_id=? ORDER BY created_at', ws).map((a) => [a.created_at, a.actor, a.actor_type, a.action, a.entity, a.entity_id, JSON.stringify(a.detail ?? {})]))));
  route('PUT', '/w/:ws/custom-fields', { scope: 'draft', body: z.object({ key: z.string().regex(/^[a-z][a-z0-9_]{0,59}$/, 'uses lower-case letters, numbers and underscores'), label: z.string().min(1).max(80), type: z.enum(['text', 'number', 'date', 'select']), options: z.array(z.string().max(80)).max(50).nullish() }) }, ({ ws, body }) => {
    const cur = db.get('SELECT id FROM custom_fields WHERE workspace_id=? AND key=?', ws, body.key);
    if (cur) db.update('custom_fields', cur.id, { label: body.label, type: body.type, options: body.options ?? null }); else db.run('INSERT INTO custom_fields VALUES(?,?,?,?,?,?,?)', `fld_${body.key}_${Date.now().toString(36)}`, ws, body.key, body.label, body.type, body.options ?? null, 50);
  });
  route('DELETE', '/w/:ws/custom-fields/:key', { scope: 'human' }, ({ ws, p }) => { db.run('DELETE FROM custom_fields WHERE workspace_id=? AND key=?', ws, p.key); });
  /** Small lists that forms, filters and the workflow editor need. */
  route('GET', '/w/:ws/refs', { scope: 'read' }, ({ ws }) => ({
    accounts: db.all('SELECT id,name,from_email,provider,status FROM email_accounts WHERE workspace_id=? ORDER BY created_at', ws), lists: db.all('SELECT id,name,kind FROM lists WHERE workspace_id=? ORDER BY name', ws),
    tags: db.all('SELECT t.name, count(ct.contact_id) n FROM tags t LEFT JOIN contact_tags ct ON ct.tag_id=t.id WHERE t.workspace_id=? GROUP BY t.id ORDER BY t.name', ws), campaigns: db.all('SELECT id,name,status FROM campaigns WHERE workspace_id=? ORDER BY updated_at DESC', ws),
    forms: db.all('SELECT id,name,status FROM forms WHERE workspace_id=? ORDER BY name', ws), webhooks: db.all('SELECT id,name FROM webhooks WHERE workspace_id=? ORDER BY name', ws),
    pipelines: db.all('SELECT id,name FROM pipelines WHERE workspace_id=? ORDER BY position', ws), stages: db.all('SELECT s.id,s.name,s.kind,s.pipeline_id,s.probability FROM stages s JOIN pipelines p ON p.id=s.pipeline_id WHERE s.workspace_id=? ORDER BY p.position,s.position', ws),
    fields: db.all('SELECT key,label,type,options FROM custom_fields WHERE workspace_id=? ORDER BY position,label', ws), owners: workspace(ws).settings.owners ?? [],
    meta: getIntegration(ws, 'meta') ? { status: getIntegration(ws, 'meta')!.status, forms: getIntegration(ws, 'meta')!.sync_state.formNames ?? [] } : null,
  }));
}

function status(actor: Actor) {
  const only = actor.workspaces ? JSON.stringify(actor.workspaces) : null;
  const n = (s: string) => db.scalar(`${s} AND (? IS NULL OR workspace_id IN (SELECT value FROM json_each(?)))`, only, only);
  return {
    version: VERSION, engine: { running: engine.running, startedAt: engine.startedAt, lastTick: engine.lastTick ? iso(engine.lastTick) : null }, stopped: getSetting('emergencyStop', false), now: iso(),
    jobs: { queued: n("SELECT count(*) FROM jobs WHERE status='queued'"), running: n("SELECT count(*) FROM jobs WHERE status='running'"), failed: n("SELECT count(*) FROM jobs WHERE status='failed'") },
    messages: { queued: n("SELECT count(*) FROM messages WHERE status='queued'"), unknown: n("SELECT count(*) FROM messages WHERE status='unknown'") },
    downtime: db.all('SELECT started_at,ended_at,kind FROM downtime ORDER BY started_at DESC LIMIT 20'),
    note: 'Automation runs only while this computer is on, awake and Leadxone is running. Overdue work continues at the normal pace when it is back.',
  };
}
const age = (at: string | null) => { const m = Math.round((Date.now() - Date.parse(at ?? iso())) / 60_000); return m < 120 ? `${m} minutes` : m < 2880 ? `${Math.round(m / 60)} hours` : `${Math.round(m / 1440)} days`; };
function diagnostics() {
  const checks: { name: string; ok: boolean; detail: string; fix?: string }[] = [];
  const add = (name: string, ok: boolean, detail: string, fix?: string) => checks.push({ name, ok, detail, ...(ok ? {} : { fix }) });
  const ic = db.get('PRAGMA quick_check')?.quick_check;
  add('Database', ic === 'ok', ic === 'ok' ? `Intact, ${(fs.statSync(db.file).size / 1048576).toFixed(1)} MB, schema ${db.scalar('SELECT MAX(version) FROM schema_migrations')}` : String(ic), 'Restore the latest backup in Settings, Backups.');
  add('Automation engine', engine.running && Date.now() - engine.lastTick < 10_000, engine.running ? `Running for ${age(engine.startedAt)}` : 'Not running', 'Restart Leadxone.');
  let free = 0; try { const s = fs.statfsSync(cfg.dataDir); free = s.bavail * s.bsize; } catch { /* unsupported */ }
  add('Free disk space', free > 1e9, `${(free / 1e9).toFixed(1)} GB free`, 'Free up space. Leadxone needs room for its database and backups.');
  add('Credential protection', vault.keySource === 'keychain', vault.keySource === 'keychain' ? 'The encryption key is in the operating system’s credential store' : 'The encryption key is in a file beside the database', `${process.platform === 'linux' ? 'Install a Secret Service provider such as gnome-keyring. ' : ''}Only your user account can read the file. Anyone who copies the whole data folder also has the key.`);
  add('Network access', ['127.0.0.1', 'localhost', '::1'].includes(cfg.host), `Listening on ${cfg.host}:${cfg.port}`, 'Leadxone is reachable from the network. Put it behind HTTPS with authentication, see SECURITY.md.');
  const last = W.listBackups()[0];
  add('Backups', !!last && Date.now() - Date.parse(last.created_at) < 3 * 864e5, last ? `The latest is ${age(last.created_at)} old` : 'No backup yet', 'Create one in Settings, Backups.');
  for (const a of db.all('SELECT a.name,a.status,a.last_error,w.name ws FROM email_accounts a JOIN workspaces w ON w.id=a.workspace_id')) add(`Email: ${a.name} (${a.ws})`, a.status === 'ready' && !a.last_error, a.last_error ?? a.status, 'Open Integrations and test the connection.');
  for (const i of db.all('SELECT i.name,i.status,i.last_error,w.name ws FROM integrations i JOIN workspaces w ON w.id=i.workspace_id')) add(`${i.name} (${i.ws})`, i.status === 'ready', i.last_error ?? i.status, 'Open Integrations and test the connection.');
  return { checks, system: { version: VERSION, node: process.version, platform: `${process.platform} ${os.release()} ${process.arch}`, dataDir: cfg.dataDir, memoryMb: Math.round(process.memoryUsage().rss / 1048576) } };
}
