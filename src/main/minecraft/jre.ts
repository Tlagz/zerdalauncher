import fs from 'fs';
import path from 'path';
import { getJson, downloadFile, mapLimit } from '../utils/http';
import { paths } from '../utils/paths';
import { getJavaInfo, findSystemJava } from '../utils/java';
import type { ProgressCallback } from './downloader';
import type { VersionData } from './manifest';
import type { AppSettings, Instance, JreStatus } from '../../shared/types';

const RUNTIME_MANIFEST =
  'https://launchermeta.mojang.com/v1/products/java-runtime/2ec0cc96c44e5a76b9c8b7c39df7210883d12871/all.json';

interface RuntimeEntry {
  manifest: { sha1: string; size: number; url: string };
  version: { name: string; released: string };
}
type RuntimeManifest = Record<string, Record<string, RuntimeEntry[]>>;

interface RuntimeFiles {
  files: Record<
    string,
    {
      type: 'directory' | 'file' | 'link';
      executable?: boolean;
      target?: string;
      downloads?: {
        raw: { url: string; sha1: string; size: number };
        lzma?: { url: string; sha1: string; size: number };
      };
    }
  >;
}

function platformKey(): string {
  if (process.platform === 'win32') {
    if (process.arch === 'arm64') return 'windows-arm64';
    if (process.arch === 'ia32') return 'windows-x86';
    return 'windows-x64';
  }
  if (process.platform === 'darwin') {
    return process.arch === 'arm64' ? 'mac-os-arm64' : 'mac-os';
  }
  if (process.platform === 'linux') {
    return process.arch === 'ia32' ? 'linux-i386' : 'linux';
  }
  throw new Error(`Nieobsługiwana platforma: ${process.platform}`);
}

function javaExePath(dir: string): string {
  return process.platform === 'win32'
    ? path.join(dir, 'bin', 'javaw.exe')
    : path.join(dir, 'bin', 'java');
}

/** Written once every file of a runtime is in place, so an interrupted download isn't mistaken for a working Java. */
const completeMarker = (dir: string) => path.join(dir, '.zerda-complete');

/** Known Mojang-provided runtime components, for the manual downloader in Settings. */
export const RUNTIME_COMPONENTS: Array<{ component: string; javaMajor: number; mcRange: string }> = [
  { component: 'jre-legacy', javaMajor: 8, mcRange: 'do 1.16.5' },
  { component: 'java-runtime-alpha', javaMajor: 16, mcRange: '1.17 – 1.17.1' },
  { component: 'java-runtime-beta', javaMajor: 17, mcRange: '1.18 – 1.18.2' },
  { component: 'java-runtime-gamma', javaMajor: 17, mcRange: '1.19 – 1.20.4' },
  { component: 'java-runtime-delta', javaMajor: 21, mcRange: '1.20.5 – 1.21.11' },
  { component: 'java-runtime-epsilon', javaMajor: 25, mcRange: '26.1+' }
];

/** Which Mojang runtimes are already downloaded for this platform. */
export function listJreStatus(): JreStatus[] {
  const pk = platformKey();
  return RUNTIME_COMPONENTS.map(({ component, javaMajor, mcRange }) => ({
    component,
    javaMajor,
    mcRange,
    installed: fs.existsSync(javaExePath(path.join(paths.runtimes, component, pk)))
  }));
}

/** Remove a downloaded Mojang runtime from disk. */
export function deleteJre(component: string): void {
  const pk = platformKey();
  fs.rmSync(path.join(paths.runtimes, component, pk), { recursive: true, force: true });
}

/**
 * Ensure the Mojang-provided Java runtime for the given component is installed,
 * returning the path to its java(w) executable. Components are e.g.
 * 'jre-legacy' (Java 8), 'java-runtime-gamma' (17), 'java-runtime-delta' (21).
 */
export async function ensureMojangJre(
  component: string,
  progress: ProgressCallback
): Promise<string> {
  const pk = platformKey();
  const installDir = path.join(paths.runtimes, component, pk);
  const javaExe = javaExePath(installDir);
  if (fs.existsSync(javaExe) && fs.existsSync(completeMarker(installDir))) return javaExe;

  try {
    await downloadRuntime(component, pk, installDir, progress);
  } catch (e) {
    // Installed by an older launcher version (no marker) and the check couldn't
    // reach Mojang: good enough if it starts.
    if (fs.existsSync(javaExe) && getJavaInfo(javaExe)) return javaExe;
    throw e;
  }
  if (!fs.existsSync(javaExe)) {
    throw new Error(`Pobranie runtime ${component} nie powiodło się (brak ${javaExe}).`);
  }
  fs.writeFileSync(completeMarker(installDir), new Date().toISOString());
  return javaExe;
}

