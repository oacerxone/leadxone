import { z } from 'zod';
import { Cron } from 'croner';
import { nodeDef, outputsOf, type FieldDef } from './nodes.ts';

export const SPEC_VERSION = 1;
export const condition = z.object({ field: z.string().min(1).max(120), op: z.enum(['equals', 'not_equals', 'contains', 'not_contains', 'gt', 'lt', 'exists', 'not_exists', 'has_tag', 'not_has_tag']), value: z.union([z.string(), z.number(), z.boolean()]).optional() });
export type Condition = z.infer<typeof condition>;

export const workflowSpec = z.object({
  specVersion: z.literal(SPEC_VERSION),
  name: z.string().min(1).max(120),
  description: z.string().max(2000).default(''),
  settings: z.object({
    /** once: a contact enters only one time, ever. */
    reentry: z.enum(['once', 'always']).default('once'),
    maxRunsPerDay: z.number().int().min(1).max(100000).default(1000),
    nodeTimeoutSeconds: z.number().int().min(5).max(600).default(60),
    /** Bounded automatic AI replies. A person accepts this when publishing. */
    aiAutoSend: z.object({ enabled: z.boolean().default(false), maxPerDay: z.number().int().min(1).max(500).default(20) }).default({ enabled: false, maxPerDay: 20 }),
  }).default({ reentry: 'once', maxRunsPerDay: 1000, nodeTimeoutSeconds: 60, aiAutoSend: { enabled: false, maxPerDay: 20 } }),
  nodes: z.array(z.object({
    id: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/), type: z.string(), name: z.string().max(120).optional(),
    position: z.object({ x: z.number(), y: z.number() }).default({ x: 0, y: 0 }), config: z.record(z.string(), z.any()).default({}),
  })).max(200),
  edges: z.array(z.object({ id: z.string().max(120).optional(), source: z.string(), sourceHandle: z.string().default('out'), target: z.string() })).max(500),
});
export type WorkflowSpec = z.infer<typeof workflowSpec>;
export interface Issue { level: 'error' | 'warning'; nodeId?: string; message: string }

function fieldSchema(f: FieldDef): z.ZodType {
  switch (f.type) {
    case 'number': return z.number().min(f.min ?? -1e9).max(f.max ?? 1e9);
    case 'boolean': return z.boolean();
    case 'select': return z.enum(f.options!.map((o) => o.value) as [string, ...string[]]);
    case 'tags': case 'list': return z.array(z.string().max(60)).max(50);
    case 'cases': return z.array(z.string().min(1).max(60)).min(1).max(20);
    case 'conditions': return z.array(condition).min(1).max(20);
    case 'keyvalue': return z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]));
    case 'days': return z.array(z.number().int().min(1).max(7)).min(1);
    case 'html': return z.string().max(500_000);
    default: return z.string().max(20_000);
  }
}
const empty = (v: unknown) => v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length);

