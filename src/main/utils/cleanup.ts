import fs from 'fs';
import path from 'path';
import { paths } from './paths';
import { listInstances } from '../minecraft/instances';
import { dirSize } from '../minecraft/worlds';

/**
 * Leftovers that are safe to delete: installers, downloaded packs, drawn map
 * tiles and native libraries of removed instances. Everything here is fetched
 * or made again when needed. In the installed app "cache" is also Chromium's
 * folder, so only names the launcher itself creates are ever touched.
 */
const CACHE_DIRS = ['maps', 'packs', 'forge-install-root', 'neoforge-install-root'];
const CACHE_FILES = /^(cfpack-.+\.zip|pack-.+\.mrpack|(neo)?forge-.+-installer\.jar(\.log)?)$/;

function leftovers(): string[] {
  const out = CACHE_DIRS.map((d) => path.join(paths.cache, d)).filter((d) => fs.existsSync(d));
  const list = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);
  for (const f of list(paths.cache)) if (CACHE_FILES.test(f)) out.push(path.join(paths.cache, f));
  const known = new Set(listInstances().map((i) => i.id));
  for (const id of list(paths.natives)) if (!known.has(id)) out.push(path.join(paths.natives, id));
  return out;
}

async function sizeOf(target: string): Promise<number> {
  const st = await fs.promises.stat(target).catch(() => null);
  return !st ? 0 : st.isDirectory() ? dirSize(target) : st.size;
}

/** Bytes that cleanUp would free. */
export async function cleanupSize(): Promise<number> {
  let total = 0;
  for (const target of leftovers()) total += await sizeOf(target);
  return total;
}

/** Delete the leftovers; returns how many bytes were freed (files in use are skipped). */
export async function cleanUp(): Promise<number> {
  const before = await cleanupSize();
  for (const target of leftovers()) await fs.promises.rm(target, { recursive: true, force: true }).catch(() => undefined);
  return before - (await cleanupSize());
}
