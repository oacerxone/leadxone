import { Bot, Download, FileText, Table2, Trash2 } from 'lucide-react';
import { ago, api, download, plural, useAct, useApp, useW, type Row } from '../lib.tsx';
import { confirmed } from '../dialogs.tsx';
import { Btn, Card, Empty, Load, Menu, Page } from '../ui.tsx';

const size = (n: number) => (n < 1e6 ? `${Math.max(1, Math.round(n / 1000))} KB` : `${(n / 1e6).toFixed(1)} MB`);
export function Files() {
  const { ws } = useApp(), q = useW<{ files: Row[]; folder: string }>('/files', { every: 15_000 });
  const make = useAct((format: string) => api('POST', `/w/${ws}/files/report`, { format, days: 30 }), { ok: (r) => `${r.name} is ready` }), del = useAct((n: string) => api('DELETE', `/w/${ws}/files/${encodeURIComponent(n)}`), { ok: 'File deleted' });
  return <Page title="Files" sub="Reports, documents and spreadsheets made by you, your workflows and your AI assistant. They are stored on this computer." actions={<><Btn icon={Table2} busy={make.busy} onClick={() => make.run('xlsx')}>Excel report</Btn><Btn kind="primary" icon={FileText} busy={make.busy} onClick={() => make.run('docx')}>Word report</Btn></>}>
    <Load q={q}>{(d) => d.files.length ? <><Card><ul className="divide-y divide-rule">{d.files.map((f) => <li key={f.name} className="flex flex-wrap items-center gap-3 px-5 py-3.5 max-sm:px-4">{f.name.endsWith('.docx') ? <FileText size={20} className="flex-none text-brand" aria-hidden="true" /> : <Table2 size={20} className="flex-none text-good" aria-hidden="true" />}<div className="min-w-0 flex-1"><div className="break-words font-semibold text-ink">{f.name}</div><div className="text-[.88rem] text-muted">{ago(f.created_at)}, {size(f.size)}</div></div><Btn icon={Download} onClick={() => download(`/w/${ws}/files/${encodeURIComponent(f.name)}`)}>Download</Btn><Menu items={[{ label: 'Delete', icon: Trash2, danger: true, run: async () => { if (await confirmed({ title: `Delete "${f.name}"?`, body: 'This cannot be undone.', confirm: 'Delete', danger: true })) del.run(f.name); } }]} /></li>)}</ul></Card><p className="mt-3 break-all text-[.88rem] text-muted">{plural(d.files.length, 'file')} in {d.folder}</p></>
      : <Empty title="No files yet" icon={FileText}>Create a report above, add the "Create a report" step to a scheduled workflow, or ask your AI assistant for a Word or Excel file. <span className="mt-2 flex items-center justify-center gap-2 text-[.92rem]"><Bot size={16} aria-hidden="true" />"Write a proposal for our spring offer and save it as a Word file in Leadxone."</span></Empty>}</Load>
  </Page>;
}
