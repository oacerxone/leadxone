import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { db, vault, workspace, bad, audit, notify, SYSTEM, type Actor } from '../ctx.ts';
import { clock, iso, newId, type Row } from '../db.ts';
import { DOCX_TYPE, XLSX_TYPE, xlsx } from '../office.ts';
import { oauthRedirect } from '../providers/email.ts';
import { exportTable } from './contacts.ts';
import { getIntegration, publicIntegration } from './collector.ts';
import { lastDays, reportDocx, reportXlsx } from './report.ts';

/**
 * Writes files to the person's own Google Drive. The permission asked for, drive.file, reaches only
 * files that Leadxone itself created; every other file in the Drive stays out of reach. Each file is
 * replaced as a whole, so repeating an upload can never add rows twice.
 */
export const endpoints = { auth: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token', api: 'https://www.googleapis.com' };
const SCOPE = 'https://www.googleapis.com/auth/drive.file', PROVIDER = 'google', MAX_CONTACTS = 50_000;
export const KINDS = {
  contacts: { label: 'Contacts', target: 'application/vnd.google-apps.spreadsheet', type: XLSX_TYPE },
  report_sheet: { label: 'Marketing report (Sheet)', target: 'application/vnd.google-apps.spreadsheet', type: XLSX_TYPE },
  report_doc: { label: 'Marketing report (Doc)', target: 'application/vnd.google-apps.document', type: DOCX_TYPE },
} as const;
export type Kind = keyof typeof KINDS;
class GoogleError extends Error { constructor(m: string, public status: number) { super(m); } }
async function http(url: string, init: RequestInit): Promise<any> {
  let r: Response;
  try { r = await fetch(url, { ...init, signal: AbortSignal.timeout(120_000), redirect: 'error' }); } catch (e: any) { throw new GoogleError(`Google could not be reached (${e.cause?.code ?? e.message}).`, 0); }
  const text = await r.text(); let b: any = null; try { b = JSON.parse(text); } catch { /* not JSON */ }
  if (r.ok) return b;
  throw new GoogleError(`Google answered ${r.status}: ${b?.error?.message ?? b?.error_description ?? b?.error ?? 'no details'}`, r.status);
}
const form = (o: Record<string, string>) => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o) });

