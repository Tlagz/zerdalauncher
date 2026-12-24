import path from 'path';
import fs from 'fs';
import AdmZip from 'adm-zip';
import {
  VersionData,
  Library,
  fetchVersionData,
  evaluateRules,
  nativesClassifier,
  libraryArtifactPath
} from './manifest';
import { downloadFile, mapLimit } from '../utils/http';
import { paths, instanceGameDir } from '../utils/paths';
import { writeFileAtomic } from '../utils/store';

export type ProgressCallback = (phase: string, current: number, total: number, msg?: string) => void;

const RESOURCES_BASE = 'https://resources.download.minecraft.net';

export interface PreparedVersion {
  data: VersionData;
  clientJar: string;
  nativesDir: string;
  classpath: string[];
  assetIndexId: string;
  /** Where pre-1.7.10 versions look for their sounds and language files. */
  gameAssetsDir: string;
  /** Extra JVM argument with the patched log4j configuration (see prepareLogging). */
  loggingArg?: string;
}

export async function prepareVersion(
  versionId: string,
  instanceId: string,
  progress: ProgressCallback
): Promise<PreparedVersion> {
  progress('manifest', 0, 1, `Pobieram manifest dla ${versionId}`);
  let data = await fetchVersionData(versionId);

  // Resolve version inheritance (Fabric/Forge inherit from vanilla)
  if (data.inheritsFrom) {
    const parent = await fetchVersionData(data.inheritsFrom);
    data = mergeVersionData(parent, data);
  }

  progress('client', 0, 1, 'Pobieram client.jar');
  const clientJarDir = path.join(paths.versions, data.id);
  const clientJar = path.join(clientJarDir, `${data.id}.jar`);
  if (data.downloads?.client) {
    await downloadFile(data.downloads.client.url, clientJar, data.downloads.client.sha1);
  }

  const libs = data.libraries.filter((l) => evaluateRules(l.rules));
  const classpath: string[] = [];
  const seenClasspathEntries = new Set<string>();
  const nativesDir = path.join(paths.natives, instanceId);
  fs.mkdirSync(nativesDir, { recursive: true });

  progress('libraries', 0, libs.length, 'Pobieram biblioteki');
  const libEntries: string[][] = [];
  let libsDone = 0;
  await mapLimit(libs, 8, async (lib, i) => {
    libEntries[i] = await downloadLibrary(lib, nativesDir);
    progress('libraries', ++libsDone, libs.length, lib.name);
  });
  for (const cpEntries of libEntries) {
    // A loader's own libraries commonly re-declare ones vanilla already ships
    // (e.g. commons-lang3) — a duplicate classpath entry crashes NeoForge's/
    // Forge's BootstrapLauncher (union filesystem built from a map, no dupe keys).
    for (const entry of cpEntries) {
      if (seenClasspathEntries.has(entry)) continue;
      seenClasspathEntries.add(entry);
      classpath.push(entry);
    }
  }
  classpath.push(clientJar);

  // Assets
  progress('assets-index', 0, 1, 'Pobieram indeks zasobów');
  const assetIndexPath = path.join(paths.assets, 'indexes', `${data.assetIndex.id}.json`);
  await downloadFile(data.assetIndex.url, assetIndexPath, data.assetIndex.sha1);
  const assetIndex = JSON.parse(fs.readFileSync(assetIndexPath, 'utf8')) as AssetIndex;
  await downloadAssets(data.assetIndex, assetIndex, progress);

  return {
    data,
    clientJar,
    nativesDir,
    classpath,
    assetIndexId: data.assetIndex.id,
    gameAssetsDir: linkLegacyAssets(assetIndex, data.assetIndex.id, instanceId),
    loggingArg: await prepareLogging(data)
  };
}

interface AssetIndex {
  objects: Record<string, { hash: string; size: number }>;
  /** 1.6 – 1.7.2: files under their real names in assets/virtual/<index>. */
  virtual?: boolean;
  /** Up to 1.5.2: files under their real names in the game folder's resources/. */
  map_to_resources?: boolean;
}

const objectPath = (hash: string) => path.join(paths.assets, 'objects', hash.substring(0, 2), hash);

/**
 * Download missing assets. Reading and hashing thousands of files takes long,
 * so once an index was fully verified later launches only compare file sizes.
 */
async function downloadAssets(index: { id: string; sha1: string }, assets: AssetIndex, progress: ProgressCallback): Promise<void> {
  const marker = path.join(paths.assets, 'indexes', `${index.id}.verified`);
  let verified = false;
  try {
    verified = fs.readFileSync(marker, 'utf8') === index.sha1;
  } catch {
    /* not verified yet */
  }
  // Several names often share one file.
  const objects = [...new Map(Object.values(assets.objects).map((o) => [o.hash, o])).values()];
  const sizeOk = (o: { hash: string; size: number }) => {
    try {
      return fs.statSync(objectPath(o.hash)).size === o.size;
    } catch {
      return false;
    }
  };
  const todo = verified ? objects.filter((o) => !sizeOk(o)) : objects;
  progress('assets', objects.length - todo.length, objects.length, 'Pobieram zasoby');
  let done = objects.length - todo.length;
  await mapLimit(todo, 16, async (o) => {
    await downloadFile(`${RESOURCES_BASE}/${o.hash.substring(0, 2)}/${o.hash}`, objectPath(o.hash), o.hash);
    if (++done % 16 === 0 || done === objects.length) progress('assets', done, objects.length);
  });
  if (!verified) writeFileAtomic(marker, index.sha1);
}

