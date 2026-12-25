import { useEffect, useRef, useState } from 'react';
import { num } from './lib.tsx';

function useWidth() { const ref = useRef<HTMLDivElement>(null), [w, set] = useState(600); useEffect(() => { const o = new ResizeObserver(([e]) => set(e.contentRect.width)); if (ref.current) o.observe(ref.current); return () => o.disconnect(); }, []); return [ref, w] as const; }
const nice = (m: number) => { if (m <= 4) return 4; const p = 10 ** Math.floor(Math.log10(m)); return [1, 2, 4, 5, 8, 10].map((x) => x * p).find((x) => x >= m)!; };

/** Leads per day, with the empty days shown as zero. */
export function DailyChart({ from, to, data, unit = 'leads' }: { from: string; to: string; data: { date: string; leads: number }[]; unit?: string }) {
  const [ref, w] = useWidth(), [hover, setHover] = useState<number | null>(null);
  const map = new Map(data.map((d) => [d.date, d.leads])), days: { date: string; n: number }[] = [];
  for (let t = Date.parse(from.slice(0, 10)); t < Date.parse(to) && days.length < 800; t += 864e5) { const d = new Date(t).toISOString().slice(0, 10); days.push({ date: d, n: map.get(d) ?? 0 }); }
  // Long periods are grouped, so every bar stays wide enough to read.
  const g = days.length > 180 ? 30 : days.length > 60 ? 7 : 1, bars: { label: string; n: number }[] = [], f = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  for (let i = 0; i < days.length; i += g) { const s = days.slice(i, i + g); bars.push({ label: g === 1 ? f(s[0].date) : `${f(s[0].date)} to ${f(s[s.length - 1].date)}`, n: s.reduce((a, x) => a + x.n, 0) }); }
  const H = 200, L = 38, B = 26, max = nice(Math.max(...bars.map((b) => b.n), 1)), step = (w - L) / Math.max(bars.length, 1), y = (v: number) => 10 + (H - B - 10) * (1 - v / max), bw = Math.min(Math.max(step - 3, 2), 28), every = Math.ceil(bars.length / Math.max(Math.floor(w / 95), 1));
  return <div ref={ref} className="relative" onMouseLeave={() => setHover(null)}>
    <svg width={w} height={H} role="img" aria-label={`${unit} over time. A table with the same numbers follows.`}>
      {[0, max / 2, max].map((v) => <g key={v}><line x1={L} x2={w} y1={y(v)} y2={y(v)} stroke="var(--rule)" strokeDasharray={v === 0 ? undefined : '3 3'} /><text x={L - 8} y={y(v) + 4} textAnchor="end" fontSize="12" fill="var(--muted)">{num(v)}</text></g>)}
      {bars.map((b, i) => { const x = L + i * step + (step - bw) / 2, top = y(b.n), h = y(0) - top, r = Math.min(4, bw / 2, h); return <g key={i} onMouseEnter={() => setHover(i)}><rect x={L + i * step} y={0} width={step} height={H - B} fill="transparent" />{h > 0 && <path d={`M${x},${y(0)}V${top + r}Q${x},${top} ${x + r},${top}H${x + bw - r}Q${x + bw},${top} ${x + bw},${top + r}V${y(0)}Z`} fill="var(--series-1)" opacity={hover === null || hover === i ? 1 : 0.4} />}{i % every === 0 && L + i * step < w - 45 && <text x={L + i * step} y={H - 6} fontSize="12" fill="var(--muted)">{b.label.split(' to ')[0]}</text>}</g>; })}
    </svg>
    {hover !== null && bars[hover] && <div className="pointer-events-none absolute top-0 whitespace-nowrap rounded-lg bg-[var(--tooltip-bg)] px-3 py-1.5 text-[.88rem] text-[var(--tooltip-ink)] shadow-[var(--shadow-md)]" style={{ left: Math.min(Math.max(L + hover * step - 40, 0), w - 160) }}><strong>{num(bars[hover].n)}</strong> {unit}<br /><span className="opacity-75">{bars[hover].label}</span></div>}
  </div>;
}
/** Horizontal bars with the value written beside each, for comparing a handful of names. */
export function Bars({ rows, format = num }: { rows: { label: string; value: number; note?: string }[]; format?: (n: number) => string }) {
  const max = Math.max(...rows.map((r) => r.value), 1);
  return <div className="grid grid-cols-[minmax(88px,auto)_1fr] items-center gap-x-4 gap-y-2.5">{rows.map((r) => <div key={r.label} className="contents" title={`${r.label}: ${format(r.value)}${r.note ? `, ${r.note}` : ''}`}><div className="max-w-[180px] truncate text-[.93rem] font-medium text-ink">{r.label}</div><div className="flex min-w-0 items-center gap-2.5"><div className="h-[10px] rounded-full bg-[var(--series-1)]" style={{ width: `calc((100% - 120px) * ${r.value / max})`, minWidth: r.value ? 4 : 0 }} /><span className="whitespace-nowrap text-[.92rem] font-semibold tabular-nums text-ink">{format(r.value)}{r.note && <span className="ml-1.5 font-normal text-muted">{r.note}</span>}</span></div></div>)}</div>;
}
