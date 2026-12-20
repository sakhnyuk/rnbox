import {
  closeSync, constants, existsSync, fstatSync, openSync, readFileSync, realpathSync, writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { json } from './contract.mjs';
import { check } from './sessions.mjs';

export function disposable(path, root, profile) {
  check(realpathSync(path) === root && !existsSync(join(root, '.git')), 'NOT_DISPOSABLE');
  const marker = json(join(root, '.playground-generated.json'));
  check(marker.schemaVersion === 1 && marker.disposable === true && marker.root === root &&
    marker.profile === profile && json(join(root, 'package.json')).name === 'native-playground', 'NOT_DISPOSABLE');
  return revision(join(root, 'src', 'Revision.tsx'));
}

export function revision(file) {
  check(realpathSync(file) === file, 'UNSAFE_REVISION');
  return async observe => {
    const open = () => openSync(file, constants.O_RDWR | constants.O_NOFOLLOW);
    let fd = open();
    try {
      const info = fstatSync(fd);
      check(info.isFile() && info.nlink === 1 && info.size < 65536, 'UNSAFE_REVISION');
      const initial = readFileSync(fd);
      const offset = initial.indexOf('v1');
      check(offset >= 0 && offset === initial.lastIndexOf('v1'), 'INVALID_REVISION');
      const updated = Buffer.from(initial);
      updated.write('v2', offset);
      // Replace one byte in the same inode. Restore on SDK failure and cancellation.
      check(writeSync(fd, Buffer.from('2'), 0, 1, offset + 1) === 1, 'WRITE_REVISION');
      // Metro may receive the file event only after the writer closes.
      closeSync(fd);
      fd = undefined;
      try {
        await observe();
      } finally {
        fd = open();
        const current = fstatSync(fd);
        check(current.dev === info.dev && current.ino === info.ino && current.nlink === 1 &&
          current.size === updated.length && readFileSync(fd).equals(updated), 'CONCURRENT_REVISION_EDIT');
        check(writeSync(fd, Buffer.from('1'), 0, 1, offset + 1) === 1 &&
          readFileSync(file).equals(initial), 'RESTORE_REVISION');
      }
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  };
}
