import { createHash } from 'node:crypto';
import { closeSync, cpSync, lstatSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';

export function digest(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

export function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
}

export function inside(root: string, path: string) {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
}

// Keep published npm build/ directories (including the CLI itself).
export function source(path: string) {
  // CocoaPods populates this directory from the pinned react-native-skia-apple-* packages.
  return !/^@shopify\/react-native-skia\/libs(\/|$)/.test(path) &&
    !/(^|\/)(\.git|\.gradle|\.cxx|\.kotlin|\.cache|\.DS_Store|xcuserdata|DerivedData|Pods|local\.properties|\.xcode\.env\.local|\.idea)(\/|$)/.test(path) &&
    !/(^|\/)(android|ios|ReactAndroid|@react-native\/gradle-plugin)(\/[^/]+)?\/build(\/|$)/.test(path) &&
    !/^(build|app\/build|[^/]+\.xcworkspace)(\/|$)/.test(path);
}

function safeLink(root: string, path: string) {
  const target = readlinkSync(path);
  if (isAbsolute(target) || !inside(root, resolve(path, '..', target)) || !inside(realpathSync.native(root), realpathSync.native(path))) {
    throw new Error('Symlink outside the build tree — ' + path);
  }
  return target;
}

export function copySources(from: string, to: string, include = source) {
  cpSync(from, to, {
    recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false,
    filter(path) {
      if (!include(relative(from, path))) return false;
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) safeLink(from, path);
      else if (!stat.isFile() && !stat.isDirectory()) throw new Error('Invalid file type for ' + path);
      return true;
    },
  });
}

export function tree(root: string, filter: (path: string) => boolean = () => true) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(256 * 1024);
  let bytes = 0;
  function visit(path: string) {
    const name = relative(root, path);
    if (!filter(name)) return;
    const stat = lstatSync(path);
    hash.update(JSON.stringify([name, stat.mode]));
    if (stat.isDirectory()) {
      for (const entry of readdirSync(path).sort()) visit(join(path, entry));
    } else if (stat.isSymbolicLink() && name) {
      hash.update(JSON.stringify(safeLink(root, path)));
    } else if (stat.isFile()) {
      bytes += stat.size;
      hash.update(String(stat.size) + ':');
      if (stat.size < buffer.length) hash.update(readFileSync(path));
      else {
        const fd = openSync(path, 'r');
        try {
          let n;
          while ((n = readSync(fd, buffer))) hash.update(buffer.subarray(0, n));
        } finally { closeSync(fd); }
      }
    } else throw new Error('Corrupt file ' + basename(path));
  }
  visit(root);
  return { sha256: hash.digest('hex'), bytes };
}
