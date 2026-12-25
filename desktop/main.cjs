// A window around the local service. The service is the same one that the command line starts.
const { app, BrowserWindow, Menu, Tray, dialog, nativeImage, session, shell } = require('electron');
const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const cli = path.join(__dirname, '../dist/cli.mjs'), port = process.env.LEADXONE_PORT ?? '4700', base = `http://127.0.0.1:${port}`;
const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', LEADXONE_PORT: port };
let win = null, tray = null, child = null, quitting = false, lastError = '';

const run = (...args) => new Promise((ok, no) => execFile(process.execPath, [cli, ...args], { env, timeout: 30_000, windowsHide: true }, (e, out, err) => (e ? no(new Error(err.trim() || e.message)) : ok(out.trim()))));
const health = async () => { try { const h = await (await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(2000) })).json(); return h.app === 'leadxone' ? h : null; } catch { return null; } };

async function ensureService() {
  const up = await health();
  if (up && up.version === app.getVersion()) return;
  if (up) await run('stop'); // left over from before an upgrade
  lastError = '';
  const proc = child = spawn(process.execPath, [cli, 'start'], { env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  proc.stderr.on('data', (d) => { lastError = (lastError + d).slice(-2000); });
  proc.on('exit', () => {
    if (child !== proc) return;
    child = null;
    if (!quitting && win) void stopped();
  });
  for (let i = 0; i < 150; i++) { if (await health()) return; if (proc.exitCode !== null) break; await new Promise((r) => setTimeout(r, 200)); }
  throw new Error(lastError.trim() || 'The service did not start.');
}
async function stopped() {
  if (await health()) return;
  const { response } = await dialog.showMessageBox({ type: 'error', message: 'Leadxone stopped', detail: `No automation runs until it starts again.\n\n${lastError}`.trim(), buttons: ['Start again', 'Quit'], defaultId: 0, cancelId: 1 });
  if (response === 0) void open(); else app.quit();
}
const outside = (url) => { if (/^(https?|mailto):/i.test(url)) void shell.openExternal(url); };
async function open() {
  if (win && await health()) { win.show(); win.focus(); return; }
  try {
    await ensureService();
    const url = await run('link');
    if (!win) {
      win = new BrowserWindow({ width: 1360, height: 880, minWidth: 380, minHeight: 560, title: 'Leadxone', backgroundColor: '#12201d', icon: path.join(__dirname, 'icon.png'), webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });
      win.on('closed', () => { win = null; });
      // Provider sign-in pages and links in emails belong in the normal browser.
      win.webContents.setWindowOpenHandler(({ url: u }) => { outside(u); return { action: 'deny' }; });
      win.webContents.on('will-navigate', (e) => { if (new URL(e.url).origin !== base) { e.preventDefault(); outside(e.url); } });
    }
    await win.loadURL(url);
  } catch (e) {
    const { response } = await dialog.showMessageBox({ type: 'error', message: 'Leadxone could not start', detail: e.message, buttons: ['Try again', 'Quit'], defaultId: 0, cancelId: 1 });
    if (response === 0) return open();
    app.quit();
  }
}
function menus() {
  const login = process.platform !== 'linux' && app.isPackaged;
  tray = new Tray(nativeImage.createFromPath(path.join(__dirname, 'icon.png')).resize({ width: 18, height: 18 }));
  tray.setToolTip('Leadxone is running. Automation works while this computer is awake.');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Leadxone', click: () => void open() },
    ...(login ? [{ label: 'Start when I sign in', type: 'checkbox', checked: app.getLoginItemSettings({ args: ['--hidden'] }).openAtLogin, click: (i) => app.setLoginItemSettings({ openAtLogin: i.checked, args: ['--hidden'] }) }] : []),
    { type: 'separator' }, { label: 'Quit and stop automation', click: () => app.quit() },
  ]));
  if (process.platform !== 'darwin') tray.on('click', () => void open());
  Menu.setApplicationMenu(Menu.buildFromTemplate([...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : [{ label: 'File', submenu: [{ role: 'quit' }] }]), { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' }]));
}

// The browser part keeps its cache away from the database.
app.setPath('userData', process.env.LEADXONE_DATA_DIR ? path.join(process.env.LEADXONE_DATA_DIR, 'desktop') : path.join(app.getPath('appData'), 'Leadxone Desktop'));
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => void open());
  app.on('activate', () => void open());
  app.on('window-all-closed', () => { /* automation continues, and the tray icon brings the window back */ });
  app.on('before-quit', (e) => {
    if (quitting || !child) return;
    // Lets a message that is being sent finish.
    e.preventDefault(); quitting = true;
    const proc = child, bye = () => app.quit();
    const force = setTimeout(() => { proc.kill(); bye(); }, 20_000);
    proc.once('exit', () => { clearTimeout(force); bye(); });
    run('stop').catch(() => proc.kill());
  });
  void app.whenReady().then(async () => {
    session.defaultSession.setPermissionRequestHandler((_wc, permission, done) => done(permission === 'clipboard-sanitized-write'));
    if (!fs.existsSync(cli)) { dialog.showErrorBox('Leadxone is not built', 'Run: npm run build'); return app.exit(1); }
    menus();
    const hidden = process.argv.includes('--hidden') || (process.platform === 'darwin' && app.getLoginItemSettings().wasOpenedAtLogin);
    if (hidden) await ensureService().catch((e) => dialog.showErrorBox('Leadxone could not start', e.message)); else await open();
  });
}
