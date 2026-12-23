'use strict';

const { lstatSync, realpathSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { isDeepStrictEqual } = require('node:util');

function check(ok) {
  if (!ok) throw Error('INVALID_JS_INPUT');
}

// Planning only. The installer rechecks before/paths and owns every write.
exports.jsChanges = async function jsChanges({ project, adapter, installation }) {
  try {
    const { installation: schema } = await import('@rnbox/client');
    const { EMBEDDED_VERSION } = await import('@rnbox/client/embedded');
    const { analyzeEmbedded, planEmbedded, traceGrants } = await import('../../dist/src/embedded-setup/index.js');
    const { platform, projectRoot, policy } = schema.parse(installation);
    check(realpathSync(project) === project && projectRoot === project);
    const plan = planEmbedded(await analyzeEmbedded({ project }), {
      platform, operations: policy.capabilities, testData: policy.testData,
      ...(policy.networkInspector && { networkInspector: policy.networkInspector }),
    });
    check(plan.adapter && isDeepStrictEqual(adapter, plan.adapter) && isDeepStrictEqual(adapter.policy, policy));
    const dir = '.rnbox/embedded';
    const stat = name => lstatSync(join(project, name), { throwIfNoEntry: false });
    const parent = stat('.rnbox');
    check((!parent || parent.isDirectory()) && !stat(dir));
    const changes = [];
    function append(path, code) {
      const file = join(project, path);
      check(realpathSync(file) === file && stat(path).nlink === 1);
      const data = readFileSync(file);
      const before = data.toString('utf8');
      check(data.equals(Buffer.from(before)) && !before.includes('RNBoxEmbedded'));
      const eol = before.includes('\r\n') ? '\r\n' : '\n';
      const block = ['', '// RNBoxEmbedded begin', code, '// RNBoxEmbedded end', ''].join(eol);
      changes.push({ path, before, after: before + block });
    }
    function add(name, after) {
      changes.push({ path: dir + '/' + name, before: null, after });
    }
    // Metro resolves the empty fallback on the unselected platform, even in
    // development where a Platform.OS condition alone may still bundle probe.
    const expo = !!adapter.js.expo;
    if (!expo) append(adapter.js.entry, "if (__DEV__) require('./" + dir + "/probe');");
    if (!expo) add('probe.js', '// No bridge for this platform.\n');
    const template = name => readFileSync(join(__dirname, '../../experiments/embedded', name), 'utf8');
    add('probe.' + platform + '.js', template('probe.js'));
    if (expo || adapter.observers.length) {
      if (expo && !stat(adapter.js.metro)) {
        const { expoMetro } = await import('../../dist/src/embedded-setup/expo-project.js');
        changes.push({ path: adapter.js.metro, before: null, after: expoMetro });
      } else
        append(adapter.js.metro, "module.exports = require('./" + dir + "/worker.cjs').withDevTools(module.exports, { projectRoot: __dirname });");
      const sources = new Set(['metro']);
      if (expo) sources.add('expo-embedded');
      if (adapter.observers.length) sources.add('runtime');
      const has = name => adapter.observers.includes(name);
      if (has('fiber')) sources.add('fiber');
      if (has('jsx') || has('xhr')) sources.add('babel');
      if (has('console') || has('exceptions')) sources.add('diagnostics');
      if (has('xhr') || has('recorder')) sources.add('events');
      if (has('recorder')) sources.add('recorder');
      if (has('xhr') && policy.networkInspector) {
        for (const name of ['policy', 'body', 'history', 'inspector', 'wire', 'stack']) sources.add('network-' + name);
      }
      const { correlation, transport } = traceGrants(policy);
      if (correlation.routes || transport.routes) {
        sources.add('network-trace');
        sources.add('network-trace-wire');
        const press = correlation.routes && !correlation.missing.length;
        if (press || transport.routes) sources.add('network-transforms');
        if (press) sources.add('network-correlation');
      }
      for (const name of sources) add(name + '.cjs', readFileSync(join(__dirname, name + '.cjs'), 'utf8'));
      if (adapter.observers.length) add('devtools.cjs', template('devtools.js'));
      const scope = { version: EMBEDDED_VERSION, platform, policy, ...(expo && { entry: adapter.js.entry }),
        files: adapter.observers.length ? [...sources, 'devtools'] : [...sources] };
      add('worker.cjs', "module.exports = require('./" + (expo ? 'expo-embedded' : 'metro') + ".cjs').scoped(__filename, " + JSON.stringify(scope) + ");\n");
    }
    return changes;
  } catch {
    throw Error('INVALID_JS_INPUT');
  }
};
