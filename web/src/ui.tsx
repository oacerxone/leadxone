import { useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type TextareaHTMLAttributes } from 'react';
import { Dialog, DropdownMenu, Switch as RSwitch, Tooltip } from 'radix-ui';
import { AlertTriangle, Check, CircleAlert, CircleCheck, CircleDashed, CirclePause, CircleX, Clock, Copy, Info, LoaderCircle, MoreHorizontal, X, type LucideIcon } from 'lucide-react';
import type { UseQueryResult } from '@tanstack/react-query';
import clsx from 'clsx';
import { toast } from 'sonner';
import { CLASSIFICATION_LABELS, LIFECYCLE_LABELS } from '../../src/shared/constants.ts';
import type { Row } from './lib.tsx';

type Kind = 'primary' | 'plain' | 'ghost' | 'danger';
export function Btn({ kind = 'plain', busy, icon: I, sm, className, children, label, ...p }: ButtonHTMLAttributes<HTMLButtonElement> & { kind?: Kind; busy?: boolean; icon?: LucideIcon; sm?: boolean; label?: string }) {
  const b = <button type="button" aria-label={label} {...p} disabled={p.disabled || busy} className={clsx('btn', `btn-${kind}`, sm && 'btn-sm', className)}>{busy ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : I && <I aria-hidden="true" />}{children}</button>;
  return label ? <Tip text={label}>{b}</Tip> : b;
}
export const Tip = ({ text, children }: { text: ReactNode; children: ReactNode }) => (
  <Tooltip.Root><Tooltip.Trigger asChild>{children}</Tooltip.Trigger><Tooltip.Portal><Tooltip.Content sideOffset={6} className="z-[90] max-w-[280px] rounded-lg bg-[var(--tooltip-bg)] px-3 py-1.5 text-[.9rem] text-[var(--tooltip-ink)] shadow-[var(--shadow-md)]">{text}</Tooltip.Content></Tooltip.Portal></Tooltip.Root>);
export const Inp = ({ className, ...p }: InputHTMLAttributes<HTMLInputElement>) => <input {...p} className={clsx('inp', className)} />;
export const Area = ({ className, ...p }: TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea rows={3} {...p} className={clsx('inp', className)} />;
export type Opt = [string, string] | { value: string; label: string };
export function Sel({ value, onChange, options, empty, className, ...p }: { value: string | null | undefined; onChange: (v: string) => void; options: Opt[]; empty?: string; className?: string; disabled?: boolean; 'aria-label'?: string; id?: string }) {
  const o = options.map((x) => (Array.isArray(x) ? { value: x[0], label: x[1] } : x));
  return <select {...p} className={clsx('inp', className)} value={value ?? ''} onChange={(e) => onChange(e.target.value)}>{empty !== undefined && <option value="">{empty}</option>}{value && !o.some((x) => x.value === value) && <option value={value}>Unavailable choice</option>}{o.map((x) => <option key={x.value} value={x.value}>{x.label}</option>)}</select>;
}
export function Field({ label, help, children, className, error }: { label: string; help?: ReactNode; children: ReactNode; className?: string; error?: string }) {
  return <label className={clsx('block cursor-default', className)}><span className="mb-1.5 block text-[.92rem] font-semibold text-ink">{label}</span>{children}{help && <span className="mt-1.5 block text-[.88rem] text-muted">{help}</span>}{error && <span className="mt-1 block text-[.88rem] text-bad">{error}</span>}</label>;
}
/** For groups of controls, where a label element would steal clicks. */
export function Group({ label, help, children, className }: { label: string; help?: ReactNode; children: ReactNode; className?: string }) {
  const id = useId();
  return <div role="group" aria-labelledby={id} className={className}><div id={id} className="mb-1.5 text-[.92rem] font-semibold text-ink">{label}</div>{children}{help && <div className="mt-1.5 text-[.88rem] text-muted">{help}</div>}</div>;
}
export const Tick = ({ checked, onChange, children, disabled }: { checked: boolean; onChange: (v: boolean) => void; children?: ReactNode; disabled?: boolean }) => <label className="inline-flex items-start gap-2.5 py-0.5"><input type="checkbox" className="mt-[3px] size-4 flex-none accent-[var(--brand)]" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} /><span>{children}</span></label>;
export const Toggle = ({ checked, onChange, label, help }: { checked: boolean; onChange: (v: boolean) => void; label: string; help?: ReactNode }) => (
  <div className="flex items-start gap-3"><RSwitch.Root checked={checked} onCheckedChange={onChange} aria-label={label} className="relative mt-0.5 h-[22px] w-[40px] flex-none rounded-full bg-[var(--rule-strong)] transition-colors data-[state=checked]:bg-brand"><RSwitch.Thumb className="block size-4 translate-x-[3px] rounded-full bg-white shadow-xs transition-transform data-[state=checked]:translate-x-[21px]" /></RSwitch.Root>
    <div className="min-w-0"><div className="font-medium text-ink">{label}</div>{help && <div className="text-[.9rem] text-muted">{help}</div>}</div></div>);

