import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { EMBEDDED_VERSION, config } from '@rnbox/client/embedded';
import { analyzeEmbedded, planEmbedded, traceGrants } from '../../../dist/src/embedded-setup/index.js';
import { checkScene } from '../../../dist/src/build/ios/scene.js';
import { checkTraceInputs } from '../../../dist/src/embedded-setup/ios.js';

function check(ok) {
  if (!ok) throw Error('UNSUPPORTED_IOS_INPUT');
}

function one(items) {
  check(items.length === 1);
  return items[0];
}

function parse(input) {
  return JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], {
    input, encoding: 'utf8', stdio: 'pipe', timeout: 3000, maxBuffer: 4 * 1024 * 1024,
  }));
}

// Preserve comments, whitespace and unrelated project records. Verify the entire
// semantic diff after editing, including which target owns each configuration.
function projectChange(before, { targetId }) {
  const expected = parse(before);
  const { objects } = expected;
  const target = objects[targetId];
  const sourceId = one(target.buildPhases.filter(id => objects[id].isa === 'PBXSourcesBuildPhase'));
  const configs = objects[target.buildConfigurationList].buildConfigurations;
  const file = '524E426F78456D6265640001';
  const build = '524E426F78456D6265640002';
  check(!/RNBoxEmbedded|SWIFT_OBJC_BRIDGING_HEADER|EXCLUDED_SOURCE_FILE_NAMES/i.test(before));
  check(!before.includes(file) && !before.includes(build));
  let after = before;
  function insert(pattern, addition) {
    const [match] = one([...after.matchAll(pattern)]);
    after = after.replace(pattern, () => match + '\n' + addition);
  }
  function field(id, key, opener) {
    check(/^[\w-]+$/.test(id));
    return new RegExp('^\\s*' + id + '(?: /\\*[^\\n]*?\\*/)?\\s*=\\s*\\{[^{}]*?\\b' +
      key + '\\s*=\\s*\\' + opener, 'gm');
  }

  objects[file] = { isa: 'PBXFileReference', lastKnownFileType: 'sourcecode.cpp.objcpp',
    path: 'RNBoxEmbedded/RNBoxEmbedded.mm', sourceTree: 'SOURCE_ROOT' };
  objects[build] = { isa: 'PBXBuildFile', fileRef: file };
  objects[sourceId].files.unshift(build);
  objects[objects[expected.rootObject].mainGroup].children.unshift(file);
  insert(/\/\* Begin PBXFileReference section \*\//g,
    `\t\t${file} /* RNBoxEmbedded.mm */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.cpp.objcpp; path = RNBoxEmbedded/RNBoxEmbedded.mm; sourceTree = SOURCE_ROOT; };`);
  insert(/\/\* Begin PBXBuildFile section \*\//g,
    `\t\t${build} /* RNBoxEmbedded.mm in Sources */ = {isa = PBXBuildFile; fileRef = ${file} /* RNBoxEmbedded.mm */; };`);
  insert(field(objects[expected.rootObject].mainGroup, 'children', '('), `\t\t\t\t${file} /* RNBoxEmbedded.mm */,`);
  insert(field(sourceId, 'files', '('), `\t\t\t\t${build} /* RNBoxEmbedded.mm in Sources */,`);
  for (const id of configs) {
    const { name, buildSettings } = objects[id];
    const [key, value] = name === 'Debug'
      ? ['SWIFT_OBJC_BRIDGING_HEADER', 'RNBoxEmbedded/RNBoxEmbedded.h']
      : ['EXCLUDED_SOURCE_FILE_NAMES', '$(inherited) RNBoxEmbedded.mm'];
    buildSettings[key] = value;
    insert(field(id, 'buildSettings', '{'), `\t\t\t\t${key} = "${value}";`);
  }
  check(isDeepStrictEqual(parse(after), expected));
  return after;
}

