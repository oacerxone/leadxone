import { useEffect, useRef, useState } from 'react';
import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { Bold, Braces, Code, Heading2, Italic, Link2, List, ListOrdered, Quote, Redo2, Underline, Undo2 } from 'lucide-react';
import clsx from 'clsx';
import { CONTACT_FIELDS } from '../../src/shared/constants.ts';
import { ask } from './dialogs.tsx';
import { api, useApp, useDebounced, useRefs, type Row } from './lib.tsx';
import { Btn, Frame, Inp, Issues, Menu } from './ui.tsx';

export function useVariables(extra: [string, string][] = []): [string, string][] {
  const refs = useRefs();
  return [...extra, ['contact.first_name|there', 'First name, or "there"'], ['contact.name', 'Full name'], ...CONTACT_FIELDS.filter((f) => !['full_name', 'first_name', 'timezone', 'owner'].includes(f.key)).map((f) => [`contact.${f.key}`, f.label] as [string, string]), ...refs.fields.map((f: Row) => [`contact.custom.${f.key}`, f.label] as [string, string]), ['sender.name', 'Sender name'], ['business.name', 'Business name'], ['business.website', 'Business website'], ['business.phone', 'Business phone']];
}
export function VariableMenu({ onPick, extra, sm = true }: { onPick: (v: string) => void; extra?: [string, string][]; sm?: boolean }) {
  return <Menu label="Insert a contact detail" trigger={<button type="button" className={clsx('btn btn-ghost', sm && 'btn-sm')}><Braces />Insert detail</button>} items={useVariables(extra).map(([k, l]) => ({ label: l, run: () => onPick(`{{${k}}}`) }))} />;
}
/** A text field into which contact details can be inserted at the cursor. */
export function VarInput({ value, onChange, extra, placeholder, label }: { value: string; onChange: (v: string) => void; extra?: [string, string][]; placeholder?: string; label?: string }) {
  const ref = useRef<HTMLInputElement>(null);
  return <div className="flex gap-1"><input ref={ref} aria-label={label} className="inp" value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} /><Menu label="Insert a contact detail" trigger={<button type="button" className="btn btn-ghost" aria-label="Insert a contact detail"><Braces /></button>} items={useVariables(extra).map(([k, l]) => ({ label: l, run: () => { const at = ref.current?.selectionStart ?? value.length; onChange(`${value.slice(0, at)}{{${k}}}${value.slice(at)}`); } }))} /></div>;
}
/** Markup the visual editor would lose: tables, styles, images. Such mail is edited as HTML. */
export const needsHtmlMode = (html: string) => /<(table|style|html|img|div|center|font|h[4-6])\b|style=/i.test(html);
export function HtmlEditor({ value, onChange, mode, onMode, extra, small }: { value: string; onChange: (v: string) => void; mode?: 'rich' | 'html'; onMode?: (m: 'rich' | 'html') => void; extra?: [string, string][]; small?: boolean }) {
  const [own, setOwn] = useState<'rich' | 'html'>(mode ?? (needsHtmlMode(value) ? 'html' : 'rich')), m = mode ?? own, code = useRef<HTMLTextAreaElement>(null), cb = useRef(onChange);
  cb.current = onChange;
  const set = (x: 'rich' | 'html') => { setOwn(x); onMode?.(x); };
  const e = useEditor({ extensions: [StarterKit.configure({ heading: { levels: [1, 2, 3] }, link: { openOnClick: false, autolink: true, protocols: ['mailto', 'tel'] } })], content: m === 'rich' ? value : '', immediatelyRender: true, shouldRerenderOnTransaction: true, editorProps: { attributes: { class: 'prose-in', 'aria-label': 'Message', role: 'textbox', ...(small ? { style: 'min-height:110px' } : {}) } }, onUpdate: ({ editor }) => cb.current(editor.isEmpty ? '' : editor.getHTML()) });
  useEffect(() => { if (e && m === 'rich' && value !== e.getHTML() && !(e.isEmpty && !value)) e.commands.setContent(value, { emitUpdate: false }); }, [value, m, e]);
  const T = ({ I, on, act, label }: { I: any; on?: boolean; act: () => void; label: string }) => <button type="button" aria-label={label} title={label} aria-pressed={on} onMouseDown={(x) => x.preventDefault()} onClick={act} className={clsx('grid size-8 place-items-center rounded', on ? 'bg-brand-soft text-brand-text' : 'hover:bg-sunk')}><I size={16} /></button>;
  const link = async () => { if (!e) return; const u = await ask({ title: 'Link', body: 'Leave it empty to remove the link.', input: 'Address', value: e.getAttributes('link').href ?? 'https://', confirm: 'Set link' }); if (u === null) return; const c = e.chain().focus().extendMarkRange('link'); if (!u.trim() || u === 'https://') c.unsetLink().run(); else if (/^(https?:|mailto:|tel:|\{\{)/.test(u.trim())) c.setLink({ href: u.trim() }).run(); else c.setLink({ href: `https://${u.trim()}` }).run(); };
  const insert = (v: string) => { if (m === 'rich') e?.chain().focus().insertContent(v).run(); else { const at = code.current?.selectionStart ?? value.length; onChange(value.slice(0, at) + v + value.slice(at)); } };
  return <div className="rounded-md border border-[var(--rule-strong)] focus-within:outline-2 focus-within:outline-brand">
    <div className="flex flex-wrap items-center gap-0.5 border-b border-rule p-1">{m === 'rich' && e && <><T I={Bold} label="Bold" on={e.isActive('bold')} act={() => e.chain().focus().toggleBold().run()} /><T I={Italic} label="Italic" on={e.isActive('italic')} act={() => e.chain().focus().toggleItalic().run()} /><T I={Underline} label="Underline" on={e.isActive('underline')} act={() => e.chain().focus().toggleUnderline().run()} /><T I={Link2} label="Link" on={e.isActive('link')} act={link} /><T I={Heading2} label="Heading" on={e.isActive('heading', { level: 2 })} act={() => e.chain().focus().toggleHeading({ level: 2 }).run()} /><T I={List} label="Bulleted list" on={e.isActive('bulletList')} act={() => e.chain().focus().toggleBulletList().run()} /><T I={ListOrdered} label="Numbered list" on={e.isActive('orderedList')} act={() => e.chain().focus().toggleOrderedList().run()} />{!small && <><T I={Quote} label="Quote" on={e.isActive('blockquote')} act={() => e.chain().focus().toggleBlockquote().run()} /><T I={Undo2} label="Undo" act={() => e.chain().focus().undo().run()} /><T I={Redo2} label="Redo" act={() => e.chain().focus().redo().run()} /></>}</>}
      <VariableMenu onPick={insert} extra={extra} /><div className="flex-1" /><Btn sm kind="ghost" icon={Code} onClick={async () => { if (m === 'html' && needsHtmlMode(value)) { const ok = await ask({ title: 'Switch to the visual editor?', body: 'Tables, images and custom styles in this message will be lost.', confirm: 'Switch', danger: true }); if (ok === null) return; } set(m === 'rich' ? 'html' : 'rich'); }}>{m === 'rich' ? 'Edit HTML' : 'Visual editor'}</Btn></div>
    {m === 'rich' ? <EditorContent editor={e} /> : <textarea ref={code} aria-label="Message HTML" spellCheck={false} className="block h-[300px] w-full resize-y bg-transparent p-3 font-mono text-[.92em] !outline-none" value={value} onChange={(x) => onChange(x.target.value)} />}</div>;
}
/** What a recipient sees, rendered by the same code that sends. */
export function EmailPreview({ subject, html, preheader, accountId, contactId, commercial = true }: { subject: string; html: string; preheader?: string | null; accountId?: string | null; contactId?: string | null; commercial?: boolean }) {
  const { ws } = useApp(), input = useDebounced(JSON.stringify({ subject, html, preheader, accountId: accountId || null, contactId: contactId || null, commercial }), 350), [r, set] = useState<Row | null>(null), [err, setErr] = useState(''), [phone, setPhone] = useState(false);
  useEffect(() => { let live = true; api('POST', `/w/${ws}/email-preview`, JSON.parse(input)).then((x) => { if (live) { set(x); setErr(''); } }, (e) => live && setErr(e.message)); return () => { live = false; }; }, [input, ws]);
  return <div className="card flex h-full min-h-[420px] flex-col overflow-hidden"><div className="flex items-center gap-2 border-b border-rule bg-panel/60 px-4 py-2.5"><div className="min-w-0 flex-1 truncate font-semibold text-ink">{r?.subject || 'No subject yet'}</div>{([['Computer', false], ['Phone', true]] as const).map(([l, v]) => <button key={l} type="button" aria-pressed={phone === v} onClick={() => setPhone(v)} className={clsx('btn btn-sm', phone === v ? 'bg-surface shadow-xs text-ink' : 'btn-ghost')}>{l}</button>)}</div>
    {err && <p className="px-4 pt-2 text-bad">{err}</p>}{r && r.issues.length > 0 && <div className="px-4 pt-2"><Issues issues={r.issues} /></div>}<div className="flex min-h-0 flex-1 justify-center bg-panel/40 p-3">{r && <Frame title="Email preview" html={r.html} width={phone ? 375 : undefined} />}</div></div>;
}
export function ContactPick({ value, onChange, placeholder = 'Find a contact' }: { value: Row | null; onChange: (c: Row | null) => void; placeholder?: string }) {
  const [q, setQ] = useState(''), d = useDebounced(q), { ws } = useApp(), [rows, set] = useState<Row[]>([]);
  useEffect(() => { let live = true; if (d.trim()) api('GET', `/w/${ws}/contacts?limit=6&q=${encodeURIComponent(d)}`).then((r) => live && set(r.rows), () => {}); else set([]); return () => { live = false; }; }, [d, ws]);
  if (value) return <div className="inp flex items-center gap-2"><span className="flex-1 truncate">{[value.first_name, value.last_name].filter(Boolean).join(' ') || value.email} {value.email && <span className="text-muted">{value.email}</span>}</span><button type="button" className="link" onClick={() => { onChange(null); setQ(''); }}>Change</button></div>;
  return <div className="relative"><Inp value={q} placeholder={placeholder} aria-label={placeholder} onChange={(e) => setQ(e.target.value)} />{q.trim() && <div className="menu absolute inset-x-0 top-full z-20 mt-1">{rows.map((c) => <button type="button" key={c.id} className="menu-item w-full text-left hover:bg-sunk" onClick={() => onChange(c)}><span className="flex-1 truncate">{[c.first_name, c.last_name].filter(Boolean).join(' ') || c.company || c.email}</span><span className="truncate text-muted">{c.email}</span></button>)}{!rows.length && <p className="p-2 text-muted">No contact matches.</p>}</div>}</div>;
}
