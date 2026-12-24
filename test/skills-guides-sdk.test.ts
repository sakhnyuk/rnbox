import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { cli, environment } from './emb-cli-fixture.js';
import { temp } from './fixture.js';

test('installed guide examples type-check as external Node consumers without executing Markdown', async t => {
  const { root } = environment(t);
  const runner = temp(t);
  const modules = join(runner, 'node_modules');
  mkdirSync(modules);
  symlinkSync(resolve('.'), join(modules, 'rnbox'), 'dir');
  for (const name of ['@rnbox', '@types'])
    symlinkSync(resolve('node_modules', name), join(modules, name), 'dir');

  const files = [];
  for (const topic of ['e2e', 'performance', 'network']) {
    const markdown: string = (await cli(root, ['skills', topic])).result.markdown;
    const blocks = [...markdown.matchAll(/^```ts\n([\s\S]*?)\n```$/gm)];
    assert.equal(blocks.length, 1);
    const file = topic + '.mts';
    writeFileSync(join(runner, file), blocks[0]![1]!);
    files.push(file);
  }
  const check = spawnSync(process.execPath, [resolve('node_modules/typescript/bin/tsc'),
    '--noEmit', '--strict', '--module', 'NodeNext', '--target', 'ES2024', '--types', 'node', ...files],
    { cwd: runner, encoding: 'utf8', timeout: 60000 });
  assert.equal(check.status, 0, check.stdout + check.stderr);
});

test('the install topic describes the app dependency without patch commands', async t => {
  const { root } = environment(t);
  const markdown: string = (await cli(root, ['skills', 'install'])).result.markdown;
  for (const token of ['devDependencies', 'withRNBox', 'rnbox/metro', 'embedded verify', 'skills sessions'])
    assert(markdown.includes(token));
  assert.doesNotMatch(markdown, /embedded (plan|apply|remove|pair|policy|start)|--network-policy|--legacy/);
});