/** Structural validation. Whether referenced accounts and campaigns exist is checked by the server. */
export function validateWorkflow(input: unknown): { spec?: WorkflowSpec; issues: Issue[] } {
  const parsed = workflowSpec.safeParse(input);
  if (!parsed.success) return { issues: parsed.error.issues.map((i) => ({ level: 'error', message: `${i.path.join('.') || 'workflow'}: ${i.message}` })) };
  const spec = parsed.data;
  const issues: Issue[] = [];
  const err = (message: string, nodeId?: string) => issues.push({ level: 'error', nodeId, message });
  const byId = new Map(spec.nodes.map((n) => [n.id, n]));
  if (byId.size !== spec.nodes.length) err('Two steps have the same id.');

  for (const n of spec.nodes) {
    const def = nodeDef(n.type);
    if (!def) { err(`Unknown step type "${n.type}".`, n.id); continue; }
    const label = n.name || def.label;
    for (const f of def.fields) {
      const v = n.config[f.key];
      if (empty(v)) { if (f.required) err(`${label}: ${f.label} is required.`, n.id); continue; }
      const r = fieldSchema(f).safeParse(v);
      if (!r.success) err(`${label}: ${f.label} is not valid (${r.error.issues[0].message}).`, n.id);
      if (f.type === 'cron' && r.success) { try { new Cron(v as string, { paused: true }); } catch { err(`${label}: the schedule is not a valid cron expression.`, n.id); } }
    }
    for (const k of Object.keys(n.config)) if (!def.fields.some((f) => f.key === k)) issues.push({ level: 'warning', nodeId: n.id, message: `${label}: "${k}" is not a setting of this step and is ignored.` });
  }

  const triggers = spec.nodes.filter((n) => n.type.startsWith('trigger.'));
  if (triggers.length === 0) err('Add a trigger so the workflow can start.');
  const out = new Map<string, string[]>();
  for (const e of spec.edges) {
    const s = byId.get(e.source), t = byId.get(e.target);
    if (!s || !t) { err(`A connection points to a step that does not exist (${e.source} to ${e.target}).`); continue; }
    if (t.type.startsWith('trigger.')) err('A trigger cannot have an incoming connection.', t.id);
    if (!outputsOf(s.type, s.config).some((o) => o.id === e.sourceHandle)) err(`"${e.sourceHandle}" is not an output of this step.`, s.id);
    out.set(e.source, [...(out.get(e.source) ?? []), e.target]);
  }
  // Cycle detection: runs must always terminate.
  const state = new Map<string, number>();
  const visit = (id: string): boolean => {
    if (state.get(id) === 1) return true;
    if (state.get(id) === 2) return false;
    state.set(id, 1);
    const cyc = (out.get(id) ?? []).some(visit);
    state.set(id, 2);
    return cyc;
  };
  if (spec.nodes.some((n) => visit(n.id))) err('Steps form a loop. Workflows must flow in one direction.');
  else {
    const reached = new Set<string>();
    const walk = (id: string) => { if (!reached.has(id)) { reached.add(id); (out.get(id) ?? []).forEach(walk); } };
    triggers.forEach((t) => walk(t.id));
    for (const n of spec.nodes) if (!reached.has(n.id)) issues.push({ level: 'warning', nodeId: n.id, message: `${n.name || nodeDef(n.type)?.label || n.id} is not connected to a trigger and will never run.` });
    const noContact = triggers.filter((t) => ['trigger.schedule', 'trigger.webhook', 'trigger.manual'].includes(t.type) && !t.config.listId && !t.config.emailPath);
    if (noContact.length && spec.nodes.some((n) => reached.has(n.id) && nodeDef(n.type)?.needsContact) && !spec.nodes.some((n) => n.type === 'action.upsert_contact' && n.config.email)) {
      issues.push({ level: 'warning', nodeId: noContact[0].id, message: 'Some steps need a contact, and this trigger may start without one. Those steps will fail.' });
    }
  }
  return { spec, issues };
}
export const usesAi = (s: WorkflowSpec) => s.nodes.some((n) => n.type.startsWith('ai.'));

/**
 * Places steps from left to right when a definition came without positions, for example from an
 * assistant or a file. A definition that a person has arranged is returned unchanged.
 */
export function arrange<N extends { id: string; position?: { x: number; y: number } }>(nodes: N[], edges: { source: string; target: string }[]): N[] {
  const first = nodes[0]?.position ?? { x: 0, y: 0 };
  if (nodes.length < 2 || nodes.some((n) => (n.position?.x ?? 0) !== first.x || (n.position?.y ?? 0) !== first.y)) return nodes;
  const depth = new Map(nodes.map((n) => [n.id, 0]));
  // The longest way to a step decides its column. The limit keeps a faulty loop from running forever.
  for (let i = 0, moved = true; moved && i < nodes.length; i++) {
    moved = false;
    for (const e of edges) { const d = (depth.get(e.source) ?? 0) + 1; if (depth.has(e.source) && d > (depth.get(e.target) ?? Infinity)) { depth.set(e.target, d); moved = true; } }
  }
  const taken = new Map<number, number>(), y = new Map<string, number>();
  return [...nodes].sort((a, b) => depth.get(a.id)! - depth.get(b.id)!).map((n) => {
    const column = depth.get(n.id)!, from = edges.find((e) => e.target === n.id && y.has(e.source));
    const top = Math.max(from ? y.get(from.source)! : 0, taken.get(column) ?? 0);
    taken.set(column, top + 170); y.set(n.id, top);
    return { ...n, position: { x: column * 300, y: top } };
  });
}
