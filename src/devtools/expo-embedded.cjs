'use strict';

const { dirname, join, relative, resolve, sep } = require('node:path');

exports.scoped = function scoped(worker, scope) {
  const { original: transformer, ...base } = require('./metro.cjs').scoped(worker, scope);
  const entry = scope.entry ?? 'node_modules/expo-router/entry.js';
  const probe = relative(dirname(entry), '.rnbox/embedded/probe.' + scope.platform + '.js').split(sep).join('/');
  const block = "\nif (__DEV__) require('" + (probe.startsWith('.') && !probe.startsWith('.rnbox') ? '' : './') + probe + "');\n";
  return {
    ...base,
    withDevTools(config, options) {
      const wrapped = base.withDevTools.call(this, config, options);
      if (typeof wrapped !== 'function' && typeof wrapped?.then !== 'function' &&
          wrapped.transformer?.babelTransformerPath !== worker) throw Error('UNSUPPORTED_EXPO_TRANSFORMER');
      return wrapped;
    },
    transform(args) {
      const { projectRoot, dev, platform, customTransformOptions } = args.options;
      const original = require(transformer(projectRoot));
      const environment = customTransformOptions?.environment;
      if (dev !== true || platform !== scope.platform || (environment && environment !== 'client'))
        return original.transform(args);
      // Keep the entry's own imports first. The module cache and the probe's runtime
      // guard prevent duplicate listeners on repeated evaluation.
      if (resolve(projectRoot, args.filename) === join(projectRoot, entry) && !args.src.endsWith(block))
        args = { ...args, src: args.src + block };
      return scope.files.includes('runtime') ? base.transform(args) : original.transform(args);
    },
  };
};
