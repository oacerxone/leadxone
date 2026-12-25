import { randomBytes } from 'node:crypto';
import { db, owned, audit, notFound, type Actor } from '../ctx.ts';
import { iso, newId } from '../db.ts';
import { emit } from '../engine/events.ts';

export function createWebhook(ws: string, name: string, actor: Actor) {
  const id = newId('hook');
  db.insert('webhooks', { id, workspace_id: ws, name, key: randomBytes(18).toString('hex'), created_at: iso() });
  audit(ws, actor, 'webhook.created', 'webhook', id);
  return owned('webhooks', ws, id, 'Webhook');
}
/** `dedupe` identifies the delivery, so a repeated one does not start a second run. */
export function receiveWebhook(ws: string | null, key: string, body: unknown, dedupe: string) {
  const h = db.get('SELECT * FROM webhooks WHERE key=?', key);
  if (!h || (ws && h.workspace_id !== ws)) throw notFound('Webhook');
  db.update('webhooks', h.id, { last_at: iso() });
  emit(h.workspace_id, 'webhook', { webhookId: h.id, body: body ?? {}, dedupe });
  return h;
}
