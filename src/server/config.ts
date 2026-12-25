import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

function defaultDataDir() {
  const home = os.homedir();
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Leadxone');
  if (process.platform === 'win32') return path.join(process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), 'Leadxone');
  return path.join(process.env.XDG_DATA_HOME ?? path.join(home, '.local', 'share'), 'leadxone');
}

export interface Config {
  dataDir: string;
  host: string;
  port: number;
  publicOrigin: string;
  dev: boolean;
  /** Use the OS keychain for the vault key. Off in tests. */
  keychain: boolean;
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const host = overrides.host ?? process.env.LEADXONE_HOST ?? '127.0.0.1';
  const port = overrides.port ?? Number(process.env.LEADXONE_PORT ?? 4700);
  const configuredDataDir = overrides.dataDir ?? process.env.LEADXONE_DATA_DIR;
  const publicOrigin = overrides.publicOrigin ?? process.env.LEADXONE_PUBLIC_ORIGIN ?? `http://127.0.0.1:${port}`;
  const dataDir = path.resolve(configuredDataDir ?? defaultDataDir());
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(dataDir, 'files'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(dataDir, 'backups'), { recursive: true, mode: 0o700 });
  return {
    dataDir, host, port,
    publicOrigin,
    dev: overrides.dev ?? process.env.LEADXONE_DEV === '1',
    keychain: overrides.keychain ?? process.env.LEADXONE_NO_KEYCHAIN !== '1',
  };
}
