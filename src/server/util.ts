import { DateTime } from 'luxon';

export const emailRe = /^[^\s@<>()",;:\\]+@[^\s@<>()",;:\\]+\.[a-z0-9-]{2,}$/i;
export const normEmail = (e: unknown) => { const v = String(e ?? '').trim().toLowerCase().replace(/^mailto:/, ''); return v && v.length <= 254 && emailRe.test(v) ? v : null; };
export const normPhone = (p: unknown) => { const raw = String(p ?? '').trim(); const d = raw.replace(/[^\d]/g, ''); return d.length >= 6 && d.length <= 15 ? (raw.startsWith('+') ? '+' : '') + d : null; };
export const domainOf = (email: string) => email.split('@')[1] ?? '';
export const validZone = (z: unknown): z is string => typeof z === 'string' && !!z && DateTime.local().setZone(z).isValid;
export const escapeHtml = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
export function path(obj: any, p: string): any {
  let cur = obj;
  for (const k of p.split('.')) { if (cur == null || typeof cur !== 'object' || !Object.hasOwn(cur, k)) return undefined; cur = cur[k]; }
  return cur;
}
/** {{path.to.value}} or {{path|fallback}}. No code is ever evaluated. */
export function fill(template: string, data: object, escape = false): string {
  return template.replace(/\{\{\s*([\w.-]+)\s*(?:\|([^}]*))?\}\}/g, (_, p: string, fb?: string) => {
    const v = path(data, p);
    const s = v === undefined || v === null || v === '' ? (fb ?? '').trim() : typeof v === 'object' ? JSON.stringify(v) : String(v);
    return escape ? escapeHtml(s) : s;
  });
}
export const variablesIn = (t: string) => [...t.matchAll(/\{\{\s*([\w.-]+)\s*(\|[^}]*)?\}\}/g)].map((m) => ({ path: m[1], hasFallback: !!m[2] }));

export interface Window { days: number[]; start: string; end: string }
/** The given time if it is inside the window, otherwise the start of the next one. */
export function nextInWindow(ms: number, zone: string, w?: Partial<Window> | null): number {
  if (!w?.start || !w?.end || !w.days?.length) return ms;
  let t = DateTime.fromMillis(ms).setZone(validZone(zone) ? zone : 'utc');
  const at = (d: DateTime, hm: string) => { const [h, m] = hm.split(':').map(Number); return d.set({ hour: h || 0, minute: m || 0, second: 0, millisecond: 0 }); };
  for (let i = 0; i < 9; i++) {
    if (w.days.includes(t.weekday)) {
      if (t < at(t, w.start)) return at(t, w.start).toMillis();
      if (t < at(t, w.end)) return t.toMillis();
    }
    t = t.plus({ days: 1 }).startOf('day');
  }
  return ms;
}
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
export function htmlToText(html: string) {
  return html
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_, h, t) => (t.replace(/<[^>]+>/g, '').trim() === h ? h : `${t} (${h})`))
    .replace(/<li[^>]*>/gi, '• ').replace(/<(br|\/p|\/div|\/h[1-6]|\/li|\/tr)[^>]*>/gi, '\n').replace(/<[^>]+>/g, '')
    .replace(/&(#\d+|\w+);/g, (m, e: string) => (e[0] === '#' ? String.fromCodePoint(Number(e.slice(1))) : (ENTITIES[e] ?? m)))
    .replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
/** The new part of a reply, without the quoted history below it. */
export function stripQuoted(text: string) {
  const lines = text.replace(/\r/g, '').split('\n');
  const cut = lines.findIndex((l, i) => /^\s*(On .+wrote:|-{2,}\s*Original Message\s*-{2,}|_{10,}|From:\s.+)\s*$/i.test(l) || (/^\s*On .+/.test(l) && /wrote:\s*$/.test(lines[i + 1] ?? '')) || (l.startsWith('>') && lines.slice(i).every((x) => !x.trim() || x.startsWith('>'))));
  return (cut > 0 ? lines.slice(0, cut) : lines).join('\n').trim();
}
export const csvCell = (v: unknown) => {
  let s = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  // Stop spreadsheets from executing exported cells as formulas.
  if (/^[=+\-@\t\r]/.test(s) && !/^[+-]?\d[\d\s().-]*$/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
export const toCsv = (cols: string[], rows: unknown[][]) => [cols, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n');
