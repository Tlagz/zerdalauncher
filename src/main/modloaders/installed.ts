import fs from 'fs';
import path from 'path';

/**
 * Does a version folder name contain exactly this version? "21.1.1" must not
 * match "neoforge-21.1.10", nor "1.20" match "1.20.1-forge-…".
 */
export function hasVersion(name: string, version: string): boolean {
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\d.])${escaped}(?!\\.?\\d)`).test(name);
}

/** Copy a folder tree, keeping files that already exist at the destination with the same size. */
export function copyMissing(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyMissing(s, d);
    else if (!fs.existsSync(d) || fs.statSync(d).size !== fs.statSync(s).size) fs.copyFileSync(s, d);
  }
}
