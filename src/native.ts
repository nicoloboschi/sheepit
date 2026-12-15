/**
 * macOS helpers in `native/*.swift`, compiled on first use with `swiftc`
 * (Xcode command line tools) into the config dir, keyed on the source's hash.
 * No swiftc → null, and the caller does without.
 */
import { execFile } from 'child_process';
import { createHash } from 'crypto';
import { existsSync, readFileSync, renameSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { configDir } from './paths.js';

const builds = new Map<string, Promise<string | null>>();

export function nativeHelper(name: string): Promise<string | null> {
  let p = builds.get(name);
  if (!p) builds.set(name, p = build(name));
  return p;
}

function build(name: string): Promise<string | null> {
  const source = join(dirname(fileURLToPath(import.meta.url)), '..', 'native', `${name}.swift`);
  if (process.platform !== 'darwin' || !existsSync(source)) return Promise.resolve(null);
  const hash = createHash('sha1').update(readFileSync(source)).digest('hex').slice(0, 10);
  const bin = join(configDir(), `${name}-${hash}`);
  if (existsSync(bin)) return Promise.resolve(bin);
  // Built beside, then renamed: a server killed mid-build leaves no half binary.
  const tmp = `${bin}.${process.pid}.tmp`;
  return new Promise(resolve => execFile('swiftc', ['-O', source, '-o', tmp], err => {
    if (err) { console.warn(`[native] ${name}: swiftc failed (${err.message.split('\n')[0]})`); resolve(null); return; }
    renameSync(tmp, bin);
    resolve(bin);
  }));
}
