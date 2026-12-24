'use strict';

const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const adapter = require('./embedded-transform.cjs');

exports.getCacheKey = function getCacheKey({ rnbox, ...config }, options) {
  const upstream = require(rnbox.upstream);
  const hash = createHash('sha256').update(JSON.stringify([options?.projectRoot, rnbox]));
  if (upstream.getCacheKey) hash.update(upstream.getCacheKey(config, options));
  for (const path of [rnbox.upstream, rnbox.babel, __filename, require.resolve('./embedded-transform.cjs'),
    require.resolve('./metro.cjs'), require.resolve('./babel.cjs'), require.resolve('./network-transforms.cjs')]) {
    hash.update(path).update(readFileSync(path));
  }
  return hash.digest('hex');
};

// The serialized worker config travels with each task, including cache-disabled builds.
// Keep the original resolver, worker and Babel transformer paired across async calls.
exports.transform = function transform({ rnbox, ...config }, root, filename, data, options, ...rest) {
  const worker = require(rnbox.upstream);
  const run = () => worker.transform(config, root, filename, data, options, ...rest);
  if (!adapter.client(options) || options.type !== 'module') return run();
  config.babelTransformerPath = join(__dirname, 'embedded-transform.cjs');
  return adapter.run(rnbox.babel, run);
};
