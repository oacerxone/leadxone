import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { base, CliError, loginCode, running, session } from './client.ts';
import { loadConfig } from '../server/config.ts';

// Node's built-in SQLite still announces itself as experimental on every start.
process.removeAllListeners('warning');
process.on('warning', (w) => { if (w.name !== 'ExperimentalWarning' || !w.message.includes('SQLite')) console.warn(`${w.name}: ${w.message}`); });

const HELP = `Leadxone

  start [--open] [--background]   Run the service (and open the app)
  open                            Open the app in your browser, signed in
  link                            Print a sign-in link that works once
  stop | status | doctor          Stop it, show its state, check for problems
  autostart on|off|status         Start at sign-in

  workspaces                      List workspaces
  campaigns <workspace>           List campaigns
  workflows <workspace>           List workflows
  workflow validate <file> [ws]   Check a definition without saving it
  workflow import <ws> <file>     Save a definition as a draft
  workflow export <ws> <id>       Print a definition
  workflow test <ws> <id>         Run a draft with every effect simulated
  template list|export <key>|import <file>
  report <workspace> [--days 30]  Metrics as CSV; --format docx|xlsx saves a file

  backup [create|list|restore <name or file>]
  key export|import <key>         Recovery key for saved credentials
  token create <name> [--scopes read,leads,draft,execute] [--workspace <id>]
  token list|revoke <id>
  mcp                             MCP server on stdio (needs LEADXONE_TOKEN)
  mcp config [--workspace <id>]   Create a key and print the setup for Claude Code and Codex
  emergency-stop | resume
  api <METHOD> <path> [json]      Call the API directly

Settings: LEADXONE_PORT, LEADXONE_DATA_DIR. With LEADXONE_TOKEN set, commands have only that key's permissions.`;

const self = fileURLToPath(import.meta.url);
const print = (x: unknown) => console.log(Buffer.isBuffer(x) ? x.toString('utf8') : typeof x === 'string' ? x : JSON.stringify(x, null, 2));
const table = (rows: any[], cols: string[]) => { if (!rows.length) return console.log('Nothing here yet.'); const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? '').length))); console.log(cols.map((c, i) => c.padEnd(w[i])).join('  ')); for (const r of rows) console.log(cols.map((c, i) => String(r[c] ?? '').replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').padEnd(w[i])).join('  ')); };
const readJson = (f: string) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { throw new CliError(`${f} could not be read as JSON: ${(e as Error).message}`); } };
function browse(url: string) {
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : ['xdg-open', [url]];
  const p = spawn(cmd as string, args as string[], { stdio: 'ignore', detached: true });
  p.on('error', () => console.log(`Open this link in your browser: ${url}`));
  p.unref();
}
async function open() { browse(`${base()}/#login=${await loginCode()}`); console.log(`Leadxone is open at ${base()}`); }
const wait = async (fn: () => Promise<unknown>, s: number) => { for (let i = 0; i < s * 5; i++) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 200)); } return false; };

async function start(o: { open?: boolean; background?: boolean }) {
  const up = await running();
  if (up) { console.log('Leadxone is already running.'); return o.open ? open() : undefined; }
  if (o.background) {
    const cfg = loadConfig(), log = fs.openSync(path.join(cfg.dataDir, 'leadxone.log'), 'a', 0o600);
    spawn(process.execPath, [...process.execArgv, self, 'start'], { detached: true, stdio: ['ignore', log, log], windowsHide: true }).unref();
    if (!(await wait(running, 20))) throw new CliError(`It did not start. See ${path.join(cfg.dataDir, 'leadxone.log')}`);
    console.log('Leadxone is running in the background.');
    return o.open ? open() : undefined;
  }
  const { serve } = await import('../server/main.ts');
  const s = await serve().catch((e: any) => { throw e.code === 'EADDRINUSE' ? new CliError(`Port ${loadConfig().port} is used by another program. Choose another with LEADXONE_PORT.`) : e; });
  const end = () => void s.close().then(() => process.exit(0), () => process.exit(1));
  process.on('SIGINT', end); process.on('SIGTERM', end); if (process.platform !== 'win32') process.on('SIGHUP', end);
  console.log(`Leadxone is running at ${s.config.publicOrigin}\nData: ${s.config.dataDir}\nAutomation runs while this window stays open and the computer is awake. Press Ctrl+C to stop.`);
  if (o.open) await open(); else console.log('Open it, signed in, with: leadxone open');
}

