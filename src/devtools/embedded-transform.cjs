'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { createHash } = require('node:crypto');
const { realpathSync } = require('node:fs');
const { dirname, relative, resolve, sep } = require('node:path');
const context = new AsyncLocalStorage();
exports.run = (babel, work) => context.run(babel, work);
exports.client = ({ dev, platform, customTransformOptions }) =>
  dev === true && (platform === 'ios' || platform === 'android') &&
  [undefined, 'client'].includes(customTransformOptions?.environment);

exports.transform = function transform(args) {
  const upstream = require(context.getStore());
  const { projectRoot } = args.options;
  const path = resolve(projectRoot, args.filename);
  const instrument = require('./network-transforms.cjs').session;
  if (instrument) args = { ...args, src: instrument(args) };
  if (path.endsWith('/react-native/src/setup-env.js')) {
    const dep = relative(dirname(path), require.resolve('./embedded-bootstrap.cjs')).split(sep).join('/');
    const bootstrap = 'require(' + JSON.stringify(dep) + ')';
    // Keep the strict/client directives ahead of executable code.
    const marker = "require('./private/setup/setUpDefaultReactNativeEnvironment')";
    const source = args.src.includes(marker)
      ? args.src.replace(marker, () => bootstrap + '.install(globalThis);\n' + marker)
      : bootstrap + '.install(globalThis);\n' + args.src;
    const projectId = createHash('sha256').update(realpathSync(projectRoot)).digest('hex');
    const src = source + '\n' + bootstrap +
      ".start(globalThis, require('../Libraries/BatchedBridge/NativeModules').default.RNBoxEmbedded, " +
      JSON.stringify(projectId) + ");\n";
    return upstream.transform({ ...args, src });
  }
  return require('./metro.cjs').embedded(args, upstream, path);
};
