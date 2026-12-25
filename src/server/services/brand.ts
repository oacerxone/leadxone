import fs from 'node:fs';
import path from 'node:path';
import { cfg, db, workspace, bad, audit, type Actor } from '../ctx.ts';
import { iso, newId, type Row } from '../db.ts';
import { picture, type Picture } from '../office.ts';
import { brandedEmail } from '../../shared/brand.ts';

/** What an assistant has to know to write and design for this business. Only people fill it in. */
const ASKS: { key: string; label: string; why: string; has: (w: Row, b: Row) => unknown }[] = [
  { key: 'description', label: 'What the business does', why: 'Every email, ad and page builds on it.', has: (w) => w.profile.description },
  { key: 'audience', label: 'Who the customers are', why: 'Decides whom to address and which problems to name.', has: (_, b) => b.audience },
  { key: 'services', label: 'Products, services and prices', why: 'Without them nothing concrete can be offered.', has: (w) => w.profile.services },
  { key: 'tone', label: 'Tone of voice', why: 'Keeps all texts sounding like the same business.', has: (w) => w.profile.tone },
  { key: 'facts', label: 'Facts that may be claimed', why: 'Only these results, awards and guarantees may appear in marketing.', has: (_, b) => b.facts },
  { key: 'logo', label: 'Logo', why: 'Shown on reports and documents.', has: (w) => w.branding.logoFile },
  { key: 'logoUrl', label: 'Web address of the logo', why: 'Emails can only show a logo that is on your website.', has: (w) => w.branding.logoUrl },
  { key: 'signature', label: 'Email signature', why: 'Ends every branded email.', has: (w) => w.profile.signature },
];
export function brandKit(ws: string) {
  const w = workspace(ws), b: Row = w.settings.brand ?? {}, p = w.profile;
  const missing = ASKS.filter((a) => !String(a.has(w, b) ?? '').trim()).map(({ has, ...a }) => a);
  return {
    business: { name: p.legalName || w.name, website: p.website ?? '', phone: p.phone ?? '', description: p.description ?? '', services: p.services ?? '', audience: b.audience ?? '' },
    writing: { tone: p.tone ?? '', guidelines: b.guidelines ?? '', facts: b.facts ?? '', avoid: b.avoid ?? [], questions: b.questions ?? '', signature: p.signature ?? '' },
    look: { color: w.branding.color ?? '#1f4fd8', secondColor: b.secondColor ?? '', logoUrl: w.branding.logoUrl ?? '', hasLogo: !!w.branding.logoFile, bookingUrl: b.bookingUrl ?? '' },
    missing, complete: ASKS.length - missing.length, of: ASKS.length,
    starterEmail: brandedEmail({ name: p.legalName || w.name, color: w.branding.color, logoUrl: w.branding.logoUrl, signature: p.signature, website: p.website, bookingUrl: b.bookingUrl }),
  };
}
/** The part that goes with a writing task. */
export function brandForWriting(ws: string) {
  const k = brandKit(ws);
  return { audience: k.business.audience, tone: k.writing.tone, guidelines: k.writing.guidelines, approvedFacts: k.writing.facts, avoid: k.writing.avoid, answersToCommonQuestions: k.writing.questions };
}
/** The name can come from an imported workspace file, so it is checked before anything is read or deleted. */
export const isLogoId = (id: unknown): id is string => typeof id === 'string' && /^brd_[0-9a-z]{20,30}$/.test(id);
const file = (id: string) => path.join(cfg.dataDir, 'files', id);
export const deleteLogoFile = (id: unknown) => { if (isLogoId(id)) fs.rmSync(file(id), { force: true }); };
export function logoOf(w: Row): Picture | null {
  const id = w.branding?.logoFile;
  if (!isLogoId(id) || !fs.existsSync(file(id))) return null;
  return picture(fs.readFileSync(file(id)));
}
export function setLogo(ws: string, data: Buffer, actor: Actor) {
  if (data.length > 3_000_000) throw bad('Choose a logo smaller than 3 MB.');
  const p = picture(data);
  if (!p || !p.width || !p.height) throw bad('Choose a PNG or JPEG picture.');
  const id = newId('brd'), old = workspace(ws).branding.logoFile;
  fs.writeFileSync(file(id), data, { mode: 0o600 });
  db.update('workspaces', ws, { branding: { ...workspace(ws).branding, logoFile: id }, updated_at: iso() });
  deleteLogoFile(old);
  audit(ws, actor, 'brand.logo_changed', 'workspace', ws);
  return { logoFile: id };
}
export function removeLogo(ws: string, actor: Actor) {
  const { logoFile, ...branding } = workspace(ws).branding;
  db.update('workspaces', ws, { branding, updated_at: iso() });
  if (logoFile) { deleteLogoFile(logoFile); audit(ws, actor, 'brand.logo_removed', 'workspace', ws); }
}
/** Words the business does not want to use. Whole words only, so "cure" does not match "secure". */
export function avoided(ws: string, text: string): string[] {
  const list: string[] = workspace(ws).settings.brand?.avoid ?? [];
  return list.filter((a) => a.trim() && new RegExp(`(?<![\\p{L}\\p{N}])${a.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')}(?![\\p{L}\\p{N}])`, 'iu').test(text));
}
