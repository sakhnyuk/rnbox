const key = 'rnbox.owner';
const document = 'rnbox.document';
const temporary = 'rnbox.temporary';

function check(condition, message) {
  if (!condition) throw new Error(message);
}

export async function probe(storage, role) {
  check(role === 'A' || role === 'B', 'unknown role');
  const privateKey = `rnbox.private.${role}`;
  // Observe the previous runtime before writing, including any keys from a neighbor.
  const first = await storage.getItem(key);
  const keys = await storage.getAllKeys();
  if (first === null) {
    check(keys.length === 0, 'unexpected keys on first read');
    await storage.setItem(key, role);
    await storage.multiSet([
      [document, JSON.stringify({owner: role, nested: {keep: true, items: [1, 2]}})],
      [privateKey, role],
      [temporary, 'remove'],
    ]);
    await storage.mergeItem(document, JSON.stringify({nested: {items: [3]}}));
    await Promise.all([
      storage.multiMerge([[document, JSON.stringify({left: role})]]),
      storage.mergeItem(document, JSON.stringify({right: role})),
    ]);
    await storage.multiRemove([temporary]);
  } else {
    check(first === role, 'wrong owner on first read');
  }

  const allKeys = await storage.getAllKeys();
  const expected = [key, document, privateKey];
  check(allKeys.length === expected.length && expected.every(k => allKeys.includes(k)), 'wrong keys');
  const values = await storage.multiGet([...expected, temporary]);
  const [[, owner], [, raw], [, marker], [, removed]] = values;
  check(owner === role && marker === role && removed === null, 'wrong multiGet result');
  const data = JSON.parse(raw);
  check(data.owner === role && data.left === role && data.right === role, 'lost merge');
  check(data.nested.keep && JSON.stringify(data.nested.items) === '[3]', 'wrong nested merge');
  if (first === null) return `${role} fresh`;

  if (role === 'A') {
    await storage.clear();
    check((await storage.getAllKeys()).length === 0 && (await storage.getItem(key)) === null, 'clear failed');
    // Leave a nonempty store so reuse after destroy distinguishes cleanup from clear.
    await storage.setItem(key, 'destroy-me');
    check((await storage.getItem(key)) === 'destroy-me', 'missing destroy marker');
    return 'A restored and cleared';
  }
  return 'B restored';
}
