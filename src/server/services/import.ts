import Papa from 'papaparse';
import { unzipSync } from 'fflate';
import readXlsx from 'read-excel-file/node';
import { db, bad, audit, type Actor } from '../ctx.ts';
import { iso, newId, type Row } from '../db.ts';
import { CONTACT_FIELDS } from '../../shared/constants.ts';
import { normEmail, normPhone } from '../util.ts';
import { upsertContact, isSuppressed, recordConsent, findMatch } from './contacts.ts';
import { emit } from '../engine/events.ts';

export const MAX_ROWS = 200_000;
export interface Parsed { headers: string[]; rows: string[][] }

export async function parseFile(filename: string, buf: Buffer): Promise<Parsed> {
  let grid: string[][];
  // The content decides, not the name: files are often saved or downloaded under the wrong ending.
  if (buf.length > 3 && buf.readUInt32BE(0) === 0xd0cf11e0) throw bad('This is an old .xls file or a password-protected one. Open it in Excel, choose Save As, and pick "Excel Workbook (.xlsx)" without a password.');
  if (buf.subarray(0, 2).toString() === 'PK') {
    let size = 0;
    try { unzipSync(buf, { filter: (f) => { size += f.originalSize; return false; } }); } catch { throw bad('This is not a valid .xlsx file.'); }
    if (size > 300e6) throw bad('This workbook is too large once unpacked. Export the sheet as CSV.');
    const sheets: any = await readXlsx(buf as any).catch(() => { throw bad('This is not a valid .xlsx file.'); });
    const data: any[][] = Array.isArray(sheets?.[0]?.data) ? sheets[0].data : sheets;
    grid = data.map((r) => r.map((c) => (c instanceof Date ? c.toISOString().slice(0, 10) : c == null ? '' : String(c))));
  } else if (/\.xlsx?$/i.test(filename) && buf.includes(0)) throw bad('This is not a valid .xlsx file.');
  else if (/\.(csv|tsv|txt|xlsx?)$/i.test(filename)) {
    if (buf.includes(0) && !(buf[0] === 0xff || buf[0] === 0xfe)) throw bad('This file is not text. Export it as CSV or XLSX.');
    const text = buf[0] === 0xff && buf[1] === 0xfe ? buf.toString('utf16le') : buf.toString('utf8');
    if (/^\ufeff?\s*<(!doctype|html|head|table|\?xml)/i.test(text)) throw bad('This is a web page, not a table. Save it as .xlsx or .csv first.');
    grid = Papa.parse<string[]>(text.replace(/^﻿/, ''), { skipEmptyLines: 'greedy' }).data;
  } else throw bad('Choose a .csv, .tsv or .xlsx file.');
  if (grid.length < 2) throw bad('The file needs a header row and at least one contact.');
  if (grid.length > MAX_ROWS + 1) throw bad(`Split the file: at most ${MAX_ROWS.toLocaleString('en')} rows per import.`);
  const width = Math.min(200, Math.max(...grid.slice(0, 50).map((r) => r.length)));
  const headers = Array.from({ length: width }, (_, i) => String(grid[0][i] ?? '').trim() || `Column ${i + 1}`);
  return { headers, rows: grid.slice(1).map((r) => headers.map((_, i) => String(r[i] ?? '').trim())) };
}

/** Map by header name first, then by what the values look like. */
export function suggestMapping(ws: string, p: Parsed): (string | null)[] {
  const custom = db.all('SELECT key,label FROM custom_fields WHERE workspace_id=?', ws);
  const used = new Set<string>();
  const take = (k: string | null) => { if (!k || used.has(k)) return null; used.add(k); return k; };
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const out = p.headers.map((h) => {
    const n = norm(h);
    return take(CONTACT_FIELDS.find((f) => f.aliases.includes(n) || norm(f.label) === n)?.key ?? (custom.find((c) => norm(c.label) === n || norm(c.key) === n) ? `custom.${custom.find((c) => norm(c.label) === n || norm(c.key) === n)!.key}` : null) ?? (['tags', 'tag', 'labels'].includes(n) ? 'tags' : null));
  });
  p.headers.forEach((_, i) => {
    if (out[i]) return;
    const sample = p.rows.slice(0, 50).map((r) => r[i]).filter(Boolean);
    if (sample.length && sample.filter((v) => normEmail(v)).length / sample.length > 0.8) out[i] = take('email');
    else if (sample.length && sample.filter((v) => /^[+\d][\d\s().-]{7,}$/.test(v)).length / sample.length > 0.8) out[i] = take('phone');
  });
  return out;
}