const entry = () => (self.endsWith('.mjs') ? self : path.resolve(path.dirname(self), '../../dist/cli.mjs'));
async function main() {
  const { values: o, positionals: [cmd = 'help', ...a] } = parseArgs({ allowPositionals: true, options: { open: { type: 'boolean' }, background: { type: 'boolean' }, days: { type: 'string', default: '30' }, format: { type: 'string' }, scopes: { type: 'string', default: 'read,leads,draft' }, workspace: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
  const need = (i: number, what: string) => a[i] ?? (() => { throw new CliError(`Missing: ${what}. See leadxone help.`); })();
  if (o.help || cmd === 'help') return print(HELP);
  if (cmd === 'start') return start(o);
  if (cmd === 'autostart') { const { autostart } = await import('./autostart.ts'); const v = (a[0] ?? 'status') as 'on'; if (!['on', 'off', 'status'].includes(v)) throw new CliError('Use on, off or status.'); if (v === 'on' && await running()) { console.log('Stopping the running copy first.'); await (await session())('POST', '/system/shutdown'); await wait(async () => !(await running()), 15); } return print(autostart(v, entry())); }
  if (cmd === 'mcp' && !a.length) { const { runMcp } = await import('./mcp.ts'); return runMcp(); }
  if (cmd === 'workflow' && a[0] === 'validate' && !a[2]) {
    const { validateWorkflow } = await import('../shared/workflow.ts');
    const { issues } = validateWorkflow(readJson(need(1, 'file')));
    issues.forEach((i) => console.log(`${i.level}: ${i.message}`));
    if (issues.some((i) => i.level === 'error')) process.exitCode = 1; else console.log('The workflow is valid.');
    return;
  }
  if (cmd === 'open') return open();
  if (cmd === 'link') return print(`${process.env.LEADXONE_WEB ?? base()}/#login=${await loginCode()}`);
  if (cmd === 'status' && !(await running())) return print('Not running.');
  const api = await session();
  switch (cmd) {
    case 'stop': await api('POST', '/system/shutdown'); await wait(async () => !(await running()), 15); return print('Stopped. Automation is paused until Leadxone runs again.');
    case 'status': { const s = await api('GET', '/system/status'); return print(`Running at ${base()} (version ${s.version})\nAutomation: ${s.stopped ? 'STOPPED by emergency stop' : 'running'}\nWaiting: ${s.messages.queued} emails, ${s.jobs.queued} workflow steps\n${s.messages.unknown ? `Check ${s.messages.unknown} emails whose delivery is unknown.\n` : ''}${s.note}`); }
    case 'doctor': { const d = await api('GET', '/system/diagnostics'); for (const c of d.checks) console.log(`${c.ok ? 'ok     ' : 'CHECK  '} ${c.name}: ${c.detail}${c.fix ? `\n          ${c.fix}` : ''}`); return; }
    case 'workspaces': return table((await api('GET', '/me')).workspaces, ['id', 'name', 'industry_key']);
    case 'campaigns': return table((await api('GET', `/w/${need(0, 'workspace')}/campaigns`)).map((c: any) => ({ ...c, sent: c.stats.sent, replied: c.stats.replied })), ['id', 'name', 'status', 'sent', 'replied']);
    case 'workflows': return table(await api('GET', `/w/${need(0, 'workspace')}/workflows`), ['id', 'name', 'status', 'version']);
    case 'workflow': {
      if (a[0] === 'validate') { const { issues } = await api('POST', `/w/${a[2]}/workflows/validate`, { spec: readJson(need(1, 'file')) }); issues.forEach((i: any) => console.log(`${i.level}: ${i.message}`)); if (issues.some((i: any) => i.level === 'error')) process.exitCode = 1; return; }
      if (a[0] === 'import') { const w = await api('POST', `/w/${need(1, 'workspace')}/workflows`, { spec: readJson(need(2, 'file')) }); return print(`Saved as a draft: ${w.id}`); }
      if (a[0] === 'export') return print((await api('GET', `/w/${need(1, 'workspace')}/workflows/${need(2, 'workflow')}`)).draft);
      if (a[0] === 'test') return print(await api('POST', `/w/${need(1, 'workspace')}/workflows/${need(2, 'workflow')}/test`, {}));
      throw new CliError('Use validate, import, export or test.');
    }
    case 'template': {
      if (a[0] === 'export') return print((await api('GET', `/templates/${need(1, 'key')}`)).definition);
      if (a[0] === 'import') { await api('PUT', '/templates', readJson(need(1, 'file'))); return print('Saved.'); }
      return table(await api('GET', '/templates'), ['key', 'name', 'description']);
    }
    case 'report': { if (o.format) { if (!['docx', 'xlsx'].includes(o.format)) throw new CliError('Use docx or xlsx.'); return print((await api('POST', `/w/${need(0, 'workspace')}/files/report`, { format: o.format, days: Number(o.days) })).file); } const to = new Date(), from = new Date(+to - Number(o.days) * 864e5); return print(await api('GET', `/w/${need(0, 'workspace')}/analytics.csv?from=${from.toISOString()}&to=${to.toISOString()}`)); }
    case 'backup': {
      if (a[0] === 'list') return table((await api('GET', '/backups')).rows, ['name', 'created_at', 'size']);
      if (a[0] === 'restore') {
        const f = need(1, 'backup name or file');
        if (fs.existsSync(f)) { const d = new FormData(); d.append('file', new Blob([fs.readFileSync(f)]), path.basename(f)); await api('POST', '/backups/restore', d); } else await api('POST', `/backups/${encodeURIComponent(f)}/restore`);
        return print('Restored. The state from before is kept as a backup.');
      }
      return print(await api('POST', '/backups'));
    }
    case 'key': if (a[0] === 'import') { await api('PUT', '/system/vault-key', { key: need(1, 'key') }); return print('The key is saved.'); } return print(`${(await api('POST', '/system/vault-key')).key}\n\nKeep this key apart from your backups. Together they give access to your saved credentials.`);
    case 'token': {
      if (a[0] === 'list') return table(await api('GET', '/tokens'), ['id', 'name', 'scopes', 'last_used_at', 'revoked_at']);
      if (a[0] === 'revoke') { await api('DELETE', `/tokens/${need(1, 'id')}`); return print('Revoked.'); }
      if (a[0] !== 'create') throw new CliError('Use create, list or revoke.');
      return print((await api('POST', '/tokens', { name: need(1, 'name'), scopes: o.scopes!.split(','), workspaces: o.workspace ? [o.workspace] : null })).token);
    }
    case 'mcp': {
      if (a[0] !== 'config') throw new CliError('Use: leadxone mcp config');
      const { token } = await api('POST', '/tokens', { name: 'MCP', scopes: ['read', 'leads', 'draft', 'execute'], workspaces: o.workspace ? [o.workspace] : null });
      const port = loadConfig().port, env = { LEADXONE_TOKEN: token, ...(process.env.ELECTRON_RUN_AS_NODE ? { ELECTRON_RUN_AS_NODE: '1' } : {}), ...(port === 4700 ? {} : { LEADXONE_PORT: String(port) }) };
      const sh = (s: string) => (/^[\w./:@=-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
      return print(`Claude Code:\n  claude mcp add leadxone ${Object.entries(env).map(([k, v]) => `-e ${k}=${v}`).join(' ')} -- ${sh(process.execPath)} ${sh(entry())} mcp\n\nCodex, in ~/.codex/config.toml:\n  [mcp_servers.leadxone]\n  command = ${JSON.stringify(process.execPath)}\n  args = ${JSON.stringify([entry(), 'mcp'])}\n  env = { ${Object.entries(env).map(([k, v]) => `${k} = "${v}"`).join(', ')} }\n\nThis key can read leads and create drafts. It cannot approve, publish or spend.`);
    }
    case 'emergency-stop': await api('POST', '/system/stop'); return print('All automation is stopped. Use "leadxone resume" to continue.');
    case 'resume': await api('POST', '/system/resume'); return print('Automation is running again.');
    case 'api': return print(await api(need(0, 'method').toUpperCase(), need(1, 'path'), a[2] ? JSON.parse(a[2]) : undefined));
    default: throw new CliError(`Unknown command "${cmd}".\n\n${HELP}`);
  }
}
main().catch((e) => { console.error(e instanceof CliError || process.env.LEADXONE_DEV !== '1' ? e.message : e); process.exit(1); });
