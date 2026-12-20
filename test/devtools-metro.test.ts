import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const load = createRequire(join(process.cwd(), 'src/devtools/metro.cjs'));
const metro = load('./metro.cjs');

test('setup-env connects once after RN initializes its hook and retains normal startup on marker mismatch', t => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'rnbox-devtools-'));
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }));
  function moduleFile(pkg: string, contents: string) {
    const dir = join(projectRoot, 'node_modules/@react-native', pkg);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'index.js'), contents);
    return join(dir, 'index.js');
  }
  moduleFile('metro-config', '');
  const path = moduleFile('metro-babel-transformer', 'exports.transform = args => args; exports.getCacheKey = () => "original";');
  const config = { projectRoot, transformer: { babelTransformerPath: path, arbitrary: true } };
  const enabled = metro.withDevTools(config, { projectRoot });
  assert.equal(config.transformer.babelTransformerPath, path);
  assert.equal(enabled.transformer.arbitrary, true);
  assert.equal(enabled.transformer.babelTransformerPath, load.resolve('./metro.cjs'));
  assert.equal(metro.withDevTools(enabled, { projectRoot }), enabled);
  assert.match(metro.getCacheKey({ projectRoot }), /^[a-f0-9]{64}$/);
  const transform = (file: string, src: string, dev = true) => metro.transform({
    filename: 'node_modules/react-native/' + file, src, options: { dev, projectRoot },
  }).src;
  const setup = transform('src/setup-env.js', 'start();');
  assert.equal(transform('src/setup-env.js', 'start();', false), 'start();');
  const warn = t.mock.method(console, 'warn', () => {});
  for (const missing of [false, true]) {
    const initialize = transform('Libraries/Core/setUpReactDevTools.js', missing ?
      'initialize();' : 'initialize(hookSettings, shouldStartProfilingNow, initialProfilingSettings);');
    const order: string[] = [];
    let request!: (json: string) => void;
    let reply: any;
    const context: any = {
      performance, hookSettings: null, shouldStartProfilingNow: false, initialProfilingSettings: null,
      initialize() {
        order.push('initialize');
        context.__REACT_DEVTOOLS_GLOBAL_HOOK__ = { onCommitFiberRoot() { order.push('commit'); } };
      },
      start() {
        runInNewContext(initialize, context);
        context.__REACT_DEVTOOLS_GLOBAL_HOOK__.onCommitFiberRoot(1, { current: { child: { tag: 5, type: 'View' } } });
      },
      require() {
        return { default: { RNBoxDevToolsBridge: {
          ready() { order.push('ready'); },
          reply(json: string) { reply = JSON.parse(json); },
        } } };
      },
      RN$registerCallableModule(name: string, factory: () => any) {
        order.push(name);
        request = factory().request;
      },
    };
    runInNewContext(setup, context);
    assert.deepEqual(order, ['initialize', 'commit', 'RNBoxDevTools', 'ready']);
    request(JSON.stringify({ id: 'a', timeoutMs: 1000, op: 'react' }));
    if (!missing) assert.equal(reply.result.commitSeq, 1);
    else {
      assert.equal(reply.code, 'UNSUPPORTED');
      assert.match(reply.reason, /marker/);
      request(JSON.stringify({ id: 'b', timeoutMs: 1000, op: 'beginAction', tag: 2, actionId: 'x', kind: 'press' }));
      assert.equal(reply.result.armed, false);
    }
  }
  assert.equal(warn.mock.callCount(), 1);
});
