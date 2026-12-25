import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { cfg, db, audit, AppError, bad, forbidden, getSetting, setSetting, type Actor } from './ctx.ts';
import { iso, newId, clock } from './db.ts';
import { AGENT_SCOPES } from '../shared/constants.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const same = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

/**
 * The launcher proves it runs as the data owner by reading this file, and trades it for a
 * single-use sign-in link. The browser never sees the launcher key itself.
 */
export function launcherKey() {
  const file = path.join(cfg.dataDir, 'launcher.key');
  if (!fs.existsSync(file)) fs.writeFileSync(file, randomBytes(32).toString('hex'), { mode: 0o600 });
  return fs.readFileSync(file, 'utf8').trim();
}
const codes = new Map<string, number>();
export function issueLoginCode(key: string) {
  if (!same(key, launcherKey())) throw new AppError(401, 'Launcher key is not valid.', 'unauthorized');
  const code = randomBytes(24).toString('base64url');
  for (const [c, exp] of codes) if (exp < Date.now()) codes.delete(c);
  codes.set(code, Date.now() + 5 * 60_000);
  return code;
}
export function redeemLoginCode(code: string) {
  const exp = codes.get(code);
  codes.delete(code);
  if (!exp || exp < Date.now()) throw new AppError(401, 'This sign-in link has expired. Open Leadxone from its launcher again.', 'unauthorized');
  const token = randomBytes(32).toString('base64url');
  db.insert('sessions', { id: sha(token), created_at: iso(), expires_at: iso(clock.now() + 30 * 864e5), last_seen_at: iso() });
  db.run('DELETE FROM sessions WHERE expires_at<?', iso());
  return token;
}
export function sessionActor(token: string | undefined): Actor | null {
  if (!token) return null;
  return db.get('SELECT id FROM sessions WHERE id=? AND expires_at>?', sha(token), iso()) ? { type: 'user', name: 'You' } : null;
}
export function endSession(token: string | undefined) { if (token) db.run('DELETE FROM sessions WHERE id=?', sha(token)); }

export function createToken(actor: Actor, input: { name: string; scopes: string[]; workspaces: string[] | null; expiresInDays?: number | null }) {
  const bogus = input.scopes.filter((s) => !(s in AGENT_SCOPES));
  if (bogus.length) throw bad(`Unknown permission: ${bogus.join(', ')}`);
  const token = `lx_${randomBytes(32).toString('base64url')}`;
  const id = newId('tok');
  db.insert('api_tokens', { id, name: input.name, hash: sha(token), scopes: input.scopes, workspaces: { only: input.workspaces }, created_at: iso(),
    expires_at: input.expiresInDays ? iso(clock.now() + input.expiresInDays * 864e5) : null });
  audit(null, actor, 'token.created', 'token', id, { name: input.name, scopes: input.scopes, workspaces: input.workspaces });
  return { id, token };
}
export function tokenActor(token: string): Actor | null {
  const r = db.get('SELECT * FROM api_tokens WHERE hash=? AND revoked_at IS NULL', sha(token));
  if (!r || (r.expires_at && r.expires_at < iso())) return null;
  db.run('UPDATE api_tokens SET last_used_at=? WHERE id=?', iso(), r.id);
  return { type: 'agent', name: r.name, scopes: r.scopes, workspaces: r.workspaces.only };
}

/** Optional passcode for high-impact approvals, so an unlocked computer alone is not enough. */
export function setPasscode(current: string | undefined, next: string | null) {
  if (getSetting('passcode', null)) checkPasscode(current);
  if (next === null) return setSetting('passcode', null);
  if (next.length < 6) throw bad('Use at least 6 characters.');
  const salt = randomBytes(16).toString('hex');
  setSetting('passcode', { salt, hash: scryptSync(next, salt, 32).toString('hex') });
}
let failures = 0, lockedUntil = 0;
export function checkPasscode(given: string | undefined) {
  const p = getSetting<{ salt: string; hash: string } | null>('passcode', null);
  if (!p) return;
  if (Date.now() < lockedUntil) throw new AppError(429, 'Too many wrong passcodes. Try again in a minute.', 'locked');
  if (!given) throw new AppError(403, 'Enter your approval passcode.', 'passcode_required');
  if (!same(scryptSync(given, p.salt, 32).toString('hex'), p.hash)) {
    if (++failures >= 5) { failures = 0; lockedUntil = Date.now() + 60_000; }
    throw new AppError(403, 'That passcode is not right.', 'passcode_required');
  }
  failures = 0;
}
export function requireScope(actor: Actor, scope: string) {
  if (actor.type === 'user') return;
  if (scope === 'human') throw forbidden('Only a person signed in to Leadxone can do this. Request approval instead.');
  if (!actor.scopes?.includes(scope)) throw forbidden(`This access key does not have the "${scope}" permission.`);
}
