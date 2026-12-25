import { useEffect, useState } from 'react';
import { AlertDialog } from 'radix-ui';

interface Ask { title: string; body?: string; input?: string; type?: string; value?: string; required?: boolean; confirm: string; danger?: boolean; resolve: (v: string | null) => void }
let push: ((a: Ask) => void) | null = null;
/** Resolves with the text that was entered ("" without an input), or null when cancelled. */
export const ask = (a: Omit<Ask, 'resolve'>) => new Promise<string | null>((resolve) => { if (push) push({ ...a, resolve }); else resolve(null); });
export const confirmed = async (a: Omit<Ask, 'resolve'>) => (await ask(a)) !== null;
export const askPasscode = (again: boolean) => ask({ title: 'Approval passcode', body: again ? 'That passcode was not right. Try again.' : 'This action sends, spends or reveals something, so it needs your passcode.', input: 'Passcode', type: 'password', required: true, confirm: 'Continue' });
export function Dialogs() {
  const [q, setQ] = useState<Ask[]>([]), [v, setV] = useState('');
  useEffect(() => { push = (a) => setQ((x) => [...x, a]); return () => { push = null; }; }, []);
  const a = q[0];
  useEffect(() => setV(a?.value ?? ''), [a]);
  const done = (r: string | null) => { a?.resolve(r); setQ((x) => x.slice(1)); };
  return (
    <AlertDialog.Root open={!!a} onOpenChange={(o) => { if (!o) done(null); }}>
      <AlertDialog.Portal><AlertDialog.Overlay className="fixed inset-0 z-[80] bg-black/40 backdrop-blur-[1px]" />
        <AlertDialog.Content className="dlg fixed left-1/2 top-[16vh] z-[81] w-[min(460px,calc(100vw-1.5rem))] -translate-x-1/2 rounded-2xl border border-rule bg-surface p-6 shadow-[var(--shadow-lg)]">
          {a && <form onSubmit={(e) => { e.preventDefault(); e.stopPropagation(); if (!a.required || v.trim()) done(v); }}>
            <AlertDialog.Title className="text-[1.15rem] font-semibold text-ink">{a.title}</AlertDialog.Title>
            {a.body && <AlertDialog.Description className="mt-2 text-muted">{a.body}</AlertDialog.Description>}
            {a.input && <label className="mt-4 block text-[.92rem] font-semibold text-ink">{a.input}<input autoFocus className="inp mt-1.5 font-normal" type={a.type ?? 'text'} value={v} onChange={(e) => setV(e.target.value)} autoComplete="off" /></label>}
            <div className="mt-6 flex flex-wrap justify-end gap-2"><button type="button" className="btn btn-plain" onClick={() => done(null)}>Cancel</button><button className={`btn ${a.danger ? 'btn-danger' : 'btn-primary'}`} disabled={a.required && !v.trim()}>{a.confirm}</button></div>
          </form>}
        </AlertDialog.Content></AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
