import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { traceChanges } from './trace.mjs';
import { bridgeVersion, config, configV3, configV4 } from '@rnbox/client/embedded';
import { analyzeEmbedded, planEmbedded } from '../../../dist/src/embedded-setup/index.js';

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
    const version = bridgeVersion(installation.policy);
    const v3 = version >= 3;
    const { policy } = (version === 4 ? configV4 : v3 ? configV3 : config).parse({ version, installation, connection }).installation;
    check(realpathSync(project) === project && installation.projectRoot === project);
    check(installation.platform === 'android' && connection.token !== connection.serverToken);
    const { capabilities, testData } = policy;
    // Recheck the base plan independently of optional extension grants. The
    // closed config above validates the full profile before generation.
    const base = version === 4 ? { ...policy, networkInspector: { ...policy.networkInspector,
      routes: policy.networkInspector.routes.map(({ extensions, ...rule }) => rule) } } : policy;
    const plan = planEmbedded(await analyzeEmbedded({ project }), {
      platform: 'android', operations: capabilities, testData,
      ...(v3 && { networkInspector: base.networkInspector }),
    });
    check(plan.adapter && isDeepStrictEqual(plan.adapter, { ...adapter, policy: base }) && isDeepStrictEqual(adapter.policy, installation.policy));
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
    // Keep even a 32 KiB profile in a single ASCII constant. Emitting one
    // initializer per route/field can overflow the JVM method size limit.
    const inspector = v3 ? `
    private fun unpack(value: Any): Any = when (value) {
        is org.json.JSONObject -> value.keys().asSequence().associateWith { unpack(value.get(it)) }
        is org.json.JSONArray -> List(value.length()) { unpack(value.get(it)) }
        else -> value
    }
    private val networkInspector = unpack(org.json.JSONObject(${JSON.stringify(JSON.stringify(policy.networkInspector))}))
` : '';
    const constants = `package ${namespace}

internal object RNBoxConnection {
    const val version = ${version}
    const val installationId = "${installation.installationId}"
    const val port = ${connection.port}
    const val token = "${connection.token}"
    const val serverToken = "${connection.serverToken}"
    const val testData = ${testData}
    val capabilities = listOf(${capabilities.map(c => JSON.stringify(c)).join(', ')})
${inspector}    val policy = mapOf<String, Any>("capabilities" to capabilities, "testData" to testData${v3 ? ', "networkInspector" to networkInspector' : ''})
}
`;
    let changes = [];
    if (version === 4) {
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
