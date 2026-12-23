'use strict';

const { createRequire } = require('node:module');
const { join, relative, sep } = require('node:path');
const { existsSync, readFileSync, realpathSync } = require('node:fs');
const { createHash } = require('node:crypto');

// Metro loads transformers by path in a separate worker. Resolve the same
// transformer that @react-native/metro-config selected, including nested installs.
const paths = new Map();
// Installed workers wrap whichever transformer the project selected. Metro
// starts its workers after loading the config, so they inherit this variable.
// Its name is unique per installation because one process can load two configs.
const upstreamKey = worker => 'RNBOX_TRANSFORMER_' + createHash('sha256').update(worker).digest('hex').slice(0, 16);
const upstream = worker => process.env[upstreamKey(worker)];
function transformer(projectRoot, worker) {
  const selected = worker && upstream(worker);
  if (selected) return selected;
  if (paths.has(projectRoot)) return paths.get(projectRoot);
  const app = createRequire(join(projectRoot, 'package.json'));
  const path = existsSync(join(projectRoot, 'package.json')) && app('./package.json').main === 'expo-router/entry'
    ? createRequire(app.resolve('expo/metro-config')).resolve('@expo/metro-config/babel-transformer')
    : createRequire(app.resolve('@react-native/metro-config')).resolve('@react-native/metro-babel-transformer');
  paths.set(projectRoot, path);
  return path;
}

function withDevTools(config, { projectRoot }, worker, scope) {
  const original = config.transformer?.babelTransformerPath;
  if (original === worker) return config;
  let supported = false;
  if (scope && original) {
    process.env[upstreamKey(worker)] = createRequire(join(projectRoot, 'package.json')).resolve(original);
    return { ...config, transformer: { ...config.transformer, babelTransformerPath: worker } };
  }
  try { supported = !!original && realpathSync(original) === transformer(projectRoot); } catch {}
  if (!supported) {
    console.warn('RNBox DevTools unavailable for a custom Metro transformer');
    return config;
  }
  return { ...config, transformer: { ...config.transformer, babelTransformerPath: worker } };
}

