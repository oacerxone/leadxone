import { useEffect, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { OPERATORS } from '../../src/shared/nodes.ts';
import { CONTACT_FIELDS, LIFECYCLES, LIFECYCLE_LABELS, SOURCES, SOURCE_LABELS } from '../../src/shared/constants.ts';
import { plural, useApp, useRefs, api, useDebounced, type Row } from './lib.tsx';
import { Btn, Field, Inp, Sel } from './ui.tsx';


export function useFilterFields(): [string, string][] {
  const refs = useRefs();
  return [['tag', 'Tag'], ['lifecycle', 'Lead status'], ['score', 'Score'], ['source', 'Source'], ['consent', 'Consent'], ['email_status', 'Email status'], ...CONTACT_FIELDS.filter((f) => f.key !== 'full_name').map((f) => [f.key, f.label] as [string, string]), ['created_at', 'Created on'], ['last_activity_at', 'Last activity'], ...refs.fields.map((f: Row) => [`custom.${f.key}`, f.label] as [string, string])];
}
/** Conditions on contacts. With `free`, the field is typed, because workflows can also test earlier steps. */
export function Conditions({ value, onChange, free }: { value: Row[]; onChange: (v: Row[]) => void; free?: [string, string][] }) {
  const refs = useRefs(), base = useFilterFields(), fields: [string, string][] = free ? [...base.map(([k, l]) => [k === 'tag' ? k : `contact.${k}`, l] as [string, string]), ...free] : base;
  const set = (i: number, p: Row) => onChange(value.map((c, n) => (n === i ? { ...c, ...p } : c))), [custom, setCustom] = useState<Record<number, boolean>>({});
  const input = (c: Row, i: number) => {
    const k = c.field.replace(/^contact\./, ''), p = { value: String(c.value ?? ''), onChange: (v: string) => set(i, { value: v }), 'aria-label': 'Value' };
    if (['exists', 'not_exists'].includes(c.op)) return null;
    if (k === 'lifecycle') return <Sel {...p} empty="Choose" options={LIFECYCLES.map((x) => [x, LIFECYCLE_LABELS[x]])} />;
    if (k === 'source') return <Sel {...p} empty="Choose" options={SOURCES.map((x) => [x, SOURCE_LABELS[x]])} />;
    if (k === 'consent') return <Sel {...p} empty="Choose" options={[['unknown', 'Not recorded'], ['granted', 'Granted'], ['withdrawn', 'Withdrawn']]} />;
    if (k === 'tag') return <Sel {...p} empty="Choose" options={refs.tags.map((t: Row) => [t.name, t.name])} />;
    const f = refs.fields.find((x: Row) => `custom.${x.key}` === k);
    if (f?.options?.length && ['equals', 'not_equals'].includes(c.op)) return <Sel {...p} empty="Choose" options={f.options.map((x: string) => [x, x])} />;
    return <Inp type={k.endsWith('_at') ? 'date' : 'text'} value={p.value} aria-label="Value" onChange={(e) => p.onChange(e.target.value)} />;
  };
  return <div className="space-y-2">{value.map((c, i) => <div key={i} className="grid grid-cols-[1fr_1fr_auto] gap-1.5 sm:grid-cols-[1.1fr_1fr_1.2fr_auto]">
    {custom[i] || (free && c.field && !fields.some(([k]) => k === c.field)) ? <Inp aria-label="Field" value={c.field} placeholder="nodes.step.value" onChange={(e) => set(i, { field: e.target.value })} /> : <Sel aria-label="Field" value={c.field} onChange={(v) => { if (v === '__') { setCustom({ ...custom, [i]: true }); set(i, { field: '' }); return; } const t = v === 'tag'; set(i, { field: v, value: '', op: t ? 'has_tag' : c.op.includes('tag') ? 'equals' : c.op }); }} options={[...fields, ...(free ? [['__', 'Other value']] as [string, string][] : [])]} />}
    <Sel aria-label="Comparison" value={c.op} onChange={(v) => set(i, { op: v })} options={OPERATORS.filter((o) => (c.field === 'tag') === o.value.includes('tag'))} /><div className="max-sm:order-last max-sm:col-span-3">{input(c, i)}</div>
    <Btn kind="ghost" icon={X} aria-label="Remove condition" onClick={() => onChange(value.filter((_, n) => n !== i))} /></div>)}
    <Btn sm kind="ghost" icon={Plus} onClick={() => onChange([...value, { field: free ? 'contact.lifecycle' : 'lifecycle', op: 'equals', value: '' }])}>Add condition</Btn></div>;
}
/** Who receives a campaign. The count excludes everybody who must not be emailed. */
export function AudiencePicker({ value, onChange, disabled }: { value: Row; onChange: (v: Row) => void; disabled?: boolean }) {
  const refs = useRefs(), { ws } = useApp(), key = useDebounced(JSON.stringify(value), 300), [s, setS] = useState<Row | null>(null);
  useEffect(() => { let live = true; if (key === '{}') { setS(null); return; } api('POST', `/w/${ws}/audience`, JSON.parse(key)).then((r) => live && setS(r), () => live && setS(null)); return () => { live = false; }; }, [key, ws]);
  const set = (p: Row) => onChange(Object.fromEntries(Object.entries({ ...value, ...p }).filter(([, v]) => v !== '' && v !== undefined && !(Array.isArray(v) && !v.length))));
  return <fieldset disabled={disabled} className="space-y-4"><div className="grid gap-3 sm:grid-cols-3"><Field label="List or segment"><Sel empty="Any" value={value.listId} onChange={(v) => set({ listId: v })} options={refs.lists.map((l: Row) => [l.id, l.name])} /></Field><Field label="Tag"><Sel empty="Any" value={value.tag} onChange={(v) => set({ tag: v })} options={refs.tags.map((t: Row) => [t.name, `${t.name} (${t.n})`])} /></Field><Field label="Lead status"><Sel empty="Any" value={value.lifecycle} onChange={(v) => set({ lifecycle: v })} options={LIFECYCLES.map((x) => [x, LIFECYCLE_LABELS[x]])} /></Field></div>
    <div><div className="mb-1.5 flex items-center gap-2 font-medium">More conditions{(value.conditions?.length ?? 0) > 1 && <Sel className="!w-auto font-normal" aria-label="Match" value={value.match ?? 'all'} onChange={(v) => set({ match: v })} options={[['all', 'All must match'], ['any', 'Any may match']]} />}</div><Conditions value={value.conditions ?? []} onChange={(c) => set({ conditions: c })} /></div>
    {value.ids?.length > 0 && <p>Limited to {plural(value.ids.length, 'chosen contact')}. <button type="button" className="link" onClick={() => set({ ids: undefined })}>Remove this limit</button></p>}
    <div className="rounded-lg bg-panel px-4 py-3">{!s || s.empty ? <span className="text-muted">Choose at least one filter to see who is included.</span> : <><strong className="text-[1.15rem]">{plural(s.eligible, 'person', 'people')}</strong> can be emailed, of {plural(s.total, 'match', 'matches')}.{Object.entries(s.excluded).map(([r, n]) => <div key={r} className="text-muted">{n as number} left out: {r.toLowerCase()}</div>)}</>}</div></fieldset>;
}