export function Card({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={clsx('card', className)}>{children}</div>;
}
export function CardHead({ title, sub, actions, className }: { title: ReactNode; sub?: ReactNode; actions?: ReactNode; className?: string }) {
  return <div className={clsx('card-head', className)}><div className="min-w-0 flex-1"><h2 className="truncate">{title}</h2>{sub && <div className="text-[.9rem] text-muted">{sub}</div>}</div>{actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}</div>;
}
export function TableWrap({ label, children, className }: { label?: string; children: ReactNode; className?: string }) {
  return <div tabIndex={0} role="region" aria-label={label ?? 'Data table'} className={clsx('table-wrap', className)}>{children}</div>;
}

export function Modal({ open, onClose, title, sub, children, footer, wide, side }: { open: boolean; onClose: () => void; title: string; sub?: ReactNode; children: ReactNode; footer?: ReactNode; wide?: boolean; side?: boolean }) {
  return <Dialog.Root open={open} onOpenChange={(o) => !o && onClose()}><Dialog.Portal><Dialog.Overlay className="fixed inset-0 z-50 bg-black/40 backdrop-blur-[1px]" />
    <Dialog.Content aria-describedby={undefined} onInteractOutside={(e) => { if ((e.target as HTMLElement)?.closest?.('[data-sonner-toaster]')) e.preventDefault(); }} className={clsx('dlg fixed z-[51] flex flex-col border border-rule bg-surface shadow-[var(--shadow-lg)]', side ? 'inset-y-0 right-0 h-dvh w-[min(640px,100vw)] border-r-0 border-y-0' : ['left-1/2 top-[6vh] max-h-[88dvh] -translate-x-1/2 rounded-2xl max-sm:top-3 max-sm:max-h-[calc(100dvh-1.5rem)]', wide ? 'w-[min(940px,calc(100vw-1.5rem))]' : 'w-[min(560px,calc(100vw-1.5rem))]'])}>
      <div className="flex items-start gap-4 border-b border-rule px-6 py-4 max-sm:px-4"><div className="min-w-0 flex-1"><Dialog.Title className="text-[1.18rem] font-semibold text-ink">{title}</Dialog.Title>{sub && <div className="mt-0.5 text-[.92rem] text-muted">{sub}</div>}</div><Dialog.Close asChild><button className="btn btn-ghost btn-sm -mr-1.5" aria-label="Close"><X /></button></Dialog.Close></div>
      <div className="min-h-0 flex-1 overflow-auto p-6 max-sm:p-4">{children}</div>{footer && <div className="flex flex-wrap justify-end gap-2 border-t border-rule bg-canvas/60 px-6 py-3.5 max-sm:px-4">{footer}</div>}
    </Dialog.Content></Dialog.Portal></Dialog.Root>;
}
export interface MenuItem { label: string; icon?: LucideIcon; run: () => void; danger?: boolean; hide?: boolean; disabled?: boolean }
export function Menu({ items, trigger, label = 'More actions' }: { items: MenuItem[]; trigger?: ReactNode; label?: string }) {
  const l = items.filter((i) => !i.hide);
  if (!l.length) return null;
  return <DropdownMenu.Root><DropdownMenu.Trigger asChild>{trigger ?? <button type="button" className="btn btn-ghost btn-sm" aria-label={label} onClick={(e) => e.stopPropagation()}><MoreHorizontal /></button>}</DropdownMenu.Trigger>
    <DropdownMenu.Portal><DropdownMenu.Content align="end" sideOffset={4} className="menu" onClick={(e) => e.stopPropagation()}>{l.map((i) => <DropdownMenu.Item key={i.label} disabled={i.disabled} className={clsx('menu-item', i.danger && 'text-bad [&_svg]:!text-bad')} onSelect={() => i.run()}>{i.icon && <i.icon aria-hidden="true" />}{i.label}</DropdownMenu.Item>)}</DropdownMenu.Content></DropdownMenu.Portal></DropdownMenu.Root>;
}
export function Page({ title, sub, actions, children, fill, back }: { title: ReactNode; sub?: ReactNode; actions?: ReactNode; children: ReactNode; fill?: boolean; back?: ReactNode }) {
  useEffect(() => { document.title = typeof title === 'string' ? `${title} · Leadxone` : 'Leadxone'; }, [title]);
  return <div className={clsx('mx-auto flex w-full max-w-[1440px] flex-col', fill ? 'h-full min-h-0' : 'min-h-full')}>
    <header className="flex flex-wrap items-center gap-x-4 gap-y-3 px-6 pb-4 pt-6 max-sm:px-4 max-sm:pt-4">{back}<div className="min-w-0 flex-1 basis-56"><h1>{title}</h1>{sub && <div className="mt-1 text-[.95rem] text-muted">{sub}</div>}</div>{actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}</header>
    <div className={clsx('flex-1 px-6 max-sm:px-4', fill ? 'flex min-h-0 flex-col' : 'pb-12')}>{children}</div></div>;
}
export function Section({ title, sub, actions, children, className }: { title: string; sub?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return <section className={clsx('mt-7 first:mt-1', className)}><div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1.5"><div className="min-w-0 flex-1"><h2>{title}</h2>{sub && <div className="mt-0.5 max-w-[75ch] text-[.92rem] text-muted">{sub}</div>}</div>{actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}</div>{children}</section>;
}
export function Empty({ title, children, actions, icon: I }: { title: string; children?: ReactNode; actions?: ReactNode; icon?: LucideIcon }) {
  return <div className="card flex max-w-[58ch] items-start gap-4 p-6 max-sm:flex-col">{I && <div className="grid size-11 flex-none place-items-center rounded-xl bg-brand-soft text-brand"><I className="size-5" aria-hidden="true" /></div>}<div className="min-w-0"><h2>{title}</h2>{children && <div className="mt-1 text-muted">{children}</div>}{actions && <div className="mt-4 flex flex-wrap gap-2">{actions}</div>}</div></div>;
}
export function Load<T>({ q, children, rows = 6 }: { q: UseQueryResult<T>; children: (d: T) => ReactNode; rows?: number }) {
  if (q.data !== undefined) return <>{children(q.data)}</>;
  if (q.error) return <Note kind="bad" title="This could not be loaded" action={<Btn sm onClick={() => q.refetch()}>Try again</Btn>}>{(q.error as Error).message}</Note>;
  return <div aria-busy="true" aria-label="Loading" className="card animate-pulse space-y-3 p-5">{Array.from({ length: rows }, (_, i) => <div key={i} className="h-4 rounded-md bg-panel" style={{ width: `${92 - ((i * 17) % 38)}%` }} />)}</div>;
}
export function Note({ kind = 'info', title, children, action }: { kind?: 'info' | 'warn' | 'bad' | 'good'; title?: ReactNode; children?: ReactNode; action?: ReactNode }) {
  const I = { info: Info, warn: AlertTriangle, bad: CircleAlert, good: CircleCheck }[kind];
  const tone = {
    info: 'border-[color-mix(in_oklab,var(--info)_25%,transparent)] bg-info-soft',
    warn: 'border-[color-mix(in_oklab,var(--flag)_35%,transparent)] bg-flag-soft',
    bad: 'border-[color-mix(in_oklab,var(--bad)_30%,transparent)] bg-bad-soft',
    good: 'border-[color-mix(in_oklab,var(--good)_25%,transparent)] bg-good-soft',
  }[kind];
  return <div role={kind === 'bad' ? 'alert' : undefined} className={clsx('flex flex-wrap items-start gap-3 rounded-xl border px-4 py-3', tone)}><I aria-hidden="true" className={clsx('mt-0.5 size-[18px] flex-none', { info: 'text-info', warn: 'text-flag-text', bad: 'text-bad', good: 'text-good' }[kind])} /><div className="min-w-0 flex-1">{title && <div className="font-semibold text-ink">{title}</div>}{children && <div className="text-[.94rem] text-ink/90">{children}</div>}</div>{action}</div>;
}
export const Issues = ({ issues, onPick }: { issues: Row[]; onPick?: (i: Row) => void }) => <ul className="space-y-1.5">{issues.map((i, n) => { const E = i.level === 'error'; const body = <><span className={clsx('mt-[3px] flex-none', E ? 'text-bad' : 'text-flag-text')}>{E ? <CircleAlert size={15} aria-hidden="true" /> : <AlertTriangle size={15} aria-hidden="true" />}</span><span>{i.message}</span></>; return <li key={n}>{onPick && i.nodeId ? <button type="button" className="flex gap-2 text-left hover:underline" onClick={() => onPick(i)}>{body}</button> : <div className="flex gap-2">{body}</div>}</li>; })}</ul>;

const STATUS: Record<string, [string, 'good' | 'bad' | 'warn' | 'info' | 'off', LucideIcon?]> = {
  draft: ['Draft', 'off'], pending_approval: ['Waiting for approval', 'warn', Clock], active: ['Running', 'good'], paused: ['Paused', 'warn', CirclePause], completed: ['Finished', 'info', CircleCheck], stopped: ['Stopped', 'off', CircleX], published: ['Live', 'good'],
  ready: ['Connected', 'good'], untested: ['Not tested', 'warn', Clock], error: ['Problem', 'bad'], needs_credentials: ['Sign in again', 'bad'], running: ['Running', 'info', LoaderCircle], waiting: ['Waiting', 'warn', Clock], queued: ['Queued', 'info', Clock], failed: ['Failed', 'bad'], cancelled: ['Cancelled', 'off', CircleX], skipped: ['Skipped', 'off'],
  sent: ['Sent', 'good'], sending: ['Sending', 'info', LoaderCircle], bounced: ['Bounced', 'bad'], unknown: ['Outcome unknown', 'bad'], held: ['Needs your approval', 'warn', Clock], rejected: ['Rejected', 'off', CircleX], replied: ['Replied', 'good'], unsubscribed: ['Unsubscribed', 'off', CircleX], publishing: ['Publishing', 'info', LoaderCircle], publish_failed: ['Publishing failed', 'bad'],
  pending: ['Waiting', 'warn', Clock], claimed: ['In progress', 'info', LoaderCircle], accepted: ['Accepted', 'good'], spam: ['Spam', 'off', CircleX], invalid: ['Incomplete', 'warn', AlertTriangle], open: ['Open', 'info'], won: ['Won', 'good'], lost: ['Lost', 'off', CircleX], closed: ['Closed', 'off', CircleX],
};
export function Status({ s, label }: { s: string; label?: string }) {
  const [t, c, I0] = STATUS[s] ?? [s.replaceAll('_', ' '), 'off'], I = I0 ?? { good: CircleCheck, bad: CircleAlert, warn: AlertTriangle, info: Info, off: CircleDashed }[c];
  const tone = { good: 'bg-good-soft text-good', bad: 'bg-bad-soft text-bad', warn: 'bg-flag-soft text-flag-text', info: 'bg-info-soft text-info', off: 'bg-panel text-muted' }[c];
  return <span className={clsx('inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-[.86rem] font-medium', tone)}><I size={14} aria-hidden="true" className="flex-none" />{label ?? t}</span>;
}
const STAGE_TONE: Record<string, string> = { new: 'bg-info-soft text-info', engaged: 'bg-panel text-ink', interested: 'bg-flag-soft text-flag-text', qualified: 'bg-brand-soft text-brand-text', customer: 'bg-good-soft text-good', lost: 'bg-panel text-muted' };
export const Lifecycle = ({ v }: { v: string }) => <span className={clsx('tag font-semibold', STAGE_TONE[v])}>{LIFECYCLE_LABELS[v] ?? v}</span>;
const CLASS_TONE: Record<string, string> = { interested: 'bg-good-soft text-good', quotation: 'bg-good-soft text-good', info_request: 'bg-info-soft text-info', manual_review: 'bg-flag-soft text-flag-text', bounce: 'bg-bad-soft text-bad' };
export const Classification = ({ v }: { v?: string | null }) => (v ? <span className={clsx('tag font-semibold', CLASS_TONE[v])}>{CLASSIFICATION_LABELS[v] ?? v}</span> : null);

export function TagInput({ value, onChange, suggest = [], placeholder = 'Add and press Enter' }: { value: string[]; onChange: (v: string[]) => void; suggest?: string[]; placeholder?: string }) {
  const [t, setT] = useState(''), id = useId();
  const add = () => { const l = t.split(',').map((x) => x.trim()).filter((x) => x && !value.includes(x)); if (l.length) onChange([...value, ...l]); setT(''); };
  return <div className="inp flex flex-wrap items-center gap-1.5 !py-1.5">{value.map((v) => <span key={v} className="tag">{v}<button type="button" aria-label={`Remove ${v}`} onClick={() => onChange(value.filter((x) => x !== v))}><X size={13} aria-hidden="true" /></button></span>)}
    <input className="min-w-[130px] flex-1 bg-transparent py-0.5 !outline-none" list={id} value={t} placeholder={value.length ? '' : placeholder} aria-label={placeholder} onChange={(e) => setT(e.target.value)} onBlur={add} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); add(); } if (e.key === 'Backspace' && !t && value.length) onChange(value.slice(0, -1)); }} /><datalist id={id}>{suggest.filter((s) => !value.includes(s)).map((s) => <option key={s} value={s} />)}</datalist></div>;
}
export function Tabs({ tabs, value, onChange }: { tabs: [string, ReactNode, number?][]; value: string; onChange: (v: string) => void }) {
  return <div role="tablist" className="tab-bar">{tabs.map(([k, l, n]) => <button key={k} role="tab" type="button" aria-selected={value === k} onClick={(e) => { onChange(k); (e.currentTarget as HTMLElement).scrollIntoView({ block: 'nearest', inline: 'nearest' }); }} className="tab-btn">{l}{n !== undefined && <span className="rounded-full bg-panel px-2 py-0.5 text-[.82rem] font-medium tabular-nums text-muted">{n.toLocaleString()}</span>}</button>)}</div>;
}
export function CopyText({ text, label = 'Copy', area }: { text: string; label?: string; area?: boolean }) {
  const [ok, set] = useState(false), ref = useRef<any>(null);
  const copy = async () => { try { await navigator.clipboard.writeText(text); set(true); setTimeout(() => set(false), 1500); } catch { ref.current?.select(); toast.info('Press Cmd or Ctrl with C to copy.'); } };
  return <div className={area ? '' : 'flex flex-wrap gap-2'}>{area ? <textarea ref={ref} readOnly className="inp mb-2 h-40 font-mono text-[.88em]" value={text} onFocus={(e) => e.target.select()} /> : <input ref={ref} readOnly className="inp min-w-0 flex-1 font-mono text-[.9em]" value={text} onFocus={(e) => e.target.select()} />}<Btn icon={ok ? Check : Copy} onClick={copy}>{ok ? 'Copied' : label}</Btn></div>;
}
export function FilePick({ accept, onFile, children, busy, kind }: { accept?: string; onFile: (f: File) => void; children: ReactNode; busy?: boolean; kind?: Kind }) {
  const r = useRef<HTMLInputElement>(null);
  return <><input ref={r} type="file" accept={accept} className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) onFile(f); e.target.value = ''; }} /><Btn kind={kind} busy={busy} onClick={() => r.current?.click()}>{children}</Btn></>;
}
/** Mail and pages are shown in a frame that cannot run scripts, reach this page or send anything. */
export function Frame({ html, width, title, grow, images = true }: { html: string; width?: number; title: string; grow?: boolean; images?: boolean }) {
  const ref = useRef<HTMLIFrameElement>(null), [h, setH] = useState(120);
  const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:${images ? ' https:' : ''}"><base target="_blank"><style>body{word-break:break-word}</style>`;
  const doc = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => m + csp) : `<!doctype html><html><head>${csp}<style>body{font:15px/1.5 'Open Sans',system-ui,sans-serif;margin:0;padding:4px;color:#202124;background:#fff}</style></head><body>${html}</body></html>`;
  const fit = () => { const b = ref.current?.contentDocument?.documentElement; if (b) setH(Math.min(b.scrollHeight + 4, 4000)); };
  return <iframe ref={ref} title={title} sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" srcDoc={doc} onLoad={() => { if (grow) { fit(); setTimeout(fit, 400); } }} style={{ width: width ?? '100%', height: grow ? h : '100%' }} className="block max-w-full rounded-lg bg-white" />;
}
export const Dl = ({ rows }: { rows: [string, ReactNode][] }) => <dl className="grid grid-cols-[auto_1fr] gap-x-5 gap-y-2">{rows.filter(([, v]) => v !== null && v !== undefined && v !== '').map(([k, v]) => <div key={k} className="contents"><dt className="text-[.92rem] text-muted">{k}</dt><dd className="min-w-0 break-words font-medium">{v}</dd></div>)}</dl>;
