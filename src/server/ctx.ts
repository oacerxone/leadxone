import { Db, iso, newId, type Row } from './db.ts';
import { Vault } from './vault.ts';
import type { Config } from './config.ts';

/** One running service per process. These are live bindings, set by `initContext`. */
export let cfg: Config;
export let db: Db;
export let vault: Vault;

export async function initContext(config: Config) {
  cfg = config;
  db = new Db(config.dataDir);
  try {
    vault = await new Vault(db, config.dataDir, config.keychain).init();
  } catch (error) {
    db.close();
    throw error;
  }
}

export class AppError extends Error {
  constructor(public status: number, message: string, public code = 'error', public details?: unknown) { super(message); }
}
export const bad = (m: string, details?: unknown) => new AppError(400, m, 'invalid', details);
export const notFound = (what: string) => new AppError(404, `${what} not found.`, 'not_found');
export const conflict = (m: string) => new AppError(409, m, 'conflict');
export const forbidden = (m: string) => new AppError(403, m, 'forbidden');

export interface Actor { type: 'user' | 'agent' | 'system' | 'public'; name: string; scopes?: string[]; workspaces?: string[] | null }
export const SYSTEM: Actor = { type: 'system', name: 'Leadxone' };

export function audit(ws: string | null, actor: Actor, action: string, entity?: string, entityId?: string, detail?: object) {
  db.insert('audit_log', { id: newId('aud'), workspace_id: ws, actor: actor.name, actor_type: actor.type, action, entity, entity_id: entityId, detail, created_at: iso() });
}
export function activity(ws: string, contactId: string, type: string, title: string, data?: object, actor: Actor = SYSTEM) {
  const now = iso();
  db.insert('activities', { id: newId('act'), workspace_id: ws, contact_id: contactId, type, title, data, actor: actor.name, created_at: now });
  db.run('UPDATE contacts SET last_activity_at=? WHERE id=? AND workspace_id=?', now, contactId, ws);
}
export function notify(ws: string | null, level: 'info' | 'success' | 'warning' | 'error', title: string, body?: string, link?: string, dedupe?: string) {
  db.run('INSERT INTO notifications(id,workspace_id,level,title,body,link,dedupe_key,created_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(dedupe_key) DO NOTHING',
    newId('ntf'), ws, level, title, body, link, dedupe, iso());
}
/** Fetch a row and prove it belongs to the workspace. Table names are literals from our own code. */
export function owned(table: string, ws: string, id: string, label: string): Row {
  const r = db.get(`SELECT * FROM ${table} WHERE id=? AND workspace_id=?`, id, ws);
  if (!r) throw notFound(label);
  return r;
}
export function getSetting<T>(key: string, fallback: T): T {
  const r = db.get('SELECT value FROM settings WHERE key=?', key);
  return r ? (JSON.parse(r.value) as T) : fallback;
}
export function setSetting(key: string, value: unknown) {
  db.run('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, JSON.stringify(value));
}
export function workspace(ws: string): Row {
  const r = db.get('SELECT * FROM workspaces WHERE id=?', ws);
  if (!r) throw notFound('Workspace');
  return r;
}
