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
    const { installation: v2 } = await import('@rnbox/client');
    const { bridgeVersion, installationV3, installationV4 } = await import('@rnbox/client/embedded');
    const { analyzeEmbedded, planEmbedded, traceGrants } = await import('../../dist/src/embedded-setup/index.js');
    const version = bridgeVersion(installation.policy);
    const schema = version === 4 ? installationV4 : version === 3 ? installationV3 : v2;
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
    append(adapter.js.entry, "if (__DEV__) require('./" + dir + "/probe');");
    add('probe.js', '// No bridge for this platform.\n');
    const template = name => readFileSync(join(__dirname, '../../experiments/embedded', name), 'utf8');
    add('probe.' + platform + '.js', template('probe.js'));
    if (adapter.observers.length) {
      append(adapter.js.metro, "module.exports = require('./" + dir + "/worker.cjs').withDevTools(module.exports, { projectRoot: __dirname });");
      const sources = new Set(['metro', 'runtime']);
      const has = name => adapter.observers.includes(name);
      if (has('fiber')) sources.add('fiber');
      if (has('jsx') || has('xhr')) sources.add('babel');
      if (has('console') || has('exceptions')) sources.add('diagnostics');
      if (has('xhr') || has('recorder')) sources.add('events');
      if (has('recorder')) sources.add('recorder');
      if (has('xhr') && policy.networkInspector) {
        for (const name of ['policy', 'body', 'history', 'inspector', 'wire', 'stack']) sources.add('network-' + name);
      }
      if (version === 4) {
        for (const name of ['network-v4', 'network-v4-wire', 'network-transforms']) sources.add(name);
        const { correlation } = traceGrants(policy);
        if (correlation.routes && !correlation.missing.length) sources.add('network-correlation');
      }
      for (const name of sources) add(name + '.cjs', readFileSync(join(__dirname, name + '.cjs'), 'utf8'));
      add('devtools.cjs', template('devtools.js'));
      const scope = { ...(version === 4 && { version }), platform, policy, files: [...sources, 'devtools'] };
      add('worker.cjs', "module.exports = require('./metro.cjs').scoped(__filename, " + JSON.stringify(scope) + ");\n");
    }
    return changes;
  } catch {
    throw Error('INVALID_JS_INPUT');
  }
};
