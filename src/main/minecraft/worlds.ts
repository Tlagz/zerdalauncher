import fs from 'fs';
import path from 'path';
import AdmZip from 'adm-zip';
import { instanceGameDir, instanceDir } from '../utils/paths';
import { replaceFile } from '../utils/store';
import type { WorldInfo } from '../../shared/types';

function savesDir(id: string): string {
  return path.join(instanceGameDir(id), 'saves');
}
function backupsDir(id: string): string {
  return path.join(instanceDir(id), 'backups');
}

/** Total size of a folder, read in the background so big worlds don't freeze the launcher. */
export async function dirSize(root: string): Promise<number> {
  const entries = await fs.promises.readdir(root, { withFileTypes: true }).catch(() => []);
  let total = 0;
  for (const e of entries) {
    const full = path.join(root, e.name);
    if (e.isDirectory()) total += await dirSize(full);
    else if (e.isFile()) total += await fs.promises.stat(full).then((s) => s.size, () => 0);
  }
  return total;
}

/** A world name from the UI must be a plain folder name. */
function worldPath(id: string, name: string): string {
  if (!name || name === '.' || name === '..' || name !== path.basename(name)) throw new Error('Nieprawidłowy świat.');
  return path.join(savesDir(id), name);
}

export async function listWorlds(id: string): Promise<WorldInfo[]> {
  const dir = savesDir(id);
  if (!fs.existsSync(dir)) return [];
  const out: WorldInfo[] = [];
  for (const name of fs.readdirSync(dir)) {
    const folder = path.join(dir, name);
    let st: fs.Stats;
    try {
      st = fs.statSync(folder);
    } catch {
      continue;
    }
    if (!st.isDirectory() || !fs.existsSync(path.join(folder, 'level.dat'))) continue;
    let lastPlayed: number | undefined;
    try {
      lastPlayed = fs.statSync(path.join(folder, 'level.dat')).mtimeMs;
    } catch {
      /* ignore */
    }
    out.push({ name, folder, sizeMb: (await dirSize(folder)) / (1024 * 1024), lastPlayed });
  }
  return out.sort((a, b) => (b.lastPlayed ?? 0) - (a.lastPlayed ?? 0));
}

/** Add a folder to a zip, reading files in the background. session.lock is only a "world in use" flag. */
async function addFolder(zip: AdmZip, dir: string, prefix: string): Promise<void> {
  for (const e of await fs.promises.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await addFolder(zip, full, `${prefix}/${e.name}`);
    else if (e.isFile() && e.name !== 'session.lock') zip.addFile(`${prefix}/${e.name}`, await fs.promises.readFile(full));
  }
}

/** Zip a world into the instance's backups/ folder, return the archive path. */
export async function backupWorld(id: string, worldName: string): Promise<string> {
  const src = worldPath(id, worldName);
  if (!fs.existsSync(src)) throw new Error('Świat nie istnieje.');
  const out = backupsDir(id);
  fs.mkdirSync(out, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const dest = path.join(out, `${worldName}-${stamp}.zip`);
  const zip = new AdmZip();
  await addFolder(zip, src, worldName);
  // Written under another name first: a backup that was cut off must not look like a good one.
  const tmp = `${dest}.part`;
  try {
    await zip.writeZipPromise(tmp, { overwrite: true });
    replaceFile(tmp, dest);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return dest;
}

/**
 * Restore worlds from a backup zip into saves/. The zip may hold world folders
 * or a world's files directly. An existing world of that name is never
 * overwritten — the restored one gets a number. Returns the new folder names.
 */
export async function restoreWorld(id: string, zipPath: string): Promise<string[]> {
  const dir = savesDir(id);
  fs.mkdirSync(dir, { recursive: true });
  const zip = new AdmZip(zipPath);
  const names = zip.getEntries().map((e) => e.entryName.replace(/\\/g, '/'));
  // Every folder with a level.dat is a world ('' = the zip itself is one).
  const all = names
    .filter((n) => /(^|\/)level\.dat$/.test(n) && !n.split('/').includes('..') && !path.isAbsolute(n))
    .map((n) => n.slice(0, -'level.dat'.length));
  // A copy kept inside a world belongs to that world.
  const roots = all.filter((r) => !all.some((o) => o !== r && r.startsWith(o)));
  if (!roots.length) throw new Error('W tym pliku nie ma świata Minecrafta (brak level.dat).');

  // Unpacked next to the saves, so moving into place is instant and never half-done.
  const tmp = fs.mkdtempSync(path.join(instanceDir(id), 'restore-'));
  try {
    await new Promise<void>((resolve, reject) =>
      zip.extractAllToAsync(tmp, true, false, (e) => (e ? reject(e) : resolve()))
    );
    const restored: string[] = [];
    for (const root of roots) {
      // "Name-2026-01-02T10-20-30.zip" → "Name"
      const fromFile = path.basename(zipPath).replace(/\.zip$/i, '').replace(/-\d{4}-\d\d-\d\dT[\d-]+$/, '');
      const wanted = root ? path.posix.basename(root) : fromFile || 'Świat';
      let name = wanted;
      for (let n = 2; fs.existsSync(path.join(dir, name)); n++) name = `${wanted} (${n})`;
      await fs.promises.rename(path.join(tmp, root), path.join(dir, name));
      restored.push(name);
    }
    return restored;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

export function deleteWorld(id: string, worldName: string): void {
  const src = worldPath(id, worldName);
  fs.rmSync(src, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 });
}

export function savesFolder(id: string): string {
  return savesDir(id);
}
