import fs from 'node:fs';
import { z } from 'zod';
import { audit, bad, workspace, notFound } from '../ctx.ts';
import type { Row } from '../db.ts';
import { fileReply, route } from '../http.ts';
import { DOCX_TYPE, XLSX_TYPE } from '../office.ts';
import * as B from '../services/brand.ts';
import * as G from '../services/google.ts';
import * as R from '../services/report.ts';
import * as S from '../services/sheets.ts';
import { getIntegration, publicIntegration } from '../services/collector.ts';
import { upload } from './system.ts';

const TYPES: Record<string, string> = { docx: DOCX_TYPE, xlsx: XLSX_TYPE, csv: 'text/csv; charset=utf-8' };
const saved = (f: { name: string; file: string }) => ({ name: f.name, file: f.file });
export function officeRoutes() {
  const range = z.object({ from: z.iso.datetime(), to: z.iso.datetime() }).refine((r) => r.from < r.to, 'The end must be after the start.');
  for (const f of ['docx', 'xlsx'] as const) route('GET', `/w/:ws/analytics.${f}`, { scope: 'read', query: range }, ({ ws, q, reply }) => fileReply(reply, R.reportName(ws, q.to, f), f === 'docx' ? R.reportDocx(ws, q.from, q.to) : R.reportXlsx(ws, q.from, q.to), TYPES[f]));

  // Files that automations and assistants leave for the person. An assistant can add one, but not read or delete any.
  route('GET', '/w/:ws/files', { scope: 'human' }, ({ ws }) => ({ files: R.listFiles(ws), folder: R.filesDir(ws) }));
  route('GET', '/w/:ws/files/:name', { scope: 'human' }, ({ ws, p, reply }) => fileReply(reply, p.name, fs.readFileSync(R.filePath(ws, p.name)), TYPES[p.name.split('.').pop()!]));
  route('DELETE', '/w/:ws/files/:name', { scope: 'human' }, ({ ws, p, actor }) => { fs.rmSync(R.filePath(ws, p.name)); audit(ws, actor, 'file.deleted', 'file', undefined, { name: p.name }); });
  route('POST', '/w/:ws/files/report', { scope: 'draft', body: z.object({ format: z.enum(['docx', 'xlsx']), days: z.number().int().min(1).max(730).default(30), comments: z.string().max(20_000).optional() }) }, ({ ws, body, actor }) => saved(R.saveReport(ws, { format: body.format, ...R.lastDays(body.days), comments: body.comments }, actor)));
  route('POST', '/w/:ws/files/document', { scope: 'draft', body: z.object({ title: z.string().trim().min(1).max(150), markdown: z.string().min(1).max(500_000) }) }, ({ ws, body, actor }) => saved(R.saveDocument(ws, body, actor)));
  const cell = z.union([z.string().max(32_000), z.number(), z.boolean(), z.null()]);
  route('POST', '/w/:ws/files/spreadsheet', { scope: 'draft', body: z.object({ title: z.string().trim().min(1).max(150), sheets: z.array(z.object({ name: z.string().min(1).max(60), columns: z.array(z.string().max(200)).min(1).max(100), rows: z.array(z.array(cell).max(100)).max(20_000) })).min(1).max(20) }) }, ({ ws, body, actor }) => saved(R.saveSpreadsheet(ws, body, actor)));

  // Online sheets. Only a person decides which address is read and how; an assistant may ask for a fresh look.
  const mapping = z.record(z.string().max(500), z.string().max(70).nullable());
  const sheet = z.object({ name: z.string().trim().min(1).max(100), url: z.string().max(2000), mapping, every_minutes: z.number().int().refine((n) => S.INTERVALS.includes(n), 'is not one of the choices').default(15),
    options: z.object({ mode: z.enum(['fill', 'overwrite', 'skip']).default('fill'), tags: z.array(z.string().max(60)).max(20).default([]), listName: z.string().max(100).optional(), consent: z.object({ basis: z.string().min(2).max(200), evidence: z.string().min(5, 'needs a short explanation').max(1000) }).nullish() }) });
  const shown = (s: Row, agent: boolean) => (agent ? { id: s.id, name: s.name, status: s.status, last_error: s.last_error, last_sync_at: s.last_sync_at, every_minutes: s.every_minutes, rows: s.stats.rows, created: s.stats.created } : s);
  route('GET', '/w/:ws/sheets', { scope: 'read' }, ({ ws, actor }) => S.listSheets(ws).map((s) => shown(s, actor.type !== 'user')));
  route('POST', '/w/:ws/sheets/preview', { scope: 'human', body: z.object({ url: z.string().max(2000) }) }, ({ ws, body }) => S.previewSheet(ws, body.url));
  route('POST', '/w/:ws/sheets', { scope: 'human', body: sheet }, ({ ws, body, actor }) => S.saveSheet(ws, null, body, actor));
  route('PUT', '/w/:ws/sheets/:id', { scope: 'human', body: sheet }, ({ ws, p, body, actor }) => S.saveSheet(ws, p.id, body, actor));
  route('POST', '/w/:ws/sheets/:id/status', { scope: 'human', body: z.object({ status: z.enum(['active', 'paused']) }) }, ({ ws, p, body, actor }) => S.setSheetStatus(ws, p.id, body.status, actor));
  route('POST', '/w/:ws/sheets/:id/sync', { scope: 'execute' }, async ({ ws, p, actor }) => {
    const s = S.listSheets(ws).find((x) => x.id === p.id);
    if (!s) throw notFound('Online sheet');
    if (s.status === 'paused' && actor.type !== 'user') throw bad('This sheet is paused. Only a person can switch it on again.');
    return S.syncSheet(s.id, actor);
  });
  route('DELETE', '/w/:ws/sheets/:id', { scope: 'human' }, ({ ws, p, actor }) => S.removeSheet(ws, p.id, actor));

  const kind = z.enum(['contacts', 'report_sheet', 'report_doc']);
  route('GET', '/w/:ws/google', { scope: 'human' }, ({ ws }) => publicIntegration(getIntegration(ws, 'google')));
  route('POST', '/w/:ws/google/login', { scope: 'human', body: z.object({ clientId: z.string().trim().max(300), clientSecret: z.string().trim().max(300).optional() }) }, ({ ws, body, actor }) => G.startGoogle(ws, body, actor));
  route('POST', '/w/:ws/google/push', { scope: 'human', body: z.object({ kind }) }, ({ ws, body, actor }) => G.pushGoogle(ws, body.kind, actor));
  route('PUT', '/w/:ws/google/auto', { scope: 'human', body: z.object({ auto: z.array(kind).max(3) }) }, ({ ws, body, actor }) => G.setGoogleAuto(ws, body.auto, actor));

  route('GET', '/w/:ws/brand', { scope: 'read' }, ({ ws }) => B.brandKit(ws));
  route('POST', '/w/:ws/brand/logo', { scope: 'human' }, async ({ ws, req, actor }) => B.setLogo(ws, (await upload(req)).buf, actor));
  route('DELETE', '/w/:ws/brand/logo', { scope: 'human' }, ({ ws, actor }) => B.removeLogo(ws, actor));
  route('GET', '/w/:ws/brand/logo/:id', { scope: 'human', query: z.object({}).loose() }, ({ ws, p, reply }) => { const w = workspace(ws), l = B.logoOf(w); if (!l || w.branding.logoFile !== p.id) throw notFound('Logo'); return fileReply(reply, `logo.${l.type}`, Buffer.from(l.data), `image/${l.type}`); });
}
