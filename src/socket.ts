import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export function socketPath(home = process.env.RNBOX_HOME ?? join(homedir(), '.rnbox')) {
  const root = resolve(home);
  let dir = join(root, 'run');
  // macOS sockaddr_un.sun_path is 104 bytes, including the terminating NUL.
  if (Buffer.byteLength(join(dir, 'server.sock')) >= 104) {
    const key = createHash('sha256').update(root).digest('hex').slice(0, 32);
    dir = `/tmp/rnbox-${process.getuid!()}-${key}`;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o077)) {
    throw new Error('Expected a private directory with mode 0700 — ' + dir);
  }
  return join(dir, 'server.sock');
}
