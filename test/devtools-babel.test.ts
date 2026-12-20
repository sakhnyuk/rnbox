import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const load = createRequire(join(process.cwd(), 'src/devtools/metro.cjs'));
const babel = load('@babel/core');

function transform(code: string, file = 'App.tsx') {
  return babel.transformSync(code, {
    filename: join(process.cwd(), file), configFile: false, babelrc: false,
    plugins: [[load('./babel.cjs'), { projectRoot: process.cwd() }], load('@babel/plugin-transform-react-jsx')],
  }).code as string;
}

test('JSX coordinates move on refresh, nested elements and fragments retain identity', () => {
  const code = 'const App = () => <>\n  <View icon={<Icon />}><Text /></View></>; App();';
  for (const delta of [0, 1, 0]) {
    const marked: unknown[] = [];
    const elements: unknown[] = [];
    const result = runInNewContext(transform('\n'.repeat(delta) + code), {
      View: 'View', Text: 'Text', Icon: 'Icon',
      React: {
        Fragment: 'Fragment',
        createElement(type: string) {
          const value = Object.freeze({ type, props: Object.freeze({}) });
          elements.push(value);
          return value;
        },
      },
      __RNBoxDevTools: {
        source(value: unknown, ...position: unknown[]) {
          assert.equal(value, elements[marked.length]);
          marked.push(position);
          return value;
        },
      },
    });
    assert.equal(result, elements.at(-1));
    assert.deepEqual(marked, [
      ['App.tsx', 2 + delta, 15], ['App.tsx', 2 + delta, 25],
      ['App.tsx', 2 + delta, 3], ['App.tsx', 1 + delta, 19],
    ]);
  }
});

test('only mark direct React hook imports, skip dependencies and other roots', () => {
  const code = `import { useState as state } from 'react';
    const [value, setValue] = state(1);
    function other(state) { const [local] = state(0); }`;
  assert.equal(transform(code).match(/__RNBoxDevTools.hook/g)?.length, 1);
  for (const name of ['node_modules/lib/component.js', '../other/component.js']) {
    assert.doesNotMatch(transform(code + '; <View />', name), /__RNBoxDevTools/);
  }
});

test('reinstall keeps the original DevTools callback, receiver and return value', () => {
  const calls: unknown[] = [];
  const hook = { onCommitFiberRoot(...args: unknown[]) { calls.push([this, args]); return 42; } };
  const runtime: any = { __REACT_DEVTOOLS_GLOBAL_HOOK__: hook };
  const install = load('./runtime.cjs');
  install(runtime, load('./fiber.cjs'), load('./recorder.cjs'), load('./events.cjs'));
  runtime.__RNBoxDevTools.observe();
  const installed = hook.onCommitFiberRoot;
  install(runtime, load('./fiber.cjs'), load('./recorder.cjs'), load('./events.cjs'));
  runtime.__RNBoxDevTools.observe();
  assert.equal(hook.onCommitFiberRoot, installed);
  const root = { current: {} };
  assert.equal(hook.onCommitFiberRoot(2, root), 42);
  assert.deepEqual(calls, [[hook, [2, root]]]);
});

test('RN instrumentation observes only guarded click and TextInput callback sites', () => {
  function handlers(filename: string, code: string) {
    return babel.transformSync(code, { filename, configFile: false, babelrc: false,
      plugins: [load('./babel.cjs').handlers] }).code as string;
  }
  const press = handlers('Pressability.js', `const props = {
    onClick: event => { if (onPress && !disabled) onPress(event); },
    onResponderRelease: event => onPress(event)
  };`);
  assert.equal(press.match(/__RNBoxDevTools.call/g)?.length, 1);
  const fill = handlers('TextInput.js', `const _onChange = event => {
    props.onChange && props.onChange(event);
    props.onChangeText && props.onChangeText(currentText);
  };`);
  assert.equal(fill.match(/__RNBoxDevTools.call/g)?.length, 2);
});

test('direct setter and fetch calls capture an async action, shadowing stays untouched', () => {
  const code = transform(`import {useState} from 'react';
    const [value, setValue] = useState(false);
    async function load() { await fetch('/path'); setValue(true); }
    function other(fetch, setValue) { fetch(); setValue(false); }`);
  assert.equal(code.match(/__RNBoxDevTools.site/g)?.length, 2);
  assert.equal(code.match(/__RNBoxDevTools.enter/g)?.length, 1);
  assert.equal(code.match(/__RNBoxDevTools.leave/g)?.length, 1);
});

test('anonymous state and reducer hooks never acquire synthetic public labels', () => {
  const code = transform(`import { useState, useReducer } from 'react';
    const [, setPin] = useState(314159);
    const [, dispatch] = useReducer(x => x, 1234);`);
  assert.equal(code.match(/__RNBoxDevTools.hook/g)?.length, 2);
  assert.doesNotMatch(code, /"(useState|useReducer)"/);
});