function sceneChange(before) {
  const start = /^([ \t]*)reactNativeFactory\?\.startReactNative\(/gm;
  const bundle = /^([ \t]*)override func bundleURL\(/gm;
  one([...before.matchAll(start)]);
  one([...before.matchAll(bundle)]);
  check(!/RNBoxEmbedded|sceneDidDisconnect/.test(before));
  return before.replace(start, `$1#if DEBUG
$1RNBoxEmbeddedAttach(windowScene, window, reactNativeFactory)
$1#endif
$&`).replace(bundle, `$1#if DEBUG
$1func sceneDidDisconnect(_ scene: UIScene) {
$1  RNBoxEmbeddedDetach(scene)
$1}
$1#endif

$&`);
}

// The shared journal stores only insertions. Keep every byte of the Release
// declaration and generate the Debug branch only from the checked Swift grammar.
export function traceScene(before, component) {
  checkScene(before, component);
  check(!/RNBoxTrace|RNBoxEmbedded/.test(before) && before.endsWith('\n'));
  const start = one([...before.matchAll(/^class SceneDelegate:\s*RCTDefaultReactNativeFactoryDelegate,/gm)]).index;
  const eol = before.includes('\r\n') ? '\r\n' : '\n';
  const original = before.slice(start);
  const debug = sceneChange(original.replace(/\/\/[^\r\n]*/g, '')
    .replace('RCTDefaultReactNativeFactoryDelegate', 'RNBoxTraceFactory'))
    .replace(/\r?\n/g, eol);
  return before.slice(0, start) + '#if DEBUG' + eol + debug + '#else' + eol + original + '#endif // RNBoxTraceFactory' + eol;
}

const template = name => readFileSync(new URL(name, import.meta.url), 'utf8');

// Transport methods are nested inside the trace module. Skip the whole
// feature block, preserving the enclosing Debug guard and its closing line.
function withoutTrace(text) {
  let depth = 0;
  const source = text.split('\n').filter(line => {
    if (!depth && !/^#if RNBOX_(?:TRACE|PRESS|TRANSPORT)$/.test(line)) return true;
    if (/^\s*#if(?:n?def)?\b/.test(line)) depth++;
    if (/^\s*#endif\b/.test(line)) depth--;
    return false;
  }).join('\n');
  check(depth === 0);
  return source;
}

function traceSources(policy) {
  const granted = name => policy.networkInspector.routes.some(rule => rule.extensions?.includes(name));
  const press = granted('correlation') && ['inspect','press','react'].every(c => policy.capabilities.includes(c));
  const transport = granted('transport');
  const h = template('RNBoxEmbedded.h') + `
#if DEBUG
#import <React-RCTAppDelegate/RCTDefaultReactNativeFactoryDelegate.h>
@interface RNBoxTraceFactory : RCTDefaultReactNativeFactoryDelegate
@end
#endif
`;
  const include = (text, name, enabled) => {
    const anchor = '#include "' + name + '"';
    check(text.split(anchor).length === 2);
    return text.replace(anchor, () => enabled ? template(name) : '');
  };
  let source = include(template('RNBoxEmbedded.mm'), 'RNBoxTrace.inc', true);
  source = include(source, 'RNBoxPress.inc', press);
  source = include(source, 'RNBoxTransport.inc', transport);
  return [h, '#define RNBOX_TRACE 1\n#define RNBOX_PRESS ' + Number(press) +
    '\n#define RNBOX_TRANSPORT ' + Number(transport) + '\n' + source];
}

function header({ installationId, policy }, { port, token, serverToken }) {
  const operations = policy.capabilities.map(op => '@"' + op + '"').join(', ');
  const inspector = policy.networkInspector;
  const load = inspector ? `  static NSDictionary *profile;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    NSData *data = [@${JSON.stringify(JSON.stringify(inspector))} dataUsingEncoding:NSUTF8StringEncoding];
    profile = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
  });
` : '';
  return `#if DEBUG
static NSDictionary *RNBoxConnection(void) {
${load}  return @{@"version": @${EMBEDDED_VERSION}, @"platform": @"ios", @"installationId": @"${installationId}",
           @"port": @${port}, @"token": @"${token}", @"serverToken": @"${serverToken}",
           @"policy": @{@"capabilities": @[${operations}], @"testData": @${policy.testData ? 'YES' : 'NO'}${inspector ? ', @"networkInspector": (profile ?: @{})' : ''}}};
}
#endif
`;
}

export async function nativeChanges({ project, adapter, installation, connection }) {
  try {
    check(realpathSync(project) === project && installation.projectRoot === project && installation.platform === 'ios');
    const { policy } = config.parse({ version: EMBEDDED_VERSION, installation, connection }).installation;
    check(connection.token !== connection.serverToken && isDeepStrictEqual(adapter.policy, policy));
    const plan = planEmbedded(await analyzeEmbedded({ project }), {
      platform: 'ios', operations: policy.capabilities, testData: policy.testData,
      ...(policy.networkInspector && { networkInspector: policy.networkInspector }),
    });
    check(plan.adapter && isDeepStrictEqual(adapter, plan.adapter));
    const { correlation, transport } = traceGrants(policy);
    const tracing = transport.routes > 0 || (correlation.routes > 0 && !correlation.missing.length);
    if (tracing) checkTraceInputs(project, transport.routes > 0);
    const sources = tracing ? traceSources(policy) : undefined;
    const native = plan.adapter.native;
    check(native.pods !== 'drift' && !lstatSync(join(project, 'ios/RNBoxEmbedded'), { throwIfNoEntry: false }));
    function edit(path, transform) {
      const file = join(project, path);
      check(realpathSync(file) === file && lstatSync(file).nlink === 1);
      const before = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(file));
      return { path, before, after: transform(before, native) };
    }
    return [
      edit(native.scene, sources ? before => traceScene(before, adapter.js.component) : sceneChange),
      edit(native.project + '/project.pbxproj', projectChange),
      ...['RNBoxEmbedded.h', 'RNBoxEmbedded.mm'].map((name, i) => ({ path: 'ios/RNBoxEmbedded/' + name,
        before: null, after: sources?.[i] ?? withoutTrace(template(name)) })),
      { path: 'ios/RNBoxEmbedded/RNBoxConnection.h', before: null, after: header({ ...installation, policy }, connection) },
    ];
  } catch {
    throw Error('UNSUPPORTED_IOS_INPUT');
  }
}
