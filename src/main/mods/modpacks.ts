import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import AdmZip from 'adm-zip';
import { downloadFile, mapLimit, sha1File } from '../utils/http';
import { readJson, writeJson } from '../utils/store';
import { paths, instanceDir, instanceGameDir } from '../utils/paths';
import { createInstance, deleteInstance, getInstance, type CreateOptions } from '../minecraft/instances';
import { identifyContent, installedHashes } from './index';
import { latestLoaderVersion } from '../modloaders/latest';
import * as modrinth from './modrinth';
import * as curseforge from './curseforge';
import type { AppSettings, ModLoader, ModProvider, ModFile, ContentKind, ExportOptions } from '../../shared/types';

export type PackProgress = (current: number, total: number, msg: string) => void;

const ZERDA_MANIFEST = 'zerda.manifest.json';
const MR_INDEX = 'modrinth.index.json';
const CF_MANIFEST = 'manifest.json';

// ---------- shared helpers ----------

function defaultRam(): number {
  const s = readJson<Partial<AppSettings>>(paths.settings, {});
  return s.defaultRamMb ?? 4096;
}

function baseName(file: string): string {
  return file.endsWith('.disabled') ? file.slice(0, -'.disabled'.length) : file;
}

/** Create an instance and fill it; when that fails, don't leave a broken half of it on the list. */
async function newInstance(opts: CreateOptions, fill: (instanceId: string) => Promise<void>): Promise<string> {
  const inst = createInstance(opts);
  try {
    await fill(inst.id);
  } catch (e) {
    try {
      deleteInstance(inst.id);
    } catch {
      /* the original error matters more */
    }
    throw e;
  }
  return inst.id;
}

/** Try each mirror until one works. */
async function downloadFromAny(urls: string[], dest: string, sha1?: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      return await downloadFile(urls[i], dest, sha1);
    } catch (e) {
      if (i >= urls.length - 1) throw e;
    }
  }
}

type ContentMeta = Record<string, { provider: string; projectId: string; fileId: string; title: string }>;

/** Which list (mods.json, …) in the instance folder describes files of a game subfolder. */
const META_FILES: Record<string, string> = { mods: 'mods.json', resourcepacks: 'resourcepacks.json', shaderpacks: 'shaderpacks.json' };
const metaFileFor = (rel: string): string | undefined => META_FILES[rel.replace(/\\/g, '/').split('/')[0]];

/** Change the lists of installed content: forget `removed` files, remember `added` ones. */
function updateMeta(instanceId: string, removed: string[], added: Array<{ rel: string; meta: ContentMeta[string] }>): void {
  for (const file of Object.values(META_FILES)) {
    const target = path.join(instanceDir(instanceId), file);
    const gone = removed.filter((rel) => metaFileFor(rel) === file);
    const fresh = added.filter((a) => metaFileFor(a.rel) === file);
    if (!gone.length && !fresh.length) continue;
    const meta = readJson<ContentMeta>(target, {});
    for (const rel of gone) delete meta[baseName(path.basename(rel))];
    for (const a of fresh) meta[baseName(path.basename(a.rel))] = a.meta;
    writeJson(target, meta);
  }
}

/** Join a pack-supplied relative path onto the game folder, refusing anything that escapes it. */
function safeJoin(gameDir: string, rel: string): string {
  const dest = path.resolve(gameDir, rel);
  if (dest !== path.resolve(gameDir) && !dest.startsWith(path.resolve(gameDir) + path.sep)) {
    throw new Error(`Paczka zawiera niedozwoloną ścieżkę: ${rel}`);
  }
  return dest;
}

/** Unpack overrides into the game folder; returns the relative paths written. */
function extractOverrides(
  zip: AdmZip,
  gameDir: string,
  prefixes: string[],
  skip: (rel: string) => boolean = () => false
): string[] {
  const written: string[] = [];
  for (const e of zip.getEntries()) {
    if (e.isDirectory) continue;
    for (const prefix of prefixes) {
      if (e.entryName.startsWith(prefix)) {
        const rel = e.entryName.slice(prefix.length);
        if (!rel || skip(rel)) continue;
        const dest = safeJoin(gameDir, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, e.getData());
        written.push(rel);
      }
    }
  }
  return written;
}

