import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { traceChanges } from './trace.mjs';
import { EMBEDDED_VERSION, config } from '@rnbox/client/embedded';
import { traceGrants } from '../../../dist/src/embedded-setup/contracts.js';
import { android } from '../../../dist/src/embedded-setup/android.js';
import { Files } from '../../../dist/src/embedded-setup/project.js';

function check(condition) {
  if (!condition) throw Error('INVALID_ANDROID_INPUT');
}

function register(source, namespace) {
  // Reject ambiguous positions, including copies in comments. Keep existing add calls.
  const point = /\bPackageList\s*\(\s*this\s*\)\s*\.\s*packages\s*\.\s*apply\s*\{/g;
  const matches = [...source.matchAll(point)];
  check(matches.length === 1 && !source.includes('RNBoxEmbedded'));
  // S0 recognizes the factory after removing comments. A raw match may instead
  // be inside an example when comments split the actual expression.
  const code = source.replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    part => ' '.repeat(part.length));
  const insertion = matches[0].index;
  check(code.slice(insertion).startsWith(matches[0][0]) && /\bpackageList\s*=\s*$/.test(code.slice(0, insertion)));
  const at = insertion + matches[0][0].length;
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  const indent = /^\s*/.exec(source.slice(source.lastIndexOf('\n', matches[0].index) + 1))[0] + '  ';
  const block = [
    '// RNBoxEmbedded begin',
    'if (' + namespace + '.BuildConfig.DEBUG) {',
    '  val type = Class.forName("' + namespace + '.RNBoxEmbeddedPackage")',
    '  add(type.getDeclaredConstructor().newInstance() as com.facebook.react.ReactPackage)',
    '}',
    '// RNBoxEmbedded end',
  ].map(line => indent + line).join(newline);
  return source.slice(0, at) + newline + block + newline + source.slice(at);
}

function newFile(project, path, after) {
  let current = project;
  for (const segment of path.split('/')) {
    check(/^\w+(?:\.(?:kt|java|cpp))?$/.test(segment));
    current = join(current, segment);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat) check(stat.isDirectory() && current !== join(project, path));
  }
  return { path, before: null, after };
}

// The caller owns the private write, rollback and recheck immediately before writing.
export async function nativeChanges(input) {
  try {
    const { project, adapter, installation, connection } = input;
    const { policy } = config.parse({ version: EMBEDDED_VERSION, installation, connection }).installation;
    check(realpathSync(project) === project && installation.projectRoot === project);
    check(installation.platform === 'android' && connection.token !== connection.serverToken);
    const { capabilities, testData } = policy;
    check(adapter.build === 'Debug' && isDeepStrictEqual(adapter.policy, policy));
    const { expo } = adapter.js;
    if (expo) {
      const { correlation, transport } = traceGrants(policy);
      check(!correlation.routes && !transport.routes && adapter.js.entry === 'expo-router/entry');
      const fresh = android(new Files(project), [], adapter.js.component, expo);
      check(fresh && isDeepStrictEqual(fresh, adapter.native));
    } else {
      const { analyzeEmbedded } = await import('../../../dist/src/embedded-setup/doctor.js');
      const { planEmbedded } = await import('../../../dist/src/embedded-setup/plan.js');
      const plan = planEmbedded(await analyzeEmbedded({ project }), {
        platform: 'android', operations: capabilities, testData,
        ...(policy.networkInspector && { networkInspector: policy.networkInspector }),
      });
      check(plan.adapter && isDeepStrictEqual(plan.adapter, adapter));
    }
    const { application, namespace, debugSources } = adapter.native;
    check(!namespace.split('.').some(s => /^(as|break|class|continue|do|else|false|for|fun|if|in|interface|is|null|object|package|return|super|this|throw|true|try|typealias|typeof|val|var|when|while)$/.test(s)));
    const path = join(project, application);
    check(realpathSync(path) === path && lstatSync(path).nlink === 1);
    const bytes = readFileSync(path);
    const before = bytes.toString('utf8');
    check(Buffer.from(before).equals(bytes));
    const dir = debugSources + '/' + namespace.replaceAll('.', '/') + '/';
    let bridge = readFileSync(new URL('./RNBoxEmbedded.kt', import.meta.url), 'utf8')
      .replace(/^package rnbox.template\n/, 'package ' + namespace + '\n');
    if (expo) {
      const active = 'view.currentReactContext === context';
      check(bridge.split(active).length === 2);
      bridge = bridge.replace(active, active + ' && view.getJSModuleName() == "main" && context.currentActivity is MainActivity');
    }
    // Keep even a 32 KiB profile in a single ASCII constant. Emitting one
    // initializer per route/field can overflow the JVM method size limit.
    const inspector = policy.networkInspector ? `
    private fun unpack(value: Any): Any = when (value) {
        is org.json.JSONObject -> value.keys().asSequence().associateWith { unpack(value.get(it)) }
        is org.json.JSONArray -> List(value.length()) { unpack(value.get(it)) }
        else -> value
    }
    private val networkInspector = unpack(org.json.JSONObject(${JSON.stringify(JSON.stringify(policy.networkInspector))}))
` : '';
    const constants = `package ${namespace}

internal object RNBoxConnection {
    const val version = ${EMBEDDED_VERSION}
    const val installationId = "${installation.installationId}"
    const val port = ${connection.port}
    const val token = "${connection.token}"
    const val serverToken = "${connection.serverToken}"
    const val testData = ${testData}
    val capabilities = listOf(${capabilities.map(c => JSON.stringify(c)).join(', ')})
${inspector}    val policy = mapOf<String, Any>("capabilities" to capabilities, "testData" to testData${inspector ? ', "networkInspector" to networkInspector' : ''})
}
`;
    let changes = [];
    const { correlation, transport } = traceGrants(policy);
    if (transport.routes || (correlation.routes && !correlation.missing.length)) {
      ({ bridge, changes } = traceChanges(project, policy, namespace, bridge, (name, content) =>
        newFile(project, (name.endsWith('.cpp') ? 'android/app/src/debug/rnbox/' : dir) + name, content)));
    }
    return [
      { path: application, before, after: register(before, namespace) },
      newFile(project, dir + 'RNBoxEmbedded.kt', bridge),
      newFile(project, dir + 'RNBoxConnection.kt', constants),
      ...changes,
    ];
  } catch {
    throw Error('INVALID_ANDROID_INPUT');
  }
}
