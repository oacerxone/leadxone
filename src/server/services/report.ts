import fs from 'node:fs';
import path from 'node:path';
import { cfg, workspace, bad, notFound, audit, type Actor } from '../ctx.ts';
import { clock, iso, type Row } from '../db.ts';
import { docx, fromMarkdown, xlsx, type Block, type Cell, type Sheet } from '../office.ts';
import { analytics, type Metric } from './analytics.ts';
import { recommendations } from './recommend.ts';
import { logoOf } from './brand.ts';

export type Format = 'docx' | 'xlsx';
export const BASIS: Record<Metric['basis'], string> = { measured: 'Measured', estimated: 'Estimated', unavailable: 'Not available' };
const zone = (ws: string) => workspace(ws).profile.timezone || 'UTC';
/** The calendar day at that moment where the business is, which can differ from the day in UTC. */
export const dayIn = (ws: string, t: number) => new Date(t).toLocaleDateString('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: zone(ws) });
const day = (ws: string, t: number) => new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: zone(ws) });
export const reportName = (ws: string, to: string, f: string) => `Marketing report ${dayIn(ws, Date.parse(to) - 1)}.${f}`;
/** The last days up to this moment. */
export const lastDays = (days: number) => ({ from: iso(clock.now() - days * 864e5), to: iso(clock.now() + 1) });
const EXPLAIN = 'Measured figures were counted from records in Leadxone or reported by the provider. Estimated figures rest on an assumption, which the note names. Not available means that nothing was recorded, so no number is shown. It does not mean zero.';
function data(ws: string, from: string, to: string) {
  const a = analytics(ws, from, to), cur = a.currency, money = (n: number) => `${cur} ${n.toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const show = (m: Metric) => (m.value === null ? 'Not available' : m.unit === 'percent' ? `${m.value.toFixed(1)}%` : m.unit === 'money' ? money(m.value) : m.unit === 'hours' ? `${m.value.toFixed(1)} hours` : m.value.toLocaleString('en'));
  // The end of a period is exclusive, so the last day shown is the one before it.
  return { a, show, money, period: `${day(ws, Date.parse(from))} to ${day(ws, Date.parse(to) - 1)}`, tips: recommendations(ws) };
}
/** `comments` is text from an AI assistant. It is labelled, so that nobody takes it for a measurement. */
export function reportDocx(ws: string, from: string, to: string, comments?: string): Buffer {
  const w = workspace(ws), { a, show, money, period, tips } = data(ws, from, to), pct = (n: number, of: number) => (of ? `${((n / of) * 100).toFixed(1)}%` : '');
  const blocks: Block[] = [{ kind: 'text', text: `Marketing report, ${period}` }];
  if (comments?.trim()) blocks.push({ kind: 'heading', level: 1, text: 'Comments by the AI assistant' }, { kind: 'text', muted: true, text: 'An AI assistant wrote this section. Check it against the figures below.' }, ...fromMarkdown(comments).map((b) => (b.kind === 'heading' ? { ...b, level: 3 as const } : b)));
  blocks.push({ kind: 'heading', level: 1, text: 'Results' }, { kind: 'table', columns: ['Figure', 'Value', 'Basis', 'Note'], rows: a.metrics.map((m) => [m.label, show(m), BASIS[m.basis], m.note ?? '']) }, { kind: 'text', muted: true, text: EXPLAIN });
  blocks.push({ kind: 'heading', level: 1, text: 'Where leads came from' }, a.sources.length ? { kind: 'table', columns: ['Source', 'Leads', 'Qualified', 'Converted', 'Revenue'], rows: a.sources.map((s: Row) => [s.label, s.leads, s.qualified, s.converted, money(s.revenue)]) } : { kind: 'text', text: 'No new leads in this period.' });
  const mail = a.campaigns.filter((c) => !c.simulated) as Row[];
  blocks.push({ kind: 'heading', level: 1, text: 'Email campaigns' }, mail.length ? { kind: 'table', columns: ['Campaign', 'People', 'Sent', 'Bounced', 'Replied', 'Interested', 'Revenue, estimated'], rows: mail.map((c) => [c.name, c.people, c.sent, pct(c.bounced, c.sent), pct(c.replied, c.people), pct(c.positive, c.people), money(c.revenue)]) } : { kind: 'text', text: 'No campaign email was sent in this period.' });
  if (a.adCampaigns.length) blocks.push({ kind: 'heading', level: 1, text: 'Meta campaigns' }, { kind: 'table', columns: ['Campaign', 'Spent', 'Clicks', 'Leads, by Meta', 'Leads here', 'Converted'], rows: (a.adCampaigns as Row[]).map((c) => [c.name, money(c.spend), c.clicks, c.meta_leads, c.leads, c.converted]) });
  blocks.push({ kind: 'heading', level: 1, text: 'Suggested next steps' }, tips.length ? { kind: 'bullets', items: tips.map((t) => `**${t.title.replace(/\*/g, '')}.** ${t.why}`) } : { kind: 'text', text: 'Nothing stands out.' });
  if (a.sandbox) blocks.push({ kind: 'text', muted: true, text: `${a.sandbox} practice emails are left out of these figures.` });
  return docx({ title: w.profile.legalName || w.name, blocks, color: w.branding.color, logo: logoOf(w) });
}
export function reportXlsx(ws: string, from: string, to: string): Buffer {
  const { a, period, tips } = data(ws, from, to);
  const sheets: Sheet[] = [
    { name: 'Results', columns: ['Figure', 'Value', 'Unit', 'Basis', 'Note'], rows: [...a.metrics.map((m) => [m.label, m.value === null ? null : Math.round(m.value * 100) / 100, m.unit === 'money' ? a.currency : m.unit === 'percent' ? '%' : m.unit, BASIS[m.basis], m.note ?? ''] as Cell[]), [], ['Period', period], ['How to read this', null, null, null, EXPLAIN]] },
    { name: 'Sources', columns: ['Source', 'Leads', 'Qualified', 'Converted', `Revenue (${a.currency})`], rows: a.sources.map((s: Row) => [s.label, s.leads, s.qualified, s.converted, s.revenue]) },
    { name: 'Leads by day', columns: ['Day', 'Leads'], rows: a.daily.map((d: Row) => [d.date, d.leads]) },
    { name: 'Email campaigns', columns: ['Campaign', 'People', 'Sent', 'Bounced', 'Replied', 'Interested', `Revenue, estimated (${a.currency})`, 'Practice'], rows: (a.campaigns as Row[]).map((c) => [c.name, c.people, c.sent, c.bounced, c.replied, c.positive, c.revenue, c.simulated ? 'Yes' : 'No']) },
    ...(a.adCampaigns.length ? [{ name: 'Meta campaigns', columns: ['Campaign', `Spent (${a.currency})`, 'Impressions', 'Clicks', 'Leads, by Meta', 'Leads here', 'Converted'], rows: (a.adCampaigns as Row[]).map((c) => [c.name, c.spend, c.impressions, c.clicks, c.meta_leads, c.leads, c.converted]) }] : []),
    { name: 'Next steps', columns: ['Step', 'Why'], rows: tips.map((t) => [t.title, t.why]) },
  ];
  return xlsx(sheets);
}

/* ---------- files that automations and assistants leave for the person ---------- */
const dir = (ws: string) => path.join(cfg.dataDir, 'exports', ws);
const NAME = /^[^/\\\0]{1,150}\.(docx|xlsx|csv)$/;
export function saveFile(ws: string, name: string, data: Buffer | string): { name: string; file: string } {
  fs.mkdirSync(dir(ws), { recursive: true, mode: 0o700 });
  // eslint-disable-next-line no-control-regex
  const clean = name.normalize('NFC').replace(/[/\\:*?"<>|\u0000-\u001f]+/g, ' ').replace(/^[.\s]+/, '').trim(), ext = /\.(docx|xlsx|csv)$/.exec(clean)?.[0];
  if (!ext) throw bad('Unknown file type.');
  const base = clean.slice(0, -ext.length).slice(0, 100).trim() || 'File';
  // Nothing is ever overwritten: a person may be editing the earlier one.
  for (let i = 1; i < 1000; i++) {
    const n = `${base}${i > 1 ? ` (${i})` : ''}${ext}`, file = path.join(dir(ws), n);
    try { fs.writeFileSync(file, data, { mode: 0o600, flag: 'wx' }); return { name: n, file }; } catch (e: any) { if (e.code !== 'EEXIST') throw e; }
  }
  throw bad('Too many files with this name. Delete old ones first.');
}
export function listFiles(ws: string) {
  if (!fs.existsSync(dir(ws))) return [];
  return fs.readdirSync(dir(ws)).filter((f) => !f.startsWith('.') && NAME.test(f)).map((name) => { const s = fs.statSync(path.join(dir(ws), name)); return { name, size: s.size, created_at: s.mtime.toISOString() }; }).sort((x, y) => (x.created_at < y.created_at ? 1 : -1));
}
export function filePath(ws: string, name: string) {
  const f = path.join(dir(ws), name);
  if (!NAME.test(name) || name.startsWith('.') || !fs.existsSync(f)) throw notFound('File');
  return f;
}
export const removeFiles = (ws: string) => fs.rmSync(dir(ws), { recursive: true, force: true });
export const filesDir = dir;

export function saveReport(ws: string, o: { format: Format; from: string; to: string; comments?: string }, actor: Actor) {
  const r = saveFile(ws, reportName(ws, o.to, o.format), o.format === 'docx' ? reportDocx(ws, o.from, o.to, o.comments) : reportXlsx(ws, o.from, o.to));
  audit(ws, actor, 'file.created', 'file', undefined, { name: r.name });
  return r;
}
export function saveDocument(ws: string, o: { title: string; markdown: string }, actor: Actor) {
  const w = workspace(ws), blocks = fromMarkdown(o.markdown), first = blocks[0];
  if (first?.kind === 'heading' && first.text.toLowerCase() === o.title.trim().toLowerCase()) blocks.shift();
  const r = saveFile(ws, `${o.title}.docx`, docx({ title: o.title, blocks, color: w.branding.color, logo: logoOf(w) }));
  audit(ws, actor, 'file.created', 'file', undefined, { name: r.name });
  return r;
}
export function saveSpreadsheet(ws: string, o: { title: string; sheets: Sheet[] }, actor: Actor) {
  for (const s of o.sheets) if (s.rows.some((r) => r.length > s.columns.length)) throw bad(`A row on "${s.name}" has more cells than there are columns.`);
  const r = saveFile(ws, `${o.title}.xlsx`, xlsx(o.sheets));
  audit(ws, actor, 'file.created', 'file', undefined, { name: r.name });
  return r;
}
