'use strict';

const { createRequire } = require('node:module');
const { join } = require('node:path');
const { existsSync, readFileSync, realpathSync } = require('node:fs');
const { createHash } = require('node:crypto');

// Metro loads transformers by path in a separate worker. Resolve the same
// transformer that @react-native/metro-config selected, including nested installs.
const paths = new Map();
function transformer(projectRoot) {
  if (paths.has(projectRoot)) return paths.get(projectRoot);
  const app = createRequire(join(projectRoot, 'package.json'));
  const path = existsSync(join(projectRoot, 'package.json')) && app('./package.json').main === 'expo-router/entry'
    ? createRequire(app.resolve('expo/metro-config')).resolve('@expo/metro-config/babel-transformer')
    : createRequire(app.resolve('@react-native/metro-config')).resolve('@react-native/metro-babel-transformer');
  paths.set(projectRoot, path);
  return path;
}

function withDevTools(config, { projectRoot }, worker) {
  const original = config.transformer?.babelTransformerPath;
  if (original === worker) return config;
  let supported = false;
  try { supported = !!original && realpathSync(original) === transformer(projectRoot); } catch {}
  if (!supported) {
    console.warn('RNBox DevTools unavailable for a custom Metro transformer');
    return config;
  }
  return { ...config, transformer: { ...config.transformer, babelTransformerPath: worker } };
}

function transformerAPI(worker) {
  const files = ['metro', 'babel', 'runtime', 'diagnostics', 'fiber', 'recorder', 'events'];
  return {
    withDevTools(config, options) {
      return withDevTools(config, options, worker);
    },
    getCacheKey(options) {
      const original = transformer(options.projectRoot);
      const hash = createHash('sha256').update(original).update(require(original).getCacheKey(options));
      for (const file of files) hash.update(readFileSync(join(__dirname, file + '.cjs')));
      return hash.digest('hex');
    },
    transform: args => transform(args),
  };
}
Object.assign(exports, transformerAPI(__filename));

exports.embedded = (args, upstream, path) => transform(args, upstream, path);

