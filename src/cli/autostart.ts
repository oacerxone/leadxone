import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfig } from '../server/config.ts';

const LABEL = 'app.leadxone.service';
const xml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const quiet = (cmd: string, args: string[]) => { try { execFileSync(cmd, args, { stdio: 'ignore' }); return true; } catch { return false; } };
/** Starts the background service at sign-in, as the current user. Nothing runs with administrator rights. */
export function autostart(action: 'on' | 'off' | 'status', script: string): string {
  const cfg = loadConfig(), log = path.join(cfg.dataDir, 'leadxone.log'), node = process.execPath, args = [script, 'start'];
  const env: Record<string, string> = { LEADXONE_DATA_DIR: cfg.dataDir, LEADXONE_PORT: String(cfg.port), ...(process.env.ELECTRON_RUN_AS_NODE ? { ELECTRON_RUN_AS_NODE: '1' } : {}) };
  if (process.platform === 'darwin') {
    const file = path.join(os.homedir(), 'Library/LaunchAgents', `${LABEL}.plist`), domain = `gui/${process.getuid!()}`;
    if (action === 'status') return fs.existsSync(file) ? `On (${file})` : 'Off';
    quiet('launchctl', ['bootout', `${domain}/${LABEL}`]);
    if (action === 'off') { fs.rmSync(file, { force: true }); return 'Leadxone no longer starts by itself.'; }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${LABEL}</string>
<key>ProgramArguments</key><array>${[node, ...args].map((a) => `<string>${xml(a)}</string>`).join('')}</array>
<key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k, v]) => `<key>${k}</key><string>${xml(v)}</string>`).join('')}</dict>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>StandardOutPath</key><string>${xml(log)}</string><key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>\n`);
    return quiet('launchctl', ['bootstrap', domain, file]) ? 'Leadxone now starts when you sign in, and is running.' : `Saved ${file}. It takes effect the next time you sign in.`;
  }
  if (process.platform === 'win32') {
    const file = path.join(process.env.APPDATA!, 'Microsoft/Windows/Start Menu/Programs/Startup/Leadxone.vbs');
    if (action === 'status') return fs.existsSync(file) ? `On (${file})` : 'Off';
    if (action === 'off') { fs.rmSync(file, { force: true }); return 'Leadxone no longer starts by itself.'; }
    const q = (s: string) => s.replace(/"/g, '""');
    fs.writeFileSync(file, `Set s = CreateObject("WScript.Shell")\r\n${Object.entries(env).map(([k, v]) => `s.Environment("PROCESS")("${k}") = "${q(v)}"`).join('\r\n')}\r\ns.Run """${q(node)}"" ""${q(script)}"" start", 0, False\r\n`);
    return 'Leadxone now starts when you sign in.';
  }
  const file = path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config'), 'systemd/user/leadxone.service');
  if (action === 'status') return fs.existsSync(file) ? `On (${file})` : 'Off';
  if (action === 'off') { quiet('systemctl', ['--user', 'disable', '--now', 'leadxone']); fs.rmSync(file, { force: true }); return 'Leadxone no longer starts by itself.'; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const q = (s: string) => `"${s.replace(/(["\\$%])/g, (c) => (c === '%' ? '%%' : c === '$' ? '$$' : `\\${c}`))}"`;
  fs.writeFileSync(file, `[Unit]\nDescription=Leadxone\nAfter=network-online.target\n\n[Service]\n${Object.entries(env).map(([k, v]) => `Environment=${q(`${k}=${v}`)}`).join('\n')}\nExecStart=${[node, ...args].map(q).join(' ')}\nRestart=on-failure\n\n[Install]\nWantedBy=default.target\n`);
  return quiet('systemctl', ['--user', 'daemon-reload']) && quiet('systemctl', ['--user', 'enable', '--now', 'leadxone']) ? 'Leadxone now starts when you sign in, and is running.' : `Saved ${file}. Enable it with: systemctl --user enable --now leadxone`;
}