export interface ImportOptions { mapping: (string | null)[]; mode: 'fill' | 'overwrite' | 'skip'; tags: string[]; listName?: string; consent?: { basis: string; evidence: string } | null; filename: string;
  /** Where these people come from. A connected sheet has its own source. */
  source?: string; sourceDetail?: Row; /** Line numbers in the original, when only some of its rows are passed. */ lines?: number[] }
export function toInput(row: string[], mapping: (string | null)[]) {
  const input: Record<string, any> = { custom: {} };
  let tags: string[] = [];
  row.forEach((v, i) => {
    const k = mapping[i];
    if (!k || !v) return;
    if (k === 'tags') tags = v.split(/[;,|]/).map((x) => x.trim()).filter(Boolean);
    else if (k.startsWith('custom.')) input.custom[k.slice(7)] = v;
    else input[k] = v;
  });
  return { input, tags };
}
export function runImport(ws: string, p: Parsed, o: ImportOptions, actor: Actor, dryRun = false) {
  const known = new Set([...CONTACT_FIELDS.map((f) => f.key), 'tags']);
  const keys = o.mapping.filter(Boolean) as string[];
  if (o.mapping.some((m) => m && !known.has(m) && !/^custom\.[a-z0-9_]{1,60}$/.test(m))) throw bad('The column mapping contains an unknown field.');
  if (new Set(keys).size !== keys.length) throw bad('Two columns are mapped to the same field.');
  if (!keys.some((k) => ['email', 'phone'].includes(k))) throw bad('Map a column to Email or Phone so contacts can be matched.');
  const stats = { total: p.rows.length, created: 0, updated: 0, unchanged: 0, duplicatesInFile: 0, invalid: 0, suppressed: 0 };
  const errors: { row: number; message: string }[] = [];
  const seen = new Set<string>();
  const importId = newId('imp');
  const doRow = (row: string[], i: number, listId: string | null) => {
    const { input, tags } = toInput(row, o.mapping);
    const rawEmail = input.email;
    const email = normEmail(rawEmail), phone = normPhone(input.phone);
    if (rawEmail && !email) { stats.invalid++; if (errors.length < 200) errors.push({ row: o.lines?.[i] ?? i + 2, message: `"${String(rawEmail).slice(0, 80)}" is not a valid email address` }); return; }
    if (!email && !phone) { stats.invalid++; if (errors.length < 200) errors.push({ row: o.lines?.[i] ?? i + 2, message: 'No email or phone' }); return; }
    const key = email ?? phone!;
    if (seen.has(key)) { stats.duplicatesInFile++; return; }
    seen.add(key);
    // Reported, not blocked: they may exist as contacts, but sending stays off and consent cannot be re-granted by a file.
    const sup = isSuppressed(ws, email);
    if (sup) stats.suppressed++;
    if (dryRun) { if (findMatch(ws, email, phone)) stats.updated++; else stats.created++; return; }
    const r = upsertContact(ws, input, { source: o.source ?? 'csv_import', sourceDetail: { importId, file: o.filename, ...o.sourceDetail }, mode: o.mode, tags: [...o.tags, ...tags], actor });
    if (r.created) { stats.created++; if (!o.source) emit(ws, 'csv_import', { contactId: r.contact.id, importId }); } else if (r.changed) stats.updated++; else stats.unchanged++;
    if (o.consent && email && !sup && r.contact.consent !== 'withdrawn') recordConsent(ws, r.contact.id, email, 'granted', o.consent.basis, `import:${o.filename}`, o.consent.evidence);
    if (listId) db.run('INSERT OR IGNORE INTO list_members VALUES(?,?,?)', listId, r.contact.id, iso());
  };
  if (dryRun) { p.rows.forEach((r, i) => doRow(r, i, null)); return { stats, errors }; }
  db.tx(() => {
    let listId: string | null = null;
    if (o.listName?.trim()) {
      listId = db.get("SELECT id FROM lists WHERE workspace_id=? AND kind='static' AND name=?", ws, o.listName.trim())?.id ?? newId('lst');
      db.run("INSERT INTO lists VALUES(?,?,?,'static',NULL,?) ON CONFLICT(id) DO NOTHING", listId, ws, o.listName.trim(), iso());
    }
    for (const k of keys) if (k.startsWith('custom.')) {
      const i = o.mapping.indexOf(k);
      db.run("INSERT INTO custom_fields VALUES(?,?,?,?,'text',NULL,99) ON CONFLICT DO NOTHING", newId('fld'), ws, k.slice(7), p.headers[i]);
    }
    p.rows.forEach((r, i) => doRow(r, i, listId));
    db.insert('imports', { id: importId, workspace_id: ws, filename: o.filename, mapping: o.mapping, stats, created_at: iso() });
    audit(ws, actor, 'contacts.imported', 'import', importId, stats);
  });
  return { importId, stats, errors };
}
