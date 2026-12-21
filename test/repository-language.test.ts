import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

// Catch the previous language regression without restricting UTF-8 test data to ASCII.
test('tracked text contains no Cyrillic in code, diagnostics or documentation', t => {
  if (!existsSync('.git')) return t.skip('Requires a Git checkout');
  const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' });
  const matches: string[] = [];
  for (const path of files.split('\0')) {
    if (!path) continue;
    const bytes = readFileSync(path);
    if (bytes.includes(0)) continue;
    const lines = bytes.toString('utf8').split('\n');
    for (const [index, line] of lines.entries()) {
      if (/\p{Script=Cyrillic}/u.test(line)) matches.push(path + ':' + (index + 1));
    }
  }
  assert.deepEqual(matches, [], 'Use English in repository files. Check ' + matches.join(', '));
});
