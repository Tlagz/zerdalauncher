import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';

export interface JavaInfo {
  /** Major version: 8, 17, 21, … */
  major: number;
  /** A 32-bit Java can't use more than ~1.5 GB of memory. */
  is64: boolean;
}

const VENDORS = ['Java', 'Eclipse Adoptium', 'Microsoft', 'Zulu', 'Amazon Corretto', 'BellSoft'];

/** Results of `java -version` by path, valid as long as the file is unchanged. */
const infoCache = new Map<string, { mtime: number; info: JavaInfo | null }>();

/** Version and bitness of a Java executable, or null if it cannot be run. */
export function getJavaInfo(exe: string): JavaInfo | null {
  let mtime = 0;
  try {
    mtime = fs.statSync(exe).mtimeMs;
  } catch {
    if (path.isAbsolute(exe)) return null;
  }
  const hit = infoCache.get(exe);
  if (hit && mtime && hit.mtime === mtime) return hit.info;
  const info = probe(exe);
  if (info) infoCache.set(exe, { mtime, info });
  return info;
}

function probe(exe: string): JavaInfo | null {
  try {
    const result = spawnSync(exe, ['-version'], { encoding: 'utf8', timeout: 15_000, windowsHide: true });
    const out = `${result.stderr ?? ''}${result.stdout ?? ''}`;
    // Matches: version "1.8.0_381"  |  version "17.0.9"  |  version "21"
    const m = out.match(/version "(\d+)(?:\.(\d+))?[^"]*"/);
    if (!m) return null;
    const first = parseInt(m[1], 10);
    // Legacy scheme "1.8" -> major 8; modern "17" -> 17
    const major = first === 1 && m[2] ? parseInt(m[2], 10) : first;
    return { major, is64: /64-bit/i.test(out) };
  } catch {
    return null;
  }
}

/** Every javaw.exe in JAVA_HOME and the usual install folders. */
function installedJavas(): string[] {
  const out: string[] = [];
  if (process.env.JAVA_HOME) out.push(path.join(process.env.JAVA_HOME, 'bin', 'javaw.exe'));
  const roots = [
    process.env['ProgramFiles'] || 'C:\\Program Files',
    process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
  ];
  for (const root of roots) {
    for (const vendor of VENDORS) {
      const dir = path.join(root, vendor);
      try {
        for (const sub of fs.readdirSync(dir)) out.push(path.join(dir, sub, 'bin', 'javaw.exe'));
      } catch {
        /* vendor not installed */
      }
    }
  }
  const seen = new Set<string>();
  return out.filter((exe) => {
    const key = exe.toLowerCase();
    if (seen.has(key) || !fs.existsSync(exe)) return false;
    seen.add(key);
    return true;
  });
}

export function detectJava(customPath?: string): string | null {
  const candidates = [...(customPath ? [customPath] : []), ...installedJavas(), 'javaw.exe', 'java.exe'];
  return candidates.find((c) => getJavaInfo(c) !== null) ?? null;
}

/**
 * Find a 64-bit system Java for a Minecraft version. With `exact`, only the
 * very version Mojang recommends (mods often break on newer ones); otherwise
 * the closest newer one. Java 8-era games (≤ 1.16, LaunchWrapper) crash on
 * newer JVMs, so for those only Java 8 will do.
 */
export function findSystemJava(requiredMajor: number, exact = false): string | null {
  const ok = installedJavas()
    .map((exe) => ({ exe, info: getJavaInfo(exe) }))
    .filter((j): j is { exe: string; info: JavaInfo } => !!j.info?.is64)
    .filter((j) => (exact || requiredMajor <= 8 ? j.info.major === requiredMajor : j.info.major >= requiredMajor))
    .sort((a, b) => a.info.major - b.info.major);
  return ok[0]?.exe ?? null;
}
