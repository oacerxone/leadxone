import { createHash } from 'node:crypto';
import { db, owned, bad, audit, notify, SYSTEM, type Actor } from '../ctx.ts';
import { clock, iso, newId, type Row } from '../db.ts';
import { normEmail, normPhone } from '../util.ts';
import { safeDownload } from '../engine/http.ts';
import { findMatch } from './contacts.ts';
import { parseFile, runImport, suggestMapping, toInput, type Parsed } from './import.ts';

/**
 * Leads kept in a sheet that others can open by link: Google Sheets, or any https address of a .csv or
 * .xlsx file. A person approves the address and the columns once. After that new and changed rows
 * arrive by themselves. The sheet is only read, never written.
 */
export const net = { download: safeDownload };
export const INTERVALS = [15, 60, 360, 1440];

/** Turns the address people copy from the browser into the one that returns the table. */
export function resolveSheet(input: string): { url: string; kind: 'google' | 'file'; allow: (host: string) => boolean } {
  let u: URL;
  try { u = new URL(input.trim()); } catch { throw bad('Paste the complete address, starting with https://.'); }
  if (u.protocol !== 'https:') throw bad('The address must start with https://.');
  if (u.username || u.password) throw bad('Do not put credentials in the address.');
  const host = u.hostname, same = (h: string) => h === host;
  if (host === 'docs.google.com' || host === 'drive.google.com') {
    const google = (h: string) => h === 'docs.google.com' || h.endsWith('.googleusercontent.com');
    const gid = /[#&?]gid=(\d+)/.exec(u.href)?.[1], pub = /^\/spreadsheets(?:\/u\/\d+)?\/d\/e\/([\w-]+)/.exec(u.pathname), doc = /^\/spreadsheets(?:\/u\/\d+)?\/d\/([\w-]{20,})/.exec(u.pathname);
    if (pub) return { url: `https://docs.google.com/spreadsheets/d/e/${pub[1]}/pub?output=csv${gid ? `&single=true&gid=${gid}` : ''}`, kind: 'google', allow: google };
    if (doc) return { url: `https://docs.google.com/spreadsheets/d/${doc[1]}/export?format=csv${gid ? `&gid=${gid}` : ''}`, kind: 'google', allow: google };
    throw bad(/^\/forms\//.test(u.pathname) ? 'This is a Google Form. Open its Responses tab, choose "Link to Sheets", and paste the address of that sheet.' : 'This is not the address of a Google Sheet. Open the sheet and copy the address from the browser.');
  }
  if (/(^|\.)(1drv\.ms|onedrive\.live\.com|sharepoint\.com)$/.test(host)) throw bad('OneDrive and SharePoint links open a web page instead of the file, so they cannot be read here. Import the file from this computer, or keep the list in Google Sheets.');
  if (host === 'www.dropbox.com' || host === 'dropbox.com') { u.searchParams.set('dl', '1'); return { url: u.href, kind: 'file', allow: (h) => same(h) || h === 'www.dropbox.com' || h.endsWith('.dropboxusercontent.com') }; }
  return { url: u.href, kind: 'file', allow: same };
}
export async function readSheet(input: string): Promise<Parsed> {
  const s = resolveSheet(input), share = 'Leadxone cannot open this sheet. In Google Sheets choose Share, then under "General access" pick "Anyone with the link" and "Viewer".';
  const r = await net.download({ url: s.url, allow: s.allow }).catch((e: Error) => { throw bad(s.kind === 'google' && /accounts\.google\.com/.test(e.message) ? share : e.message); });
  const page = /^text\/html/i.test(r.type) || /^\s*<(!doctype|html)/i.test(r.data.subarray(0, 200).toString('latin1'));
  if (s.kind === 'google' && (r.status === 401 || r.status === 403 || (r.status === 200 && page))) throw bad(share);
  if (r.status === 404 || r.status === 410) throw bad('Nothing was found at this address. Check it, and whether the sheet still exists.');
  if (r.status !== 200) throw bad(`The address answered ${r.status}. Try again later.`);
  if (page) throw bad('This address opens a web page, not a file. Use the direct address of a .csv or .xlsx file.');
  return unique(await parseFile('online.csv', r.data));
}
/** Columns are remembered by name, so each name has to appear once. */
function unique(p: Parsed): Parsed {
  const seen = new Map<string, number>();
  return { ...p, headers: p.headers.map((h) => { const n = (seen.get(h) ?? 0) + 1; seen.set(h, n); return n > 1 ? `${h} (${n})` : h; }) };
}
export async function previewSheet(ws: string, url: string) {
  const p = await readSheet(url);
  return { headers: p.headers, sample: p.rows.slice(0, 5), total: p.rows.length, mapping: suggestMapping(ws, p) };
}

export interface SheetInput { name: string; url: string; mapping: Record<string, string | null>; every_minutes: number; options: { mode: 'fill' | 'overwrite' | 'skip'; tags: string[]; listName?: string; consent?: { basis: string; evidence: string } | null } }
export const listSheets = (ws: string) => db.all('SELECT * FROM sheet_sources WHERE workspace_id=? ORDER BY created_at', ws);
export async function saveSheet(ws: string, id: string | null, i: SheetInput, actor: Actor) {
  const cur = id ? owned('sheet_sources', ws, id, 'Online sheet') : null, mapping = Object.fromEntries(Object.entries(i.mapping).filter(([, v]) => v)) as Record<string, string>;
  resolveSheet(i.url);
  if (!Object.values(mapping).some((v) => v === 'email' || v === 'phone')) throw bad('Choose the column that holds the email address or the phone number.');
  // The first read happens before saving, so a sheet that cannot be read is never connected.
  const p = await readSheet(i.url);
  runImport(ws, p, { ...i.options, mapping: p.headers.map((h) => mapping[h] ?? null), filename: i.name }, actor, true);
  const now = iso(), row = { name: i.name, url: i.url.trim(), mapping, options: i.options, every_minutes: i.every_minutes, updated_at: now };
  const sid = cur?.id ?? newId('sht');
  db.tx(() => {
    if (cur) { db.update('sheet_sources', sid, { ...row, last_error: null, status: cur.status === 'error' ? 'active' : cur.status }); if (cur.url !== row.url) db.run('DELETE FROM sheet_rows WHERE source_id=?', sid); }
    else db.insert('sheet_sources', { id: sid, workspace_id: ws, ...row, created_at: now });
    audit(ws, actor, cur ? 'sheet.updated' : 'sheet.connected', 'sheet', sid, { name: i.name, host: new URL(row.url).hostname });
  });
  // The file that was just checked is used at once. An address change during that read is not possible: this is the same call.
  return { ...apply(ws, owned('sheet_sources', ws, sid, 'Online sheet'), p, actor), id: sid };
}
export function setSheetStatus(ws: string, id: string, status: 'active' | 'paused', actor: Actor) {
  const s = owned('sheet_sources', ws, id, 'Online sheet');
  db.update('sheet_sources', s.id, { status, last_error: null, last_try_at: null, updated_at: iso() });
  audit(ws, actor, `sheet.${status}`, 'sheet', s.id);
  return owned('sheet_sources', ws, id, 'Online sheet');
}
export function removeSheet(ws: string, id: string, actor: Actor) {
  const s = owned('sheet_sources', ws, id, 'Online sheet');
  db.run('DELETE FROM sheet_sources WHERE id=?', s.id);
  audit(ws, actor, 'sheet.removed', 'sheet', s.id, { name: s.name });
}
export const sheetsDue = () => db.all("SELECT id FROM sheet_sources WHERE status IN ('active','error') AND (last_try_at IS NULL OR last_try_at<=strftime('%Y-%m-%dT%H:%M:%fZ', ?, '-'||every_minutes||' minutes'))", iso()).map((r) => r.id as string);

const running = new Map<string, Promise<{ created: number; updated: number; invalid: number; suppressed: number }>>();
export function syncSheet(id: string, actor: Actor = SYSTEM) {
  const cur = running.get(id);
  if (cur) return cur;
  const p = work(id, actor).finally(() => running.delete(id));
  running.set(id, p);
  return p;
}
async function work(id: string, actor: Actor) {
  const s = db.get('SELECT * FROM sheet_sources WHERE id=?', id);
  if (!s) throw bad('This sheet is no longer connected.');
  const ws = s.workspace_id as string;
  db.update('sheet_sources', id, { last_try_at: iso() });
  try {
    const p = await readSheet(s.url), gone = Object.entries(s.mapping as Record<string, string>).find(([h, f]) => ['email', 'phone'].includes(f) && !p.headers.includes(h));
    if (gone) throw bad(`The column "${gone[0]}" is no longer in the sheet. Restore it, or open the connection and choose the columns again.`);
    // It may have been removed or pointed elsewhere while the file was loading.
    const now = db.get('SELECT * FROM sheet_sources WHERE id=?', id);
    if (!now || now.url !== s.url) return { created: 0, updated: 0, invalid: 0, suppressed: 0 };
    return apply(ws, now, p, actor);
  } catch (e) {
    const message = (e as Error).message;
    if (db.get('SELECT 1 FROM sheet_sources WHERE id=?', id)) {
      db.update('sheet_sources', id, { status: s.status === 'paused' ? 'paused' : 'error', last_error: message });
      if (s.status === 'active' && s.last_sync_at) notify(ws, 'warning', `"${s.name}" could not be read`, message, '/integrations', `sheet:${id}:${iso().slice(0, 10)}`);
    }
    throw e;
  }
}
/** Only rows that are new or different are looked at, so a quiet sheet changes nothing. */
function apply(ws: string, s: Row, p: Parsed, actor: Actor) {
  const mapping = p.headers.map((h) => (s.mapping[h] as string | undefined) ?? null), known = new Map(db.all('SELECT key,hash FROM sheet_rows WHERE source_id=?', s.id).map((r) => [r.key as string, r.hash as string]));
  const fresh: { row: string[]; line: number }[] = [], changed: { row: string[]; line: number }[] = [], marks = new Map<string, string>();
  p.rows.forEach((row, i) => {
    const { input, tags } = toInput(row, mapping);
    if (!Object.keys(input).some((k) => k !== 'custom') && !Object.keys(input.custom).length) return;
    const hash = createHash('sha256').update(JSON.stringify([input, tags])).digest('base64url').slice(0, 32), email = normEmail(input.email), phone = normPhone(input.phone);
    const key = (input.email && !email ? null : email ?? phone) ?? `bad:${hash}`;
    if (marks.has(key)) return;
    marks.set(key, hash);
    if (known.get(key) === hash) return;
    if (!known.has(key)) fresh.push({ row, line: i + 2 });
    // Someone who was deleted here stays deleted, even when their row is edited later.
    else if (findMatch(ws, email, phone)) changed.push({ row, line: i + 2 });
  });
  const total = { created: 0, updated: 0, invalid: 0, suppressed: 0 }, errors: { row: number; message: string }[] = [];
  db.tx(() => {
    for (const [part, first] of [[fresh, true], [changed, false]] as const) {
      if (!part.length) continue;
      // Consent is recorded when a row first appears, not again whenever it is edited.
      const r = runImport(ws, { headers: p.headers, rows: part.map((x) => x.row) }, { mode: s.options.mode ?? 'fill', tags: s.options.tags ?? [], listName: s.options.listName, consent: first ? s.options.consent : null, mapping, filename: s.name, source: 'online_sheet', sourceDetail: { sheetId: s.id }, lines: part.map((x) => x.line) }, actor);
      for (const k of Object.keys(total) as (keyof typeof total)[]) total[k] += r.stats[k];
      errors.push(...r.errors);
    }
    // Rows that left the sheet stay remembered, so moving a row out and back does not add the person again.
    for (const [k, h] of marks) if (known.get(k) !== h) db.run('INSERT INTO sheet_rows VALUES(?,?,?) ON CONFLICT(source_id,key) DO UPDATE SET hash=excluded.hash', s.id, k, h);
    db.update('sheet_sources', s.id, { status: s.status === 'paused' ? 'paused' : 'active', last_error: null, last_sync_at: iso(clock.now()), stats: { rows: p.rows.length, created: (s.stats.created ?? 0) + total.created, updated: (s.stats.updated ?? 0) + total.updated, problems: errors.length || !marks.size ? errors.slice(0, 20) : (fresh.length || changed.length ? [] : s.stats.problems ?? []) } });
  });
  return total;
}