// ---------- Modrinth .mrpack ----------

interface MrIndex {
  formatVersion: number;
  name: string;
  versionId?: string;
  dependencies: Record<string, string>;
  files: Array<{
    path: string;
    hashes?: { sha1?: string; sha512?: string };
    downloads: string[];
    fileSize?: number;
    env?: { client?: string; server?: string };
  }>;
}

function mapMrLoader(deps: Record<string, string>): { loader: ModLoader; loaderVersion?: string } {
  if (deps['fabric-loader']) return { loader: 'fabric', loaderVersion: deps['fabric-loader'] };
  if (deps['neoforge']) return { loader: 'neoforge', loaderVersion: deps['neoforge'] };
  if (deps['forge']) return { loader: 'forge', loaderVersion: deps['forge'] };
  if (deps['quilt-loader']) {
    throw new Error('Ten modpack wymaga Quilt, który nie jest jeszcze obsługiwany.');
  }
  return { loader: 'vanilla' };
}

async function installFromMrpack(zip: AdmZip, name: string, progress: PackProgress): Promise<string> {
  const indexEntry = zip.getEntry(MR_INDEX);
  if (!indexEntry) throw new Error('Nieprawidłowy plik .mrpack (brak modrinth.index.json).');
  const index = JSON.parse(indexEntry.getData().toString('utf8')) as MrIndex;

  const mc = index.dependencies['minecraft'];
  if (!mc) throw new Error('Modpack nie określa wersji Minecraft.');
  const { loader, loaderVersion } = mapMrLoader(index.dependencies);

  return newInstance({ name: name || index.name, mcVersion: mc, loader, loaderVersion, ramMb: defaultRam() }, async (id) => {
    const gameDir = instanceGameDir(id);
    const wanted = index.files.filter((f) => f.env?.client !== 'unsupported' && f.downloads?.[0]);
    let done = 0;
    await mapLimit(wanted, 8, async (f) => {
      await downloadFromAny(f.downloads, safeJoin(gameDir, f.path), f.hashes?.sha1);
      progress(++done, wanted.length, f.path);
    });
    extractOverrides(zip, gameDir, ['overrides/', 'client-overrides/']);
  });
}

// ---------- ZerdaLauncher .zerda ----------

interface ZerdaFile {
  path: string;
  provider: 'modrinth';
  projectId: string;
  fileId: string;
}
interface ZerdaManifest {
  formatVersion: number;
  generator: string;
  name: string;
  mcVersion: string;
  loader: ModLoader;
  loaderVersion?: string;
  ramMb: number;
  files: ZerdaFile[];
}

function readZerdaManifest(zip: AdmZip): ZerdaManifest {
  const entry = zip.getEntry(ZERDA_MANIFEST);
  if (!entry) throw new Error('Nieprawidłowy plik .zerda (brak zerda.manifest.json).');
  return JSON.parse(entry.getData().toString('utf8')) as ZerdaManifest;
}

/** The player's own files: a pack may supply them once, an update never touches them. */
const isPlayerFile = (rel: string) =>
  /^saves\//i.test(rel) || ['options.txt', 'optionsof.txt', 'optionsshaders.txt', 'servers.dat'].includes(rel.toLowerCase());

/**
 * Put a .zerda's content into an instance and return the relative paths it
 * wrote. With `previous` (an update), files only the old pack version had are
 * removed, mods the player switched off stay off, and the player's settings
 * and worlds are left alone. Everything is downloaded before the first file is
 * touched, so a lost connection leaves the old version working.
 */
