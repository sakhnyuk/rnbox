'use strict';

const { createRequire } = require('node:module');
const { join } = require('node:path');

function withRNBox(config) {
  if (typeof config === 'function') return function (...args) {
    return withRNBox(config.apply(this, args));
  };
  if (typeof config?.then === 'function') return config.then(withRNBox);
  const { serialize, metroRequire } = require('./src/devtools/embedded-map.cjs');
  const worker = require.resolve('./src/devtools/embedded-worker.cjs');
  if (config?.transformerPath === worker) return config;
  if (!config?.projectRoot || !config.transformerPath || !config.transformer?.babelTransformerPath)
    throw Error('Apply withRNBox to the final React Native or Expo Metro config.');
  const app = createRequire(join(config.projectRoot, 'package.json'));
  // The bare default is a package name resolved by Metro's worker farm.
  // Isolated dependency layouts need not expose that package at the app root.
  const upstream = config.transformerPath === 'metro-transform-worker'
    ? metroRequire(app).resolve(config.transformerPath) : app.resolve(config.transformerPath);
  const babel = app.resolve(config.transformer.babelTransformerPath);
  const enhance = config.server?.enhanceMiddleware;
  return {
    ...config,
    server: {
      ...config.server,
      enhanceMiddleware(middleware, ...args) {
        const next = enhance ? enhance.call(this, middleware, ...args) : middleware;
        let handle;
        return function (req, res, ...rest) {
          if (req.url !== '/__rnbox/v7') return next.call(this, req, res, ...rest);
          try {
            handle ??= require('./dist/src/embedded-cli/metro-host.js').metroHost(config.projectRoot);
            return handle(req, res);
          } catch {
            res.writeHead(503).end();
          }
        };
      },
    },
    transformerPath: worker,
    transformer: { ...config.transformer, rnbox: { upstream, babel } },
    serializer: { ...config.serializer, customSerializer: serialize(config, app) },
  };
}

exports.withRNBox = withRNBox;
