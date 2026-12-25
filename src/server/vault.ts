import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Db } from './db.ts';
import { iso, newId } from './db.ts';

/**
 * Credentials are sealed with AES-256-GCM. The key lives in the OS credential store
 * (Keychain, Credential Manager, Secret Service); where none exists it falls back to a
 * 0600 file in the data directory, and `keySource` says so in the UI.
 */
export class Vault {
  private key: Buffer = Buffer.alloc(0);
  keySource: 'keychain' | 'file' = 'file';
  constructor(private db: Db, private dataDir: string, private useKeychain: boolean) {}

  async init() {
    const file = path.join(this.dataDir, 'vault.key');
    if (this.useKeychain && !fs.existsSync(file)) {
      try {
        const { Entry } = await import('@napi-rs/keyring');
        // One key per data directory, so test and production installs never collide.
        const entry = new Entry('Leadxone', `vault:${this.dataDir}`);
        let stored: string | null = null;
        try { stored = entry.getPassword(); } catch { stored = null; }
        if (!stored) {
          if (this.db.scalar('SELECT count(*) FROM secrets') > 0) {
            console.warn('Vault key missing from the OS credential store. Saved credentials must be entered again or the key re-imported.');
          }
          stored = randomBytes(32).toString('base64');
          entry.setPassword(stored);
        }
        this.key = Buffer.from(stored, 'base64');
        this.keySource = 'keychain';
        return this;
      } catch (e) {
        console.warn(`OS credential store unavailable (${(e as Error).message}); using a key file.`);
      }
    }
    if (!fs.existsSync(file)) fs.writeFileSync(file, randomBytes(32).toString('base64'), { mode: 0o600 });
    this.key = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'base64');
    return this;
  }
  exportKey() { return this.key.toString('base64'); }
  /** Brings the key from another computer, so credentials in a restored backup can be read here. */
  async importKey(key: string) {
    const next = Buffer.from(key, 'base64'), old = this.key;
    const rows = this.db.all('SELECT id FROM secrets');
    const readable = (k: Buffer) => rows.filter((r) => { this.key = k; try { this.unseal(this.db.get('SELECT ciphertext FROM secrets WHERE id=?', r.id)!.ciphertext, r.id); return true; } catch { return false; } }).length;
    const a = readable(next), b = readable(old);
    this.key = old;
    if (rows.length && a < Math.max(b, 1)) throw Object.assign(new Error('This key does not open the credentials saved here.'), { status: 400 });
    if (this.keySource === 'keychain') { const { Entry } = await import('@napi-rs/keyring'); new Entry('Leadxone', `vault:${this.dataDir}`).setPassword(key); }
    else fs.writeFileSync(path.join(this.dataDir, 'vault.key'), key, { mode: 0o600 });
    this.key = next;
  }

  seal(value: unknown, aad: string) {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.key, iv);
    c.setAAD(Buffer.from(aad));
    return Buffer.concat([iv, c.update(JSON.stringify(value), 'utf8'), c.final(), c.getAuthTag()]);
  }
  unseal(blob: Uint8Array, aad: string) {
    const b = Buffer.from(blob);
    const d = createDecipheriv('aes-256-gcm', this.key, b.subarray(0, 12));
    d.setAAD(Buffer.from(aad));
    d.setAuthTag(b.subarray(-16));
    return JSON.parse(Buffer.concat([d.update(b.subarray(12, -16)), d.final()]).toString('utf8'));
  }
  put(ws: string | null, value: Record<string, unknown>, id?: string | null): string {
    const sid = id ?? newId('sec');
    const updated = this.db.run(
      `INSERT INTO secrets VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE
       SET ciphertext=excluded.ciphertext, updated_at=excluded.updated_at
       WHERE secrets.workspace_id IS excluded.workspace_id`,
      sid, ws, this.seal(value, sid), iso());
    if (!updated) throw new Error('Credential reference is outside this workspace.');
    return sid;
  }
  get(ws: string | null, id: string | null | undefined): Record<string, any> {
    if (!id) return {};
    const r = this.db.get('SELECT ciphertext FROM secrets WHERE workspace_id IS ? AND id=?', ws, id);
    if (!r) return {};
    try { return this.unseal(r.ciphertext, id); } catch {
      throw new Error('Saved credentials cannot be decrypted on this computer. Enter them again.');
    }
  }
  remove(ws: string | null, id: string | null | undefined) { if (id) this.db.run('DELETE FROM secrets WHERE workspace_id IS ? AND id=?', ws, id); }
}