function transform(args, upstream, path) {
  const { projectRoot, dev } = args.options;
  const original = upstream ?? require(transformer(projectRoot));
  if (!dev) return original.transform(args);
  const filename = path ?? args.filename;
  let src = args.src;
  if (filename.endsWith('/react-native/Libraries/Core/setUpReactDevTools.js')) {
    // Run immediately after RN installs its hook, prior to renderer injection.
    const marker = 'initialize(hookSettings, shouldStartProfilingNow, initialProfilingSettings);';
    if (src.split(marker).length !== 2) {
      console.warn('RNBox DevTools unavailable: unexpected React DevTools initialization');
      return original.transform(args);
    }
    return original.transform({ ...args, src: src.replace(marker, marker + '\nglobalThis.__RNBoxDevTools?.observe();') });
  }
  if (filename.endsWith('/react-native/src/setup-env.js')) {
    const factory = name => require('./' + name + '.cjs');
    const prefix = '(' + factory('diagnostics') + ')(globalThis,null);\n';
    const setup = '(' + factory('runtime') + ')(globalThis,' + factory('fiber') + ',' + factory('recorder') +
      ',' + factory('events') + ',null);\n';
    const connect = "\nglobalThis.__RNBoxDevTools?.connect(require('../Libraries/BatchedBridge/NativeModules').default.RNBoxDevToolsBridge,null);\n";
    return original.transform({ ...args, src: prefix + setup + src + connect });
  }
  // RN installs React Refresh after DevTools. Accept its one known wrapper
  // only if our observer was still present immediately before injection.
  if (upstream && filename.endsWith('/react-native/Libraries/Core/setUpReactRefresh.js')) {
    const inject = 'ReactRefreshRuntime.injectIntoGlobalHook(global);';
    if (src.split(inject).length === 2) {
      src = src.replace(inject, 'const prior = globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__?.onCommitFiberRoot;\n' +
        inject + '\nglobalThis.__RNBoxDevTools?.refreshInstalled(prior);');
      args = { ...args, src };
    }
  }
  // Observe actual injection (also queued updates after enable), not the
  // update-done marker, which Metro sends even after compilation failed.
  const diag = 'globalThis.__RNBoxDiagnostics';
  function patch(marker, replacement) {
    const patched = src.split(marker).length === 2 ? src.replace(marker, replacement)
      : src + '\n' + diag + '?.incomplete();';
    return original.transform({ ...args, src: patched });
  }
  if (filename.endsWith('/react-native/Libraries/promiseRejectionTrackingOptions.js')) {
    const report = src.match(/ExceptionsManager\.handleException\([\s\S]*?false \/\* isFatal \*\/,\s*\);/)?.[0];
    if (report) return patch(report, `
      ${diag}?.beginRejection(rejection);
      try { ${report} } finally { ${diag}?.endRejection(); }`);
  }
  if (filename.endsWith('/react-native/Libraries/Core/ReactFiberErrorDialog.js')) {
    const marker = 'showErrorDialog({componentStack, error: errorValue}: CapturedError): boolean {';
    return patch(marker, marker + '\n    ' + diag + '?.boundary(arguments[0].errorBoundary);');
  }
  if (filename.endsWith('/react-native/Libraries/Core/ExceptionsManager.js')) {
    return patch('    console.error(e);', `
      ${diag}?.report(data, e);
      try { console.error(e); } finally { ${diag}?.reported(); }`);
  }
  if (filename.endsWith('/metro-runtime/src/modules/HMRClient.js')) {
    return patch('update.added.forEach(inject);\n  update.modified.forEach(inject);', `
      ${upstream ? 'if (update.added.length || update.modified.length || update.deleted?.length) globalThis.__RNBoxDevTools?.invalidateMap?.();' : ''}
      ${diag}?.beginUpdate();
      try {
        const apply = item => inject(${diag}?.module(item, update.revisionId) ?? item);
        update.added.forEach(apply);
        update.modified.forEach(apply);
        ${diag}?.applied(update);
      } catch (error) {
        ${diag}?.hmrError();
        throw error;
      }`);
  }
  if (filename.endsWith('/react-native/Libraries/Utilities/HMRClient.js')) {
    const marker = "client.on('error', data => {";
    // Connection and graph errors converge in setHMRUnavailableReason.
    // Ordinary compiler errors are delivered via the other branch.
    const unavailable = 'hmrUnavailableReason = reason;';
    const compile = 'currentCompileErrorMessage = `${data.type} ${data.message}`;';
    if (src.split(unavailable).length === 2 && src.split(compile).length === 2) {
      const notify = diag + '?.hmrError(); ';
      return original.transform({...args, src: src.replace(unavailable, notify + unavailable).replace(compile, notify + compile)});
    }
    return patch(marker, marker + '\n      ' + diag + '?.hmrError();');
  }
  if (filename.endsWith('/react-native/Libraries/Core/setUpReactRefresh.js')) {
    return patch('ReactRefreshRuntime.performReactRefresh();', `
      ${diag}?.beginRefresh();
      let success = false;
      try {
        ReactRefreshRuntime.performReactRefresh();
        success = true;
      } finally { ${diag}?.endRefresh(success); }`);
  }
  if (upstream) return application();
  if (filename.endsWith('/react-native/Libraries/Pressability/Pressability.js') ||
      filename.endsWith('/react-native/Libraries/Components/TextInput/TextInput.js')) {
    return original.transform({ ...args, plugins: [...(args.plugins || []), require('./babel.cjs').handlers] });
  }
  return application();

  function application() {
    if (filename.split('/').includes('node_modules') || filename.includes('.rnbox/embedded/')) return original.transform(args);
    const options = { projectRoot, ...(upstream && { optional: true }), jsx: true, hooks: true, dispatch: true, fetch: true };
    return original.transform({ ...args, plugins: [...(args.plugins || []), [require('./babel.cjs'), options]] });
  }
}