// Only the pinned standard serializer has a known order and line layout.
// Put a bounded table of project positions in the same bundle as the code.
// Do not use a symbolication endpoint or include source text or function names.
function withNetworkMap(config, root, platform) {
  if (!config.serializer || config.serializer.customSerializer) return config;
  const load = createRequire(join(root, 'package.json'));
  let base, stringify, countLines, maps;
  try {
    base = load('metro/private/DeltaBundler/Serializers/baseJSBundle').default;
    stringify = load('metro/private/lib/bundleToString').default;
    countLines = load('metro/private/lib/countLines').default;
    maps = load('metro-source-map');
  } catch { return config; }
  function serialize(entry, pre, graph, options) {
    const bundle = base(entry, pre, graph, options);
    if (graph.transformOptions?.platform === platform && options.dev && options.runModule &&
        !options.modulesOnly && entry === join(root, 'index.js') &&
        /^https?:\/\/[^/?#]+\/index\.bundle(?:\?|\/\/&|$)/.test(options.sourceUrl)) {
      try {
        const lines = Object.create(null), files = [], modules = new Map();
        for (const mod of graph.dependencies.values()) modules.set(options.createModuleId(mod.path), mod);
        let offset = bundle.pre ? countLines(bundle.pre) : 0, remaining = 32000;
        for (const [id, code] of bundle.modules.slice().sort((a, b) => a[0] - b[0])) {
          if (!code) continue;
          const mod = modules.get(id);
          const file = relative(root, mod.path).split(sep).join('/');
          const start = offset;
          offset += countLines(code);
          if (!file || file.length > 512 || /(?:^|\/)(?:\.\.|node_modules|\.rnbox)(?:\/|$)|[\\?#\x00-\x1f\x7f]/.test(file)) continue;
          const data = mod.output.find(o => o.type === 'js/module')?.data;
          if (!data?.map || data.lineCount !== offset - start) continue;
          const tuples = Array.isArray(data.map) ? data.map : maps.toBabelSegments({
            version: 3, sources: [''], names: data.map.names, mappings: data.map.mappings,
          }).map(maps.toSegmentTuple);
          if (tuples.length > remaining) break;
          remaining -= tuples.length;
          const index = files.push(file) - 1;
          for (const [line, column, original, character] of tuples) {
            if (line < 1 || line > data.lineCount) continue;
            (lines[start + line] ??= []).push(original ? [column, index, original, character] : [column]);
          }
        }
        const table = JSON.stringify({ url: options.sourceUrl, lines, files });
        if (files.length && Buffer.byteLength(table) <= 1024 * 1024) {
          bundle.post = 'globalThis.__RNBoxNetworkMap=' + table + ';' + bundle.post;
        }
      } catch { /* Missing positions never invalidate an application bundle. */ }
    }
    return stringify(bundle).code;
  }
  return { ...config, serializer: { ...config.serializer, customSerializer: serialize } };
}

function transformerAPI(worker, scope) {
  const files = scope?.files ?? ['metro', 'babel', 'runtime', 'diagnostics', 'fiber', 'recorder', 'events'];
  return {
    withDevTools(config, options) {
      // Metro also accepts a promise or a function that extends its defaults.
      if (scope && typeof config === 'function')
        return async (...args) => this.withDevTools(await config(...args), options);
      if (scope && typeof config?.then === 'function')
        return config.then(value => this.withDevTools(value, options));
      const next = withDevTools(config, options, worker, scope);
      return scope?.policy.networkInspector && next !== config
        ? withNetworkMap(next, options.projectRoot, scope.platform) : next;
    },
    getCacheKey(options) {
      const original = transformer(options.projectRoot, scope && worker);
      // Metro treats this export as optional. Fall back to the transformer source.
      const { getCacheKey } = require(original);
      const hash = createHash('sha256').update(original).update(getCacheKey ? getCacheKey(options) : readFileSync(original));
      if (scope) hash.update(readFileSync(worker));
      for (const file of files) hash.update(readFileSync(join(__dirname, file + '.cjs')));
      return hash.digest('hex');
    },
    transform: args => transform(args, scope, worker),
    original: projectRoot => transformer(projectRoot, scope && worker),
  };
}
Object.assign(exports, transformerAPI(__filename), { scoped: transformerAPI });

function transform(args, scope, worker) {
  const { projectRoot, dev, platform } = args.options;
  const original = require(transformer(projectRoot, scope && worker));
  if (!dev || (scope && scope.platform !== platform)) return original.transform(args);
  const allowed = op => !scope || scope.policy.capabilities.includes(op);
  const fiber = allowed('owners') || allowed('react') || allowed('profile');
  const filename = args.filename;
  let src = args.src;
  if (scope?.files.includes('network-transforms')) {
    src = require('./network-transforms.cjs')(args,scope);
    args = { ...args,src };
  }
  if (fiber && filename.endsWith('/react-native/Libraries/Core/setUpReactDevTools.js')) {
    // Run immediately after RN installs its hook, prior to renderer injection.
    const marker = 'initialize(hookSettings, shouldStartProfilingNow, initialProfilingSettings);';
    if (src.split(marker).length !== 2) {
      console.warn('RNBox DevTools unavailable: unexpected React DevTools initialization');
      return original.transform(args);
    }
    return original.transform({ ...args, src: src.replace(marker, marker + '\nglobalThis.__RNBoxDevTools?.observe();') });
  }
  if (filename.endsWith('/react-native/src/setup-env.js')) {
    const factory = name => !scope || scope.files.includes(name) ? require('./' + name + '.cjs') : null;
    const diagnostics = factory('diagnostics');
    const options = JSON.stringify(scope ?? null);
    const prefix = diagnostics ? '(' + diagnostics + ')(globalThis,' + options + ');\n' : '';
    const install = factory('runtime');
    const bind = scope ? factory('devtools') : null;
    const network = scope?.policy.networkInspector && allowed('network')
      ? ['policy', 'body', 'history', 'inspector', 'wire', 'stack'].map(name => factory('network-' + name)) : [];
    if (network.length && scope.files.includes('network-trace')) {
      network.push(factory('network-trace'),factory('network-trace-wire'),factory('network-correlation') || 'null');
    }
    const setup = '(' + install + ')(globalThis,' + factory('fiber') + ',' + factory('recorder') +
      ',' + factory('events') + ',' + options + (network.length && network.every(Boolean) ? ',' + network.join(',') : '') + ');\n';
    const connect = "\nglobalThis.__RNBoxDevTools?.connect(require('../Libraries/BatchedBridge/NativeModules').default.RNBoxDevToolsBridge," + bind + ");\n";
    return original.transform({ ...args, src: prefix + setup + src + connect });
  }
  // RN installs React Refresh after DevTools. Accept its one known wrapper
  // only if our observer was still present immediately before injection.
  if (scope && fiber && filename.endsWith('/react-native/Libraries/Core/setUpReactRefresh.js')) {
    const inject = 'ReactRefreshRuntime.injectIntoGlobalHook(global);';
    if (src.split(inject).length === 2) {
      src = src.replace(inject, 'const prior = globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__?.onCommitFiberRoot;\n' +
        inject + '\nglobalThis.__RNBoxDevTools?.refreshInstalled(prior);');
      args = { ...args, src };
    }
  }
  if (scope?.policy.networkInspector && filename.endsWith('/metro-runtime/src/modules/HMRClient.js')) {
    const marker = 'update.added.forEach(inject);';
    if (src.split(marker).length === 2) {
      // Metro also sends an empty update on first connection to an unchanged bundle.
      src = src.replace(marker, 'if (update.added.length || update.modified.length || update.deleted?.length) ' +
        'globalThis.__RNBoxNetworkMap = null;\n  ' + marker);
      args = { ...args, src };
    }
  }
  if (scope && (!allowed('errors') || !filename.split('/').includes('node_modules'))) {
    return application();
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
  if (scope) return application();
  if (filename.endsWith('/react-native/Libraries/Pressability/Pressability.js') ||
      filename.endsWith('/react-native/Libraries/Components/TextInput/TextInput.js')) {
    return original.transform({ ...args, plugins: [...(args.plugins || []), require('./babel.cjs').handlers] });
  }
  return application();

  function application() {
    if (filename.split('/').includes('node_modules') || filename.includes('.rnbox/embedded/') ||
        (!fiber && !allowed('network'))) return original.transform(args);
    const options = { projectRoot, jsx: fiber, hooks: allowed('react') || allowed('profile'),
      dispatch: allowed('profile'), fetch: allowed('network') };
    return original.transform({ ...args, plugins: [...(args.plugins || []), [require('./babel.cjs'), options]] });
  }
}