async function applyZerda(zip: AdmZip, instanceId: string, progress: PackProgress, previous?: string[]): Promise<string[]> {
  const manifest = readZerdaManifest(zip);
  const gameDir = instanceGameDir(instanceId);
  const files = manifest.files ?? [];
  // Re-resolve fresh download URLs from Modrinth via the stored version ids.
  progress(0, files.length, 'Sprawdzam mody…');
  const versions = new Map((await modrinth.versionsByIds([...new Set(files.map((f) => f.fileId))])).map((v) => [v.fileId, v]));
  const gone = files.filter((f) => !versions.get(f.fileId)?.url);
  if (gone.length) throw new Error(`Tych plików nie ma już na Modrinth: ${gone.map((f) => path.basename(f.path)).join(', ')}`);

  // On the same disk as the game folder, so moving files into place is instant.
  const staging = fs.mkdtempSync(path.join(instanceDir(instanceId), 'pack-'));
  try {
    let done = 0;
    await mapLimit(files, 8, async (f) => {
      const v = versions.get(f.fileId)!;
      const dest = safeJoin(staging, f.path);
      const current = safeJoin(gameDir, f.path);
      // Unchanged since the last version: take the copy that's already here.
      const have = v.sha1 ? [current, current + '.disabled'].find((p) => fs.existsSync(p)) : undefined;
      if (have && (await sha1File(have)) === v.sha1) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        await fs.promises.copyFile(have, dest);
      } else {
        await downloadFile(v.url, dest, v.sha1);
      }
      progress(++done, files.length, f.path);
    });
    const keep = (rel: string) =>
      !!previous && isPlayerFile(rel) && (/^saves\//i.test(rel) || fs.existsSync(path.join(gameDir, rel)));
    const written = [...new Set([...files.map((f) => f.path), ...extractOverrides(zip, staging, ['overrides/'], keep)])];

    // From here on only quick file moves are left.
    const modrinthMods = new Set(files.map((f) => f.projectId));
    const removable = (previous ?? []).filter((rel) => !isPlayerFile(rel));
    // A pack mod the player updated by hand has another file name; two versions
    // of one mod would stop the game from starting.
    if (previous) {
      const installed = readJson<ContentMeta>(path.join(instanceDir(instanceId), 'mods.json'), {});
      for (const [file, m] of Object.entries(installed)) {
        const rel = `mods/${path.basename(file)}`;
        if (m.provider === 'modrinth' && modrinthMods.has(m.projectId) && !removable.includes(rel)) removable.push(rel);
      }
    }
    const switchedOff = disabledContent(instanceId, removable, modrinthMods);
    const incoming = new Set(written.map((rel) => path.resolve(gameDir, rel).toLowerCase()));
    for (const rel of removable) {
      const file = safeJoin(gameDir, rel);
      fs.rmSync(file + '.disabled', { force: true });
      if (!incoming.has(file.toLowerCase())) fs.rmSync(file, { force: true });
    }
    for (const rel of written) {
      const dest = safeJoin(gameDir, rel);
      const project = files.find((f) => f.path === rel)?.projectId;
      const off = switchedOff.paths.has(rel) || (!!project && switchedOff.projects.has(project));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (off) fs.rmSync(dest, { force: true });
      fs.renameSync(safeJoin(staging, rel), off ? dest + '.disabled' : dest);
    }
    updateMeta(
      instanceId,
      removable,
      files.map((f) => ({
        rel: f.path,
        meta: { provider: f.provider, projectId: f.projectId, fileId: f.fileId, title: versions.get(f.fileId)!.displayName }
      }))
    );
    return written;
  } catch (e) {
    if (['EBUSY', 'EPERM', 'EACCES'].includes((e as NodeJS.ErrnoException).code ?? '')) {
      throw new Error('Pliki tej instancji są używane. Zamknij grę i spróbuj ponownie.');
    }
    throw e;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/** Pack files the player switched off, by path and (as names change between versions) by Modrinth project. */
function disabledContent(instanceId: string, packFiles: string[], projects: Set<string>): { paths: Set<string>; projects: Set<string> } {
  const gameDir = instanceGameDir(instanceId);
  const out = { paths: new Set<string>(), projects: new Set<string>() };
  for (const rel of packFiles) {
    const metaFile = metaFileFor(rel);
    // Shipped as ".disabled" by the pack itself: not the player's choice.
    if (!metaFile || rel.endsWith('.disabled') || !fs.existsSync(path.join(gameDir, rel + '.disabled'))) continue;
    out.paths.add(rel);
    const project = readJson<ContentMeta>(path.join(instanceDir(instanceId), metaFile), {})[path.basename(rel)]?.projectId;
    if (project && projects.has(project)) out.projects.add(project);
  }
  return out;
}

async function installFromZerda(zip: AdmZip, name: string, progress: PackProgress): Promise<{ instanceId: string; files: string[] }> {
  const manifest = readZerdaManifest(zip);
  let files: string[] = [];
  const instanceId = await newInstance(
    {
      name: name || manifest.name,
      mcVersion: manifest.mcVersion,
      loader: manifest.loader,
      loaderVersion: manifest.loaderVersion,
      ramMb: manifest.ramMb || defaultRam()
    },
    async (id) => {
      files = await applyZerda(zip, id, progress);
    }
  );
  return { instanceId, files };
}

/** Install a .zerda as a new instance; also returns which files came from the pack. */
export function installZerdaTracked(
  filePath: string,
  name: string,
  progress: PackProgress
): Promise<{ instanceId: string; files: string[] }> {
  return installFromZerda(new AdmZip(filePath), name, progress);
}

/** Update an instance in place from a newer .zerda of the same pack. */
export async function updateFromZerda(
  instanceId: string,
  filePath: string,
  previous: string[],
  progress: PackProgress
): Promise<{ files: string[]; mcVersion: string; loader: ModLoader; loaderVersion?: string }> {
  const zip = new AdmZip(filePath);
  const manifest = readZerdaManifest(zip);
  const files = await applyZerda(zip, instanceId, progress, previous);
  return { files, mcVersion: manifest.mcVersion, loader: manifest.loader, loaderVersion: manifest.loaderVersion };
}

// ---------- CurseForge .zip ----------

interface CfPackManifest {
  minecraft: { version: string; modLoaders: Array<{ id: string; primary?: boolean }> };
  manifestType?: string;
  name: string;
  files: Array<{ projectID: number; fileID: number; required?: boolean }>;
  overrides?: string;
}

/** Turn a CurseForge modLoaders id like "forge-47.2.0" into our loader + version. */
function mapCfLoader(
  modLoaders: Array<{ id: string; primary?: boolean }>
): { loader: ModLoader; loaderVersion?: string } {
  const primary = modLoaders.find((m) => m.primary) ?? modLoaders[0];
  if (!primary) return { loader: 'vanilla' };
  const dash = primary.id.indexOf('-');
  const kind = dash >= 0 ? primary.id.slice(0, dash) : primary.id;
  const ver = dash >= 0 ? primary.id.slice(dash + 1) : undefined;
  if (kind === 'forge') return { loader: 'forge', loaderVersion: ver };
  if (kind === 'fabric') return { loader: 'fabric', loaderVersion: ver };
  if (kind === 'neoforge') return { loader: 'neoforge', loaderVersion: ver };
  if (kind === 'quilt') throw new Error('Ten modpack wymaga Quilt, który nie jest jeszcze obsługiwany.');
  return { loader: 'vanilla' };
}

async function installFromCfZip(zip: AdmZip, name: string, progress: PackProgress): Promise<string> {
  const entry = zip.getEntry(CF_MANIFEST);
  if (!entry) throw new Error('Nieprawidłowy modpack CurseForge (brak manifest.json).');
  const manifest = JSON.parse(entry.getData().toString('utf8')) as CfPackManifest;

  const mc = manifest.minecraft?.version;
  if (!mc) throw new Error('Modpack nie określa wersji Minecraft.');
  const { loader, loaderVersion } = mapCfLoader(manifest.minecraft.modLoaders ?? []);

  return newInstance({ name: name || manifest.name, mcVersion: mc, loader, loaderVersion, ramMb: defaultRam() }, async (id) => {
    const gameDir = instanceGameDir(id);

    // Resolve every {projectID, fileID} pair to a real download URL in one request.
    progress(0, 1, 'Pobieram listę modów…');
    const wanted = manifest.files ?? [];
    const resolved = await curseforge.getFilesByIds(wanted.map((f) => f.fileID));
    const byId = new Map(resolved.map((r) => [r.fileId, r]));
    const projects = await curseforge.getProjects(wanted.map((f) => f.projectID)).catch(() => new Map<string, curseforge.CfProject>());

    let done = 0;
    const added: Parameters<typeof updateMeta>[2] = [];
    const missing: string[] = [];
    await mapLimit(wanted, 8, async (f) => {
      const r = byId.get(String(f.fileID));
      const project = projects.get(String(f.projectID));
      // Packs list resource packs and shaders next to mods.
      const rel = r && `${project?.folder ?? 'mods'}/${path.basename(r.fileName)}`;
      try {
        if (!r?.url || !rel) throw new Error('no file');
        await downloadFile(r.url, safeJoin(gameDir, rel), r.sha1);
        added.push({ rel, meta: { provider: 'curseforge', projectId: r.projectId, fileId: r.fileId, title: r.displayName } });
      } catch {
        // A single blocked or removed file shouldn't abort the whole pack, but the player must know.
        missing.push(project?.name ?? r?.displayName ?? `CurseForge ${f.projectID}`);
      }
      progress(++done, wanted.length, r?.fileName ?? `mod ${f.projectID}`);
    });
    if (missing.length && missing.length === wanted.length) {
      throw new Error('Nie udało się pobrać żadnego pliku z CurseForge. Sprawdź połączenie i spróbuj ponownie.');
    }

    updateMeta(id, [], added);
    const overridesPrefix = (manifest.overrides ?? 'overrides').replace(/\/+$/, '') + '/';
    extractOverrides(zip, gameDir, [overridesPrefix]);
    if (missing.length) onMissing?.(missing);
  });
}

/** Told about pack files that couldn't be downloaded (set by ipc.ts, shown as a dialog). */
let onMissing: ((names: string[]) => void) | null = null;
export function onMissingPackFiles(cb: (names: string[]) => void): void {
  onMissing = cb;
}

// ---------- public API ----------

/** Download a resolved CurseForge modpack file and install it as a new instance. */
async function installCfModpackFile(file: ModFile, progress: PackProgress): Promise<string> {
  if (!file.url) throw new Error('Ten plik modpacka nie ma adresu pobierania.');
  const zipPath = path.join(paths.cache, `cfpack-${file.fileId}.zip`);
  try {
    await downloadFile(file.url, zipPath, file.sha1);
    return await installFromCfZip(new AdmZip(zipPath), file.displayName, progress);
  } finally {
    fs.rmSync(zipPath, { force: true });
  }
}

/** Download a resolved Modrinth .mrpack file and install it as a new instance. */
async function installMrModpackFile(file: ModFile, progress: PackProgress): Promise<string> {
  if (!file.url) throw new Error('Ten plik modpacka nie ma adresu pobierania.');
  const mrpackPath = path.join(paths.cache, `pack-${file.fileId}.mrpack`);
  try {
    await downloadFile(file.url, mrpackPath, file.sha1);
    return await installFromMrpack(new AdmZip(mrpackPath), file.displayName, progress);
  } finally {
    fs.rmSync(mrpackPath, { force: true });
  }
}

/** List the available versions (files) of a modpack project, newest first. */
export async function getModpackVersions(
  provider: ModProvider,
  projectId: string
): Promise<ModFile[]> {
  if (provider === 'curseforge') return curseforge.getVersions(projectId, '', '');
  return modrinth.getVersions(projectId, '', '');
}

/** Install a specific modpack version (file) chosen by the user. */
export async function installModpackFile(
  provider: ModProvider,
  projectId: string,
  fileId: string,
  progress: PackProgress
): Promise<string> {
  progress(0, 1, 'Pobieram modpack…');
  if (provider === 'curseforge') {
    const file = await curseforge.getFileById(projectId, fileId);
    if (!file) throw new Error('Nie znaleziono wybranej wersji modpacka.');
    return installCfModpackFile(file, progress);
  }
  const file = await modrinth.getVersionById(fileId);
  return installMrModpackFile(file, progress);
}

/** Install the newest version of a CurseForge modpack as a fresh instance. */
export async function installCurseForgeModpack(
  projectId: string,
  progress: PackProgress
): Promise<string> {
  progress(0, 1, 'Pobieram modpack…');
  const file = await curseforge.getLatestFile(projectId);
  if (!file) throw new Error('Nie znaleziono pliku modpacka.');
  return installCfModpackFile(file, progress);
}

/** Install the newest version of a modpack from the given provider. */
export async function installModpack(
  provider: ModProvider,
  projectId: string,
  progress: PackProgress
): Promise<string> {
  if (provider === 'curseforge') return installCurseForgeModpack(projectId, progress);
  return installModrinthModpack(projectId, progress);
}

/** Install the newest version of a Modrinth modpack as a fresh instance. */
export async function installModrinthModpack(projectId: string, progress: PackProgress): Promise<string> {
  progress(0, 1, 'Pobieram modpack…');
  const file = await modrinth.getLatestFile(projectId);
  if (!file) throw new Error('Nie znaleziono pliku modpacka.');
  return installMrModpackFile(file, progress);
}

/** Import a .mrpack or .zerda file from disk. */
export async function importPackFile(filePath: string, progress: PackProgress): Promise<string> {
  const zip = new AdmZip(filePath);
  if (zip.getEntry(MR_INDEX)) return installFromMrpack(zip, '', progress);
  if (zip.getEntry(ZERDA_MANIFEST)) return (await installFromZerda(zip, '', progress)).instanceId;
  if (zip.getEntry(CF_MANIFEST)) return installFromCfZip(zip, '', progress);
  throw new Error('Nieobsługiwany plik — oczekiwano .mrpack, .zerda lub .zip (CurseForge).');
}

const PACK_DIRS: Array<{ dir: string; kind: ContentKind; ext: RegExp; opt?: keyof ExportOptions }> = [
  { dir: 'mods', kind: 'mod', ext: /\.jar(\.disabled)?$/i },
  { dir: 'resourcepacks', kind: 'resourcepack', ext: /\.zip(\.disabled)?$/i, opt: 'resourcepacks' },
  { dir: 'shaderpacks', kind: 'shader', ext: /\.zip(\.disabled)?$/i, opt: 'shaderpacks' }
];
const MR_LOADER_KEY: Record<string, string> = { fabric: 'fabric-loader', forge: 'forge', neoforge: 'neoforge' };

function sha512File(file: string): string {
  return crypto.createHash('sha512').update(fs.readFileSync(file)).digest('hex');
}

/**
 * Export an instance as a ZerdaLauncher .zerda or a standard Modrinth .mrpack
 * (opens in Modrinth App, Prism, ATLauncher…). Files known to Modrinth are
 * referenced by download link; everything else is bundled under overrides/.
 */
export async function exportInstance(
  instanceId: string,
  destPath: string,
  opts: ExportOptions,
  progress: PackProgress
): Promise<void> {
  const inst = getInstance(instanceId);
  if (!inst) throw new Error('Brak instancji.');
  // Never launched yet: no loader build stored — packs must name one, or they import as vanilla.
  const loaderVersion =
    inst.loaderVersion ?? (inst.loader === 'vanilla' ? undefined : await latestLoaderVersion(inst.loader, inst.mcVersion));
  if (inst.loader !== 'vanilla' && !loaderVersion) {
    throw new Error(`Nie udało się ustalić wersji ${inst.loader} — uruchom instancję raz i spróbuj ponownie.`);
  }
  const gameDir = instanceGameDir(instanceId);
  const zip = new AdmZip();
  const zerdaFiles: ZerdaFile[] = [];
  const mrFiles: MrIndex['files'] = [];

  const dirs = PACK_DIRS.filter((d) => !d.opt || opts[d.opt]);
  let step = 0;
  for (const d of dirs) {
    progress(++step, dirs.length + 2, `Rozpoznaję ${d.dir}…`);
    await identifyContent(instanceId, d.kind).catch(() => undefined);
    const folder = path.join(gameDir, d.dir);
    if (!fs.existsSync(folder)) continue;
    const hashes = await installedHashes(instanceId, d.kind);
    const known = await modrinth.versionsByHash([...hashes.values()]).catch(() => ({}) as Record<string, ModFile>);

    for (const fileName of fs.readdirSync(folder)) {
      if (!d.ext.test(fileName)) continue;
      const full = path.join(folder, fileName);
      const sha1 = hashes.get(fileName);
      const v = sha1 ? known[sha1] : undefined;
      // Disabled files and files we can't link to (or whose link is another file of the version) are bundled.
      const linkable = v && v.url && v.sha1 === sha1 && !fileName.endsWith('.disabled');
      if (!linkable) {
        zip.addLocalFile(full, `overrides/${d.dir}`);
        continue;
      }
      const rel = `${d.dir}/${fileName}`;
      if (opts.format === 'zerda') {
        zerdaFiles.push({ path: rel, provider: 'modrinth', projectId: v.projectId, fileId: v.fileId });
      } else {
        mrFiles.push({
          path: rel,
          hashes: { sha1: sha1!, sha512: sha512File(full) },
          downloads: [v.url],
          fileSize: fs.statSync(full).size,
          ...(d.kind === 'mod' ? {} : { env: { client: 'required', server: 'unsupported' } })
        });
      }
    }
  }

  progress(++step, dirs.length + 2, 'Pakuję ustawienia i światy…');
  if (opts.config) {
    for (const dir of ['config', 'defaultconfigs', 'scripts', 'kubejs']) {
      const p = path.join(gameDir, dir);
      if (fs.existsSync(p)) zip.addLocalFolder(p, 'overrides/' + dir);
    }
  }
  if (opts.options) {
    for (const file of ['options.txt', 'optionsof.txt', 'optionsshaders.txt', 'servers.dat']) {
      const p = path.join(gameDir, file);
      if (fs.existsSync(p)) zip.addLocalFile(p, 'overrides');
    }
  }
  for (const world of opts.worlds) {
    const p = path.join(gameDir, 'saves', world);
    if (world && !world.includes('..') && fs.existsSync(p)) zip.addLocalFolder(p, `overrides/saves/${world}`);
  }

  if (opts.format === 'zerda') {
    const manifest: ZerdaManifest = {
      formatVersion: 1,
      generator: 'ZerdaLauncher',
      name: inst.name,
      mcVersion: inst.mcVersion,
      loader: inst.loader,
      loaderVersion,
      ramMb: inst.ramMb,
      files: zerdaFiles
    };
    zip.addFile(ZERDA_MANIFEST, Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));
  } else {
    const dependencies: Record<string, string> = { minecraft: inst.mcVersion };
    const key = MR_LOADER_KEY[inst.loader];
    if (key && loaderVersion) dependencies[key] = loaderVersion;
    const index = { formatVersion: 1, game: 'minecraft', versionId: '1.0.0', name: inst.name, files: mrFiles, dependencies };
    zip.addFile(MR_INDEX, Buffer.from(JSON.stringify(index, null, 2), 'utf8'));
  }
  progress(dirs.length + 2, dirs.length + 2, 'Zapisuję plik…');
  await zip.writeZipPromise(destPath);
}
