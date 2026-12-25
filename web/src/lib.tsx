import { createContext, useContext, useEffect, useState } from 'react';
import { QueryClient, useMutation, useQuery, type UseQueryResult } from '@tanstack/react-query';
import { toast } from 'sonner';
import { askPasscode } from './dialogs.tsx';

export type Row = Record<string, any>;
export class ApiError extends Error { constructor(message: string, public code: string, public status: number, public details?: any) { super(message); } }
export const qc = new QueryClient({ defaultOptions: { queries: { staleTime: 5_000, retry: (n, e) => n < 2 && !(e instanceof ApiError && e.status < 500), refetchOnWindowFocus: true } } });
let passcode: string | undefined;

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const form = body instanceof FormData;
  const go = () => fetch(`/api${path}`, { method, headers: { ...(body !== undefined && !form ? { 'content-type': 'application/json' } : {}), ...(passcode ? { 'x-passcode': passcode } : {}) }, body: body === undefined ? undefined : form ? body : JSON.stringify(body) })
    .catch(() => { throw new ApiError('Leadxone is not running. Start it again from your applications or with npm start.', 'offline', 0); });
  let r = await go();
  let j: any = await r.json().catch(() => null);
  for (let i = 0; !r.ok && j?.code === 'passcode_required' && i < 5; i++) {
    const p = await askPasscode(i > 0 || passcode !== undefined);
    if (p === null) throw new ApiError('Cancelled.', 'cancelled', 0);
    passcode = p; r = await go(); j = await r.json().catch(() => null);
  }
  // Asked again for every approval, and never kept.
  passcode = undefined;
  if (!r.ok) {
    if (r.status === 401) window.dispatchEvent(new Event('lx-signed-out'));
    throw new ApiError(j?.error ?? `Leadxone answered ${r.status}.`, j?.code ?? 'error', r.status, j?.details);
  }
  return j as T;
}
/** Files go through a link, so the browser handles the download. */
export function download(path: string) { const a = document.createElement('a'); a.href = `/api${path}`; a.download = ''; document.body.append(a); a.click(); a.remove(); }
export function saveText(name: string, text: string, type = 'application/json') { const a = document.createElement('a'), u = URL.createObjectURL(new Blob([text], { type })); a.href = u; a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(u), 1000); }

export interface App { ws: string; workspace: Row; me: Row; setWs: (id: string) => void }
export const AppContext = createContext<App>(null as any);
export const useApp = () => useContext(AppContext);
export function useGet<T = any>(path: string | null, o: { every?: number; keep?: boolean } = {}): UseQueryResult<T> {
  return useQuery<T>({ queryKey: [path], queryFn: () => api<T>('GET', path!), enabled: path !== null, refetchInterval: o.every, ...(o.keep ? { placeholderData: (p: any) => p } : {}) }) as UseQueryResult<T>;
}
/** Paths inside the current workspace. */
export function useW<T = any>(path: string | null, o?: { every?: number; keep?: boolean }) { const { ws } = useApp(); return useGet<T>(path === null ? null : `/w/${ws}${path}`, o); }
export function useRefs() { return useW<Row>('/refs').data ?? { accounts: [], lists: [], tags: [], campaigns: [], forms: [], webhooks: [], pipelines: [], stages: [], fields: [], owners: [], meta: null }; }
export const fail = (e: unknown) => { const x = e as ApiError; if (x.code !== 'cancelled') toast.error(x.message, x.details?.length && x.details[0]?.message ? { description: x.details.slice(0, 4).map((d: any) => d.message).join(' ') } : undefined); };
/** Every change refreshes what is on screen. The server is on this computer, so this is cheap. */
export function useAct<A extends any[] = any[], R = any>(fn: (...a: A) => Promise<R>, o: { ok?: string | ((r: R) => string | null | undefined); then?: (r: R) => void } = {}) {
  const m = useMutation({ mutationFn: (a: A) => fn(...a), onSuccess: (r) => { const t = typeof o.ok === 'function' ? o.ok(r) : o.ok; if (t) toast.success(t); void qc.invalidateQueries(); o.then?.(r); }, onError: fail });
  return { run: (...a: A) => m.mutate(a), go: (...a: A) => m.mutateAsync(a), busy: m.isPending };
}

export const num = (n: number | null | undefined) => (n ?? 0).toLocaleString();
export const money = (n: number | null | undefined, cur = 'USD') => { try { return new Intl.NumberFormat(undefined, { style: 'currency', currency: cur, maximumFractionDigits: Math.abs(n ?? 0) >= 100 ? 0 : 2 }).format(n ?? 0); } catch { return `${cur} ${num(n)}`; } };
export const plural = (n: number, one: string, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;
export const date = (s?: string | null) => (s ? new Date(s).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: new Date(s).getFullYear() === new Date().getFullYear() ? undefined : 'numeric' }) : '');
export const dateTime = (s?: string | null) => (s ? `${date(s)}, ${new Date(s).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}` : '');
const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
export function ago(s?: string | null) {
  if (!s) return '';
  const d = (Date.parse(s) - Date.now()) / 1000, a = Math.abs(d);
  return a < 50 ? 'just now' : a < 3300 ? rtf.format(Math.round(d / 60), 'minute') : a < 79200 ? rtf.format(Math.round(d / 3600), 'hour') : a < 6 * 86400 ? rtf.format(Math.round(d / 86400), 'day') : date(s);
}
export const nameOf = (c?: Row | null) => (c && ([c.first_name, c.last_name].filter(Boolean).join(' ') || c.company || c.email || c.phone)) || 'Unnamed contact';
export const toLocalInput = (s?: string | null) => { if (!s) return ''; const d = new Date(s); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16); };
export const fromLocalInput = (s: string) => (s ? new Date(s).toISOString() : null);
export function useStored(key: string, initial: string): [string, (v: string) => void] { const [v, set] = useState(() => localStorage.getItem(key) ?? initial); return [v, (x) => { localStorage.setItem(key, x); set(x); }]; }
export function useDebounced<T>(v: T, ms = 250) { const [d, set] = useState(v); useEffect(() => { const t = setTimeout(() => set(v), ms); return () => clearTimeout(t); }, [v, ms]); return d; }
/** Warns before a page with unsaved work is closed. */
export function useUnsaved(dirty: boolean) { useEffect(() => { if (!dirty) return; const f = (e: BeforeUnloadEvent) => e.preventDefault(); addEventListener('beforeunload', f); return () => removeEventListener('beforeunload', f); }, [dirty]); }
export function qs(o: Row) { const p = new URLSearchParams(); for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== '') p.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v)); const s = p.toString(); return s ? `?${s}` : ''; }
