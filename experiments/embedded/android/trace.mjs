import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

function template(file) {
  return readFileSync(new URL(file, import.meta.url), 'utf8');
}

function replace(text, match, replacement) {
  if (text.split(match).length !== 2) throw Error('Unsupported Android template');
  return text.replace(match, () => replacement);
}

function gradle(project, namespace, press, network) {
  const path = 'android/app/build.gradle';
  const file = join(project, path);
  if (realpathSync(file) !== file || lstatSync(file).nlink !== 1) throw Error();
  const bytes = readFileSync(file);
  const before = bytes.toString('utf8');
  if (!Buffer.from(before).equals(bytes) || /RNBoxTrace|externalNativeBuild|jniLibs|ndkPath|prefab|abiFilters/.test(before)) throw Error();
  let block = template('RNBoxJni.gradle');
  if (press) {
    block = replace(block, '// PRESS_INPUT', `def fb = rnboxArtifact('com.facebook.fbjni', 'fbjni', '0.7.0', 'aar')
        def sdk = androidComponents.sdkComponents.sdkDirectory.get().asFile
        def host = System.getProperty('os.name').startsWith('Mac') ? 'darwin-x86_64' : 'linux-x86_64'
        def clang = new File(sdk, "ndk/27.1.12297006/toolchains/llvm/prebuilt/$host/bin/aarch64-linux-android24-clang++")`);
    block = replace(block, '// PRESS_FILES', `fbjni.from(fb)
            compiler.set(clang.absolutePath)
            cpp.from('src/debug/rnbox/RNBoxPress.cpp')`);
  }
  if (network) {
    block = replace(block, '// NETWORK_INPUT', "def http = rnboxArtifact('com.squareup.okhttp3', 'okhttp', '4.9.2', 'jar')");
    block = replace(block, '// NETWORK_FILES', 'okhttp.from(http)');
    block = replace(block, '// NETWORK_PIN', "pinned(okhttp, '3b2ee1b768c1df28c30d2fe6b38dda4d2c519210e30ca3d27950618c563c92de')");
  }
  return { path, before, after: before + '\n// RNBoxTrace begin\n' + block + '// RNBoxTrace end\n' };
}

export function traceChanges(project, policy, namespace, bridge, write) {
  const grants = new Set(policy.networkInspector.routes.flatMap(rule => rule.extensions ?? []));
  const press = grants.has('correlation') && ['inspect', 'press', 'react'].every(c => policy.capabilities.includes(c));
  const network = grants.has('transport');
  const changes = [];
  const source = name => template(name).replace('package rnbox.template', 'package ' + namespace)
    .replace(/ *\/\/ (PRESS|NETWORK) begin\n([^]*?) *\/\/ \1 end\n/g,
      (_, key, body) => (key === 'PRESS' ? press : network) ? body : '');
  if (press || network) changes.push(gradle(project, namespace, press, network));
  if (press) {
    const jni = namespace.replaceAll('_', '_1').replaceAll('.', '_');
    changes.push(write('RNBoxPress.cpp', template('RNBoxPress.cpp').replaceAll('RNBOX_PACKAGE', jni)));
    changes.push(write('RNBoxPress.java', source('RNBoxPress.java')));
  }
  changes.push(write('RNBoxV4.kt', source('RNBoxV4.kt')));
  bridge = replace(bridge, '    override fun initialize() {', `    private val trace = RNBoxV4(context)

    @ReactMethod(isBlockingSynchronousMethod = true)
    fun traceV4(command: String): String = trace.command(command)

    override fun initialize() {`);
  bridge = replace(bridge, '"policy" to RNBoxConnection.policy\n    )',
    '"policy" to RNBoxConnection.policy\n    ).apply { trace.constants(this) }');
  bridge = replace(bridge, '        closed = true', '        closed = true\n        trace.invalidate()');
  if (network) bridge = replace(bridge, '    override fun initialize() {', `    @ReactMethod
    fun traceForward(permit: String, method: String, url: String, id: Double,
        headers: ReadableArray?, data: ReadableMap?, responseType: String,
        incremental: Boolean, timeout: Double, credentials: Boolean) {
        trace.forward(permit, method, url, id, headers, data, responseType, incremental, timeout, credentials)
    }

    override fun initialize() {`);
  return { bridge, changes };
}
