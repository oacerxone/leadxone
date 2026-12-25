import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { migrations } from './migrations.ts';

export type Row = Record<string, any>;
type Param = SQLInputValue | boolean | undefined | object;

/** Injectable clock so delays and schedules can be tested. */
export const clock = { now: () => Date.now() };
export const iso = (ms = clock.now()) => new Date(ms).toISOString();

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
/** Prefixed, globally unique, time-ordered id. Prefixes make ids safe to remap on workspace import. */
export function newId(prefix: string) {
  let t = Date.now(), head = '';
  for (let i = 0; i < 9; i++) { head = ALPHABET[t % 32] + head; t = Math.floor(t / 32); }
  let tail = '';
  for (const b of randomBytes(14)) tail += ALPHABET[b % 32];
  return `${prefix}_${head}${tail}`;
}

/** Columns stored as JSON text; parsed on every read. */
const JSON_COLUMNS = new Set([
  'profile', 'branding', 'compliance', 'limits', 'ai', 'custom', 'source_detail', 'options', 'filter', 'data', 'mapping',
  'stats', 'config', 'sync_state', 'audience', 'schedule', 'settings', 'spec', 'draft', 'trigger', 'context', 'input',
  'output', 'fields', 'attribution', 'content', 'payload', 'detail', 'scopes', 'workspaces', 'definition', 'refs', 'doc', 'result', 'domain_check',
]);

function encode(v: Param): SQLInputValue {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'object' && !(v instanceof Uint8Array)) return JSON.stringify(v);
  return v as SQLInputValue;
}
function decode(row: any): Row {
  const out: Row = {};
  for (const k in row) {
    const v = row[k];
    out[k] = typeof v === 'string' && JSON_COLUMNS.has(k) ? safeJson(v) : v;
  }
  return out;
}
const safeJson = (v: string) => { try { return JSON.parse(v); } catch { return v; } };

export class Db {
  raw!: DatabaseSync;
  private depth = 0;
  readonly file: string;
  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'leadxone.db');
    this.open();
  }
  open() {
    this.raw = new DatabaseSync(this.file);
    this.raw.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    this.migrate();
  }
  private migrate() {
    this.raw.exec('CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY, name TEXT, applied_at TEXT)');
    const current = Number((this.raw.prepare('SELECT COALESCE(MAX(version),0) v FROM schema_migrations').get() as any).v);
    if (current > migrations.length) {
      throw new Error(`This data was written by a newer Leadxone (schema ${current}, this build knows ${migrations.length}). Update the application.`);
    }
    if (current > 0 && current < migrations.length) {
      this.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      fs.copyFileSync(this.file, path.join(path.dirname(this.file), 'backups', `pre-migration-${current}-${Date.now()}.db`));
    }
    migrations.slice(current).forEach((m, i) => {
      this.tx(() => {
        this.raw.exec(m.sql);
        this.run('INSERT INTO schema_migrations VALUES(?,?,?)', current + i + 1, m.name, iso());
      });
    });
  }
  all(sql: string, ...p: Param[]): Row[] { return this.raw.prepare(sql).all(...p.map(encode)).map(decode); }
  get(sql: string, ...p: Param[]): Row | undefined {
    const r = this.raw.prepare(sql).get(...p.map(encode));
    return r ? decode(r) : undefined;
  }
  run(sql: string, ...p: Param[]) { return Number(this.raw.prepare(sql).run(...p.map(encode)).changes); }
  scalar<T = number>(sql: string, ...p: Param[]): T {
    const r = this.raw.prepare(sql).get(...p.map(encode)) as any;
    return (r ? Object.values(r)[0] : null) as T;
  }
  insert(table: string, values: Record<string, Param>) {
    const keys = Object.keys(values).filter((k) => values[k] !== undefined);
    this.run(`INSERT INTO ${table}(${keys.join(',')}) VALUES(${keys.map(() => '?').join(',')})`, ...keys.map((k) => values[k]));
    return values;
  }
  /** Callers must pass keys from a validated object, never raw request keys. */
  update(table: string, id: string, values: Record<string, Param>, ws?: string) {
    const keys = Object.keys(values).filter((k) => values[k] !== undefined);
    if (!keys.length) return 0;
    return this.run(`UPDATE ${table} SET ${keys.map((k) => `${k}=?`).join(',')} WHERE id=?${ws === undefined ? '' : ' AND workspace_id=?'}`,
      ...keys.map((k) => values[k]), id, ...(ws === undefined ? [] : [ws]));
  }
  /** Re-entrant transaction: nested calls use savepoints. */
  tx<T>(fn: () => T): T {
    const d = this.depth++;
    this.raw.exec(d ? `SAVEPOINT s${d}` : 'BEGIN IMMEDIATE');
    try {
      const r = fn();
      if (r instanceof Promise) throw new Error('tx callback must be synchronous');
      this.raw.exec(d ? `RELEASE s${d}` : 'COMMIT');
      return r;
    } catch (e) {
      this.raw.exec(d ? `ROLLBACK TO s${d}; RELEASE s${d}` : 'ROLLBACK');
      throw e;
    } finally { this.depth--; }
  }
  close() { this.raw.close(); }
}
