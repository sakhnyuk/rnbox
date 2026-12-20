import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { config, configV3 } from '@rnbox/client/embedded';
import { analyzeEmbedded, planEmbedded } from '../../../dist/src/embedded-setup/index.js';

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
${load}  return @{@"version": @${inspector ? 3 : 2}, @"platform": @"ios", @"installationId": @"${installationId}",
           @"port": @${port}, @"token": @"${token}", @"serverToken": @"${serverToken}",
           @"policy": @{@"capabilities": @[${operations}], @"testData": @${policy.testData ? 'YES' : 'NO'}${inspector ? ', @"networkInspector": (profile ?: @{})' : ''}}};
}
#endif
`;
}

export async function nativeChanges({ project, adapter, installation, connection }) {
  try {
    check(realpathSync(project) === project && installation.projectRoot === project && installation.platform === 'ios');
    const v3 = 'networkInspector' in installation.policy;
    const { policy } = (v3 ? configV3 : config).parse({ version: v3 ? 3 : 2, installation, connection }).installation;
    check(connection.token !== connection.serverToken);
    const plan = planEmbedded(await analyzeEmbedded({ project }), {
      platform: 'ios', operations: policy.capabilities, testData: policy.testData,
      ...(v3 && { networkInspector: policy.networkInspector }),
    });
    check(plan.adapter && isDeepStrictEqual(adapter, plan.adapter) && isDeepStrictEqual(adapter.policy, installation.policy));
    const native = plan.adapter.native;
    check(native.pods !== 'drift' && !lstatSync(join(project, 'ios/RNBoxEmbedded'), { throwIfNoEntry: false }));
    function edit(path, transform) {
      const file = join(project, path);
      check(realpathSync(file) === file && lstatSync(file).nlink === 1);
      const before = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(file));
      return { path, before, after: transform(before, native) };
    }
    return [
      edit(native.scene, sceneChange),
      edit(native.project + '/project.pbxproj', projectChange),
      ...['RNBoxEmbedded.h', 'RNBoxEmbedded.mm'].map(name => ({ path: 'ios/RNBoxEmbedded/' + name,
        before: null, after: readFileSync(new URL(name, import.meta.url), 'utf8') })),
      { path: 'ios/RNBoxEmbedded/RNBoxConnection.h', before: null, after: header({ ...installation, policy }, connection) },
    ];
  } catch {
    throw Error('UNSUPPORTED_IOS_INPUT');
  }
}
