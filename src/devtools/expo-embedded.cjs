'use strict';

const { join, resolve } = require('node:path');
const { createRequire } = require('node:module');

exports.scoped = function scoped(worker, scope) {
  const base = require('./metro.cjs').scoped(worker, scope);
  const transformers = new Map();
  return {
    ...base,
    withDevTools(config, options) {
      const wrapped = base.withDevTools(config, options);
      if (wrapped.transformer?.babelTransformerPath !== worker) throw Error('UNSUPPORTED_EXPO_TRANSFORMER');
      return wrapped;
    },
    transform(args) {
      const { projectRoot, dev, platform, customTransformOptions } = args.options;
      if (!transformers.has(projectRoot)) {
        const app = createRequire(join(projectRoot, 'package.json'));
        transformers.set(projectRoot, createRequire(app.resolve('expo/metro-config'))('@expo/metro-config/babel-transformer'));
      }
      const original = transformers.get(projectRoot);
      const environment = customTransformOptions?.environment;
      if (dev !== true || platform !== scope.platform || (environment && environment !== 'client'))
        return original.transform(args);
      // Keep Router's own imports first. The module cache and the probe's runtime
      // guard prevent duplicate listeners on repeated evaluation.
      if (resolve(projectRoot, args.filename) === join(projectRoot, 'node_modules/expo-router/entry.js')) {
        const block = "\nif (__DEV__) require('../../.rnbox/embedded/probe." + platform + ".js');\n";
        if (!args.src.endsWith(block)) args = { ...args, src: args.src + block };
      }
      return scope.files.includes('runtime') ? base.transform(args) : original.transform(args);
    },
  };
};