const states = new Map<string, { ws: string; verifier: string; at: number }>();
export function startGoogle(ws: string, i: { clientId: string; clientSecret?: string }, actor: Actor) {
  const cur = getIntegration(ws, PROVIDER), old = vault.get(ws, cur?.secret_id), secret = i.clientSecret || (cur?.config.clientId === i.clientId ? old.client_secret : '');
  if (!/^[\w-]+\.apps\.googleusercontent\.com$/.test(i.clientId)) throw bad('The client ID ends in .apps.googleusercontent.com. Copy it from the OAuth client in Google Cloud.');
  if (!secret) throw bad('Enter the client secret as well.');
  // Tokens of another client would not work with this one.
  const sid = vault.put(ws, { ...(cur?.config.clientId === i.clientId ? old : {}), client_secret: secret }, cur?.secret_id);
  if (cur) db.update('integrations', cur.id, { config: { ...cur.config, clientId: i.clientId }, secret_id: sid });
  else db.insert('integrations', { id: newId('int'), workspace_id: ws, provider: PROVIDER, name: 'Google Drive', config: { clientId: i.clientId, files: {}, auto: [] }, secret_id: sid, status: 'untested', created_at: iso() });
  for (const [k, v] of states) if (Date.now() - v.at > 10 * 60_000) states.delete(k);
  const state = `google.${randomBytes(24).toString('hex')}`, verifier = randomBytes(48).toString('base64url');
  states.set(state, { ws, verifier, at: Date.now() });
  const u = new URL(endpoints.auth);
  u.search = new URLSearchParams({ client_id: i.clientId, redirect_uri: oauthRedirect(), response_type: 'code', scope: `openid email ${SCOPE}`, state, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', access_type: 'offline', prompt: 'consent' }).toString();
  audit(ws, actor, 'integration.sign_in_started', 'integration', undefined, { provider: PROVIDER });
  return { url: u.href };
}
export async function finishGoogleLogin(state: string, code: string, actor: Actor) {
  const s = states.get(state);
  states.delete(state);
  if (!s || Date.now() - s.at > 10 * 60_000) throw bad('This sign-in has expired. Start again from Integrations.');
  const i = getIntegration(s.ws, PROVIDER);
  if (!i) throw bad('Google was disconnected in the meantime.');
  const old = vault.get(s.ws, i.secret_id);
  const t = await http(endpoints.token, form({ grant_type: 'authorization_code', code, client_id: i.config.clientId, client_secret: old.client_secret, redirect_uri: oauthRedirect(), code_verifier: s.verifier }));
  if (!String(t.scope ?? '').split(' ').includes(SCOPE)) throw bad('Leadxone was not allowed to create files. Sign in again and tick the box for Google Drive files.');
  if (!t.refresh_token) throw bad('Google did not return a lasting sign-in. Remove Leadxone under "Third-party connections" in your Google account, then sign in again.');
  let email = ''; try { email = String(JSON.parse(Buffer.from(String(t.id_token).split('.')[1], 'base64url').toString()).email ?? ''); } catch { /* shown as unknown */ }
  vault.put(s.ws, { ...old, access_token: t.access_token, refresh_token: t.refresh_token, expires_at: clock.now() + t.expires_in * 1000 }, i.secret_id);
  // Files made with another account cannot be reached from this one.
  db.update('integrations', i.id, { status: 'ready', last_error: null, config: { ...i.config, email, files: email && email === i.config.email ? i.config.files : {} } });
  audit(s.ws, actor, 'integration.connected', 'integration', i.id, { provider: PROVIDER });
  return s.ws;
}
const refreshing = new Map<string, Promise<string>>();
async function token(i: Row): Promise<string> {
  const s = vault.get(i.workspace_id, i.secret_id);
  if (s.access_token && s.expires_at > clock.now() + 60_000) return s.access_token;
  if (!s.refresh_token) throw new GoogleError('Sign in to Google again.', 401);
  const cur = refreshing.get(i.id);
  if (cur) return cur;
  const p = http(endpoints.token, form({ grant_type: 'refresh_token', refresh_token: s.refresh_token, client_id: i.config.clientId, client_secret: s.client_secret })).then((t) => {
    vault.put(i.workspace_id, { ...s, access_token: t.access_token, refresh_token: t.refresh_token ?? s.refresh_token, expires_at: clock.now() + t.expires_in * 1000 }, i.secret_id);
    return t.access_token as string;
  }, (e: GoogleError) => { throw e.status === 400 || e.status === 401 ? new GoogleError('Google ended the sign-in. Sign in again under Integrations. While the consent screen is in "Testing", this happens every 7 days; publish it to avoid that.', 401) : e; }).finally(() => refreshing.delete(i.id));
  refreshing.set(i.id, p);
  return p;
}
function content(ws: string, kind: Kind): Buffer {
  if (kind === 'contacts') {
    const t = exportTable(ws, {});
    if (t.rows.length > MAX_CONTACTS) throw bad(`Google Sheets receives at most ${MAX_CONTACTS.toLocaleString('en')} contacts from here. Export a file instead.`);
    return xlsx([{ name: 'Contacts', columns: t.columns, rows: t.rows }]);
  }
  const { from, to } = lastDays(30);
  return kind === 'report_doc' ? reportDocx(ws, from, to) : reportXlsx(ws, from, to);
}
const pushing = new Map<string, Promise<{ url: string }>>();
export function pushGoogle(ws: string, kind: Kind, actor: Actor): Promise<{ url: string }> {
  const key = `${ws}:${kind}`, cur = pushing.get(key);
  if (cur) return cur;
  const p = push(ws, kind, actor).finally(() => pushing.delete(key));
  pushing.set(key, p);
  return p;
}
async function push(ws: string, kind: Kind, actor: Actor) {
  const i = getIntegration(ws, PROVIDER);
  if (!i || ['untested', 'needs_credentials'].includes(i.status)) throw bad('Sign in to Google first, under Integrations.');
  const k = KINDS[kind], body = content(ws, kind), known = i.config.files?.[kind];
  try {
    const auth = { authorization: `Bearer ${await token(i)}` };
    let id: string | null = known?.id ?? null, url: string = known?.url ?? '';
    if (id) {
      const f = await http(`${endpoints.api}/drive/v3/files/${encodeURIComponent(id)}?fields=trashed`, { headers: auth }).catch((e: GoogleError) => { if (e.status === 404) return { trashed: true }; throw e; });
      if (f.trashed) id = null;
    }
    if (id) await http(`${endpoints.api}/upload/drive/v3/files/${encodeURIComponent(id)}?uploadType=media&fields=id`, { method: 'PATCH', headers: { ...auth, 'content-type': k.type }, body: new Uint8Array(body) });
    else {
      const b = `lx${randomUUID()}`, meta = JSON.stringify({ name: `${workspace(ws).name}: ${k.label}`, mimeType: k.target });
      const r = await http(`${endpoints.api}/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink`, { method: 'POST', headers: { ...auth, 'content-type': `multipart/related; boundary=${b}` },
        body: new Uint8Array(Buffer.concat([Buffer.from(`--${b}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${b}\r\ncontent-type: ${k.type}\r\n\r\n`), body, Buffer.from(`\r\n--${b}--\r\n`)])) });
      id = r.id as string; url = /^https:\/\/docs\.google\.com\//.test(r.webViewLink) ? r.webViewLink : `https://drive.google.com/open?id=${encodeURIComponent(id)}`;
    }
    const now = getIntegration(ws, PROVIDER);
    if (now) db.update('integrations', now.id, { status: 'ready', last_error: null, last_sync_at: iso(), config: { ...now.config, files: { ...now.config.files, [kind]: { id, url, at: iso() } } } });
    audit(ws, actor, 'google.file_updated', 'integration', i.id, { kind });
    return { url };
  } catch (e) {
    const auth = (e as GoogleError).status === 401, message = (e as Error).message;
    db.run('UPDATE integrations SET status=?, last_error=? WHERE id=?', auth ? 'needs_credentials' : 'error', message, i.id);
    if (auth) notify(ws, 'warning', 'Google needs you to sign in again', message, '/integrations', `google:${i.id}:${iso().slice(0, 10)}`);
    throw bad(message);
  }
}
export function setGoogleAuto(ws: string, auto: Kind[], actor: Actor) {
  const i = getIntegration(ws, PROVIDER);
  if (!i) throw bad('Sign in to Google first.');
  db.update('integrations', i.id, { config: { ...i.config, auto: [...new Set(auto)] } });
  audit(ws, actor, 'google.schedule_changed', 'integration', i.id, { auto });
  return publicIntegration(getIntegration(ws, PROVIDER));
}
/** Refreshes once a day what a person chose to keep up to date. */
export async function syncGoogle(integrationId: string) {
  const i = db.get('SELECT * FROM integrations WHERE id=?', integrationId);
  if (!i) return;
  for (const kind of (i.config.auto ?? []) as Kind[]) {
    const at = getIntegration(i.workspace_id, PROVIDER)?.config.files?.[kind]?.at;
    if (KINDS[kind] && (!at || clock.now() - Date.parse(at) >= 864e5)) await pushGoogle(i.workspace_id, kind, SYSTEM);
  }
}