/** Old versions read assets by name, not by hash; without these copies they run silent. */
function linkLegacyAssets(assets: AssetIndex, indexId: string, instanceId: string): string {
  const dir = assets.map_to_resources
    ? path.join(instanceGameDir(instanceId), 'resources')
    : assets.virtual
      ? path.join(paths.assets, 'virtual', indexId)
      : null;
  if (!dir) return paths.assets;
  for (const [name, o] of Object.entries(assets.objects)) {
    const dest = path.resolve(dir, name);
    if (!dest.startsWith(path.resolve(dir) + path.sep)) continue;
    if (fs.existsSync(dest) && fs.statSync(dest).size === o.size) continue;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(objectPath(o.hash), dest);
  }
  return dir;
}

/**
 * Minecraft 1.7 – 1.18 ships a log4j that runs code hidden in chat messages
 * (Log4Shell). Mojang's fix is a logging configuration passed by the launcher.
 * Its console output is XML, so that part is swapped for the plain format used
 * in the log file: the console and the crash analyzer read plain lines.
 */
async function prepareLogging(data: VersionData): Promise<string | undefined> {
  const client = data.logging?.client;
  if (!client || !/^client-1\.(7|12)\.xml$/.test(client.file.id)) return undefined;
  const original = path.join(paths.assets, 'log_configs', client.file.id);
  await downloadFile(client.file.url, original, client.file.sha1);
  const xml = fs.readFileSync(original, 'utf8');
  const layout = xml.match(/<PatternLayout pattern="[^"]*"\s*\/>/)?.[0];
  if (!layout) return undefined;
  const plain = path.join(paths.assets, 'log_configs', client.file.id.replace('.xml', '-plain.xml'));
  // UTF-8, because older Java writes Polish letters in the Windows code page otherwise.
  const console = layout.replace('<PatternLayout ', '<PatternLayout charset="UTF-8" ');
  const content = xml.replace(/<(Legacy)?XMLLayout\s*\/>/, () => console);
  if (!fs.existsSync(plain) || fs.readFileSync(plain, 'utf8') !== content) writeFileAtomic(plain, content);
  return client.argument.replace('${path}', () => plain);
}

async function downloadLibrary(lib: Library, nativesDir: string): Promise<string[]> {
  const entries: string[] = [];
  if (lib.downloads?.artifact) {
    const relPath = lib.downloads.artifact.path ?? libraryArtifactPath(lib.name);
    const dest = path.join(paths.libraries, relPath);
    await downloadFile(lib.downloads.artifact.url, dest, lib.downloads.artifact.sha1);
    entries.push(dest);
  } else if (!lib.natives) {
    // Maven-style library (Fabric/Forge) with no explicit downloads.
    // Natives-only libraries (lib.natives set) have no main jar — skip here,
    // they are handled by the classifiers block below.
    const relPath = libraryArtifactPath(lib.name);
    const dest = path.join(paths.libraries, relPath);
    if (!fs.existsSync(dest)) {
      const base = (lib.url ?? 'https://libraries.minecraft.net/').replace(/\/$/, '/');
      const bases = [base, 'https://repo1.maven.org/maven2/', 'https://maven.minecraftforge.net/'];
      let ok = false;
      for (const b of bases) {
        try {
          await downloadFile(b + relPath, dest);
          ok = true;
          break;
        } catch {
          /* try next repo */
        }
      }
      if (!ok) throw new Error(`Nie udało się pobrać biblioteki ${lib.name} z żadnego repozytorium.`);
    }
    entries.push(dest);
  }

  // Natives (legacy via classifiers)
  const classifier = nativesClassifier();
  if (lib.natives && classifier) {
    const key = (lib.natives[process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'osx' : 'linux'] ?? '').replace('${arch}', process.arch === 'x64' ? '64' : '32');
    const cls = lib.downloads?.classifiers?.[key];
    if (cls) {
      const relPath = cls.path ?? libraryArtifactPath(lib.name + ':' + key);
      const dest = path.join(paths.libraries, relPath);
      await downloadFile(cls.url, dest, cls.sha1);
      extractNatives(dest, nativesDir, lib.extract?.exclude);
    }
  }

  return entries;
}

function extractNatives(jarPath: string, dest: string, exclude?: string[]): void {
  const zip = new AdmZip(jarPath);
  for (const entry of zip.getEntries()) {
    if (entry.isDirectory) continue;
    const name = entry.entryName;
    if (exclude?.some((p) => name.startsWith(p))) continue;
    if (!/\.(dll|so|dylib|jnilib)$/i.test(name)) continue;
    const outFile = path.join(dest, path.basename(name));
    fs.writeFileSync(outFile, entry.getData());
  }
}

function mergeVersionData(parent: VersionData, child: VersionData): VersionData {
  return {
    ...parent,
    ...child,
    libraries: [...(child.libraries ?? []), ...(parent.libraries ?? [])],
    arguments: mergeArgs(parent.arguments, child.arguments),
    mainClass: child.mainClass ?? parent.mainClass,
    assetIndex: child.assetIndex ?? parent.assetIndex,
    // Forge has its own logging setup and says so with an empty object.
    logging: child.logging ?? parent.logging,
    downloads: child.downloads ?? parent.downloads,
    assets: child.assets ?? parent.assets
  };
}

function mergeArgs(parent?: VersionData['arguments'], child?: VersionData['arguments']) {
  if (!parent && !child) return undefined;
  return {
    game: [...(parent?.game ?? []), ...(child?.game ?? [])],
    jvm: [...(parent?.jvm ?? []), ...(child?.jvm ?? [])]
  };
}
