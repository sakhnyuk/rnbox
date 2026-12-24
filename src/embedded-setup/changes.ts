import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

export class SetupError extends Error {
  constructor(readonly code: string, readonly hint: string, readonly file?: string) { super(code); }
}

export function check(ok: unknown, file?: string): asserts ok {
  if (!ok) throw new SetupError('SETUP_CONFLICT', 'Check the path, permissions and changes to the project skill. Preserve unrelated edits.', file);
}

export const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const skill = '.agents/skills/rnbox/SKILL.md';
export const sourceRoot = realpathSync(new URL('../../../', import.meta.url));
export const exists = (file: string) => lstatSync(file, { throwIfNoEntry: false });

export function inspectSkill(root: string, missing?: Set<string>) {
  check(realpathSync(root) === root && lstatSync(root).isDirectory());
  let parent = root;
  for (const name of skill.split('/').slice(0, -1)) {
    parent = join(parent, name);
    const dir = exists(parent);
    if (!dir) missing?.add(parent.slice(root.length + 1));
    else check(dir.isDirectory() && realpathSync(parent) === parent, skill);
  }
  const file = join(root, skill);
  const stat = exists(file);
  if (!stat) return null;
  check(stat.isFile() && stat.nlink === 1 && stat.size <= 4 * 1024 * 1024 &&
    stat.uid === process.getuid!() && realpathSync(file) === file, skill);
  const bytes = readFileSync(file);
  const text = bytes.toString('utf8');
  check(Buffer.from(text).equals(bytes), skill);
  return { text, mode: stat.mode & 0o777 };
}