/** Download every file of a runtime; files that are already there and intact are kept. */
async function downloadRuntime(component: string, pk: string, installDir: string, progress: ProgressCallback): Promise<void> {
  progress('java', 0, 1, `Pobieram środowisko Java (${component})`);
  const manifest = await getJson<RuntimeManifest>(RUNTIME_MANIFEST);
  const entries = manifest[pk]?.[component];
  if (!entries || entries.length === 0) {
    throw new Error(`Mojang nie udostępnia runtime "${component}" dla ${pk}.`);
  }
  const filesManifest = await getJson<RuntimeFiles>(entries[0].manifest.url);

  const fileEntries = Object.entries(filesManifest.files);
  const downloadable = fileEntries.filter(([, f]) => f.type === 'file' && f.downloads?.raw);

  // Create directories first
  for (const [rel, f] of fileEntries) {
    if (f.type === 'directory') fs.mkdirSync(path.join(installDir, rel), { recursive: true });
  }

  let done = 0;
  await mapLimit(downloadable, 8, async ([rel, f]) => {
    const dest = path.join(installDir, rel);
    await downloadFile(f.downloads!.raw.url, dest, f.downloads!.raw.sha1);
    if (f.executable && process.platform !== 'win32') {
      try {
        fs.chmodSync(dest, 0o755);
      } catch {
        /* ignore */
      }
    }
    progress('java', ++done, downloadable.length, `Java (${component})`);
  });

  // Symlinks (mac/linux). On Windows these generally don't appear.
  for (const [rel, f] of fileEntries) {
    if (f.type === 'link' && f.target) {
      const linkPath = path.join(installDir, rel);
      try {
        fs.mkdirSync(path.dirname(linkPath), { recursive: true });
        if (!fs.existsSync(linkPath)) fs.symlinkSync(f.target, linkPath);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Decide which Java executable to launch a version with.
 * Priority: explicit per-instance path → global settings path → system Java of
 * exactly the required version → auto-downloaded Mojang runtime → any newer
 * system Java (only when the download isn't possible).
 */
export async function resolveJava(
  instance: Pick<Instance, 'javaPath' | 'ramMb'>,
  versionData: VersionData,
  settings: AppSettings,
  progress: ProgressCallback
): Promise<string> {
  const requiredMajor = versionData.javaVersion?.majorVersion ?? 8;
  const component = versionData.javaVersion?.component ?? 'jre-legacy';

  // 1. Explicit overrides — trust the user but fail clearly if too old.
  const override = instance.javaPath?.trim() || settings.javaPath?.trim();
  if (override) {
    const info = getJavaInfo(override);
    if (!info) throw new Error(`Wskazana Java nie działa: ${override}`);
    const { major, is64 } = info;
    if (!is64 && instance.ramMb > 1500) {
      throw new Error('Wskazana Java jest 32-bitowa i nie obsłuży tyle pamięci. Wybierz 64-bitową albo wyczyść ścieżkę w ustawieniach.');
    }
    if (major < requiredMajor) {
      throw new Error(
        `Ta wersja wymaga Java ${requiredMajor}+, a wskazana ścieżka to Java ${major}. ` +
          `Wyczyść ścieżkę w ustawieniach, aby launcher pobrał właściwą Javę automatycznie.`
      );
    }
    return override;
  }

  // 2. The very same Java version installed in the system.
  const sys = findSystemJava(requiredMajor, true);
  if (sys) return sys;

  // 3. Auto-download the exact runtime Mojang ships for this version.
  try {
    return await ensureMojangJre(component, progress);
  } catch (err) {
    const newer = findSystemJava(requiredMajor);
    if (newer) return newer;
    throw new Error(
      `Ta wersja Minecraft wymaga Java ${requiredMajor}, której nie znaleziono w systemie, ` +
        `a automatyczne pobranie zawiodło: ${(err as Error).message}`
    );
  }
}
