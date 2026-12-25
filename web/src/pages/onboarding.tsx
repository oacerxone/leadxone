import { useState } from 'react';
import { useNavigate } from 'react-router';
import { Check } from 'lucide-react';
import clsx from 'clsx';
import { toast } from 'sonner';
import { api, qc, useAct, useApp, useGet, type Row } from '../lib.tsx';
import { Area, Btn, Card, Field, FilePick, Group, Inp, Load, Sel } from '../ui.tsx';
import { EmailSetup } from './email-setup.tsx';
import { ImportSteps } from './contacts.tsx';

const CURRENCIES = ['USD', 'EUR', 'GBP', 'INR', 'AED', 'AUD', 'CAD', 'CHF', 'JPY', 'SGD', 'ZAR', 'BRL', 'NGN', 'KES', 'SAR'];
export function Onboarding({ first }: { first: boolean }) {
  const { setWs } = useApp(), nav = useNavigate(), zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const [step, setStep] = useState(0), [industry, setIndustry] = useState<string | null>(null), [f, setF] = useState<Row>({ name: '', description: '', address: '', website: '', timezone: zone, currency: 'USD', tone: '', color: '#1f4fd8' }), [logo, setLogo] = useState<File | null>(null), [ws, setNew] = useState<Row | null>(null);
  const templates = useGet<Row[]>('/templates'), up = (k: string) => (e: any) => setF({ ...f, [k]: e.target.value });
  const create = useAct(async () => { const { name, color, ...p } = f, w = await api('POST', '/workspaces', { name, industry, profile: { ...p, legalName: name }, branding: { color } }); if (logo) { const d = new FormData(); d.append('file', logo); await api('POST', `/w/${w.id}/brand/logo`, d).catch(() => toast.error('The logo could not be saved. Add a PNG or JPEG under Settings, Brand kit.')); } return w; }, { then: (w) => { setNew(w); setWs(w.id); setStep(2); nav('/welcome', { replace: true }); } });
  const restore = useAct((file: File) => { const d = new FormData(); d.append('file', file); return api('POST', '/workspaces/import', d); }, { ok: 'Workspace imported', then: (w) => { setWs(w.id); nav('/', { replace: true }); } });
  const done = () => { void qc.invalidateQueries(); nav('/', { replace: true }); };
  const steps = ['Your business', 'Your industry', 'Your email', 'Your contacts'];
  return <div className="flex min-h-dvh bg-canvas max-md:flex-col">
    <aside className="flex w-[310px] flex-none flex-col border-r border-rule bg-surface p-7 max-md:w-full max-md:border-b max-md:border-r-0 max-md:p-5">
      <div className="flex items-center gap-3"><img src="/icon.svg" alt="" className="size-9" /><div><div className="text-[1.2rem] font-semibold leading-tight text-ink">{first || ws ? 'Set up Leadxone' : 'New workspace'}</div><div className="text-[.86rem] text-muted">Local-first workspace</div></div></div>
      <p className="mt-3 text-[.92rem] text-muted max-md:hidden">Everything stays on this computer. You can adjust any of these settings later.</p>
      <ol className="mt-8 space-y-2 max-md:mt-4 max-md:flex max-md:gap-2 max-md:space-y-0 max-md:overflow-x-auto">
        {steps.map((s, i) => <li key={s} aria-current={i === step ? 'step' : undefined} className={clsx('flex items-center gap-3 rounded-xl px-3 py-2 max-md:px-2.5 max-md:py-1.5', i === step ? 'bg-brand-soft font-semibold text-brand-text' : i < step ? 'text-ink' : 'text-muted')}>
          <span className={clsx('grid size-6 flex-none place-items-center rounded-full text-[.85rem]', i < step ? 'bg-good-soft text-good' : i === step ? 'bg-brand text-white' : 'border border-rule-strong text-muted')}>{i < step ? <Check size={14} aria-hidden="true" /> : i + 1}</span>
          <span className="whitespace-nowrap max-md:text-[.9rem]">{s}</span>
        </li>)}
      </ol>
      {!first && !ws && <button className="mt-auto pt-8 text-left text-[.92rem] link max-md:pt-4" onClick={() => nav('/')}>Back without creating</button>}
    </aside>
    <main className="flex-1 overflow-auto px-8 py-10 max-sm:px-4 max-sm:py-6"><div className="mx-auto max-w-[700px]">
      {step === 0 && <Card className="p-7 max-sm:p-5"><form className="space-y-4" onSubmit={(e) => { e.preventDefault(); setStep(1); }}><h1>Tell us about your business</h1><p className="text-muted">Used to personalize email templates, signatures, and optional AI drafts.</p>
        <Field label="Business name"><Inp required autoFocus maxLength={100} value={f.name} onChange={up('name')} /></Field>
        <Field label="What do you offer, and to whom?" help="Used to draft emails and to qualify leads."><Area value={f.description} onChange={up('description')} /></Field>
        <Field label="How should your business sound?"><Inp value={f.tone} onChange={up('tone')} placeholder="Friendly, short sentences, no jargon" /></Field>
        <div className="flex flex-wrap items-end gap-6"><Group label="Logo" help="PNG or JPEG. Optional."><div className="flex items-center gap-3"><FilePick accept="image/png,image/jpeg" onFile={setLogo}>{logo ? 'Replace' : 'Choose a picture'}</FilePick>{logo && <span className="max-w-48 truncate text-muted">{logo.name}</span>}</div></Group><Field label="Main colour" help="For emails and documents."><input type="color" className="h-9 w-16 rounded border border-rule" value={f.color} onChange={up('color')} /></Field></div>
        <Field label="Postal address" help="Marketing email must show where the sender can be reached, so campaigns cannot start without it."><Inp value={f.address} onChange={up('address')} autoComplete="street-address" /></Field>
        <div className="grid gap-4 sm:grid-cols-3"><Field label="Website"><Inp value={f.website} onChange={up('website')} placeholder="https://" /></Field><Field label="Time zone"><Sel value={f.timezone} onChange={(v) => setF({ ...f, timezone: v })} options={Intl.supportedValuesOf('timeZone').map((z) => [z, z.replaceAll('_', ' ')])} /></Field><Field label="Currency"><Sel value={f.currency} onChange={(v) => setF({ ...f, currency: v })} options={CURRENCIES.map((c) => [c, c])} /></Field></div>
        <div className="flex flex-wrap items-center gap-3 border-t border-rule pt-4"><Btn kind="primary" type="submit">Continue</Btn><FilePick accept=".zip" kind="ghost" busy={restore.busy} onFile={(x) => restore.run(x)}>Import a workspace instead</FilePick></div></form></Card>}
      {step === 1 && <Card className="p-7 max-sm:p-5"><h1>Which industry is closest?</h1><p className="mt-1 text-muted">Preloads contact fields, pipeline stages, lead scoring, email templates, and starter workflows. Nothing runs until you publish it.</p>
        <Load q={templates}>{(l) => <div role="radiogroup" aria-label="Industry" className="mt-5 grid gap-2">{[...l, { key: null, name: 'Start empty', description: 'A basic sales pipeline and nothing else.' }].map((t: Row) => <button key={t.key ?? 'none'} role="radio" aria-checked={industry === t.key} onClick={() => setIndustry(t.key)} className={clsx('flex w-full items-start gap-3 rounded-xl border px-4 py-3 text-left transition-colors', industry === t.key ? 'border-brand bg-brand-soft/60' : 'border-rule bg-surface hover:bg-panel')}><span className={clsx('mt-1 size-4 flex-none rounded-full border-2', industry === t.key ? 'border-[5px] border-brand' : 'border-[var(--rule-strong)]')} /><span><span className="block font-semibold text-ink">{t.name}</span><span className="block text-[.92rem] text-muted">{t.description}</span></span></button>)}</div>}</Load>
        <div className="mt-6 flex flex-wrap gap-2 border-t border-rule pt-4"><Btn onClick={() => setStep(0)}>Back</Btn><Btn kind="primary" busy={create.busy} onClick={() => create.run()}>Create workspace</Btn></div></Card>}
      {step === 2 && ws && <div><h1>Connect the mailbox you write from</h1><p className="mb-5 mt-1 text-muted">Leadxone sends from your own account at a careful pace and watches for replies.</p>
        <EmailSetup nested wsId={ws.id} onDone={() => setStep(3)} doneLabel="Continue to contacts" /><div className="mt-5 border-t border-rule pt-4"><Btn kind="ghost" onClick={() => setStep(3)}>Skip for now</Btn></div></div>}
      {step === 3 && ws && <Card className="p-7 max-sm:p-5"><h1>Bring in your contacts</h1><p className="mb-5 mt-1 text-muted">Choose a CSV or Excel file. You preview every change before anything is saved.</p><ImportSteps wsId={ws.id} onDone={done} /><div className="mt-6 border-t border-rule pt-4"><Btn kind="ghost" onClick={done}>Skip and open Leadxone</Btn></div></Card>}
    </div></main></div>;
}
