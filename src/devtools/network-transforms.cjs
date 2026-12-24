'use strict';

// Worker only. Each hash covers one reviewed source file. Additional hashes
// are variants from Metro Runtime 0.87.4 / 0.88.2, RN 0.89.1 and Expo 59.
// Refuse the entire site on drift, including the corresponding readiness mark.
const { createHash } = require('node:crypto');
const { existsSync, readFileSync, realpathSync } = require('node:fs');
const { dirname, isAbsolute, join, relative, resolve, sep } = require('node:path');
const pins = {
  'react-native/Libraries/Core/setUpXHR.js': ['rnFetch','290697c07f2afc79a8b6a7fdac6cf77bc3d660a68efb4777dee252b533162a9c'],
  'expo/src/winter/runtime.native.ts': ['expoRuntime','c5c4cf20bae6bc0dae0c0432511eebee871f1ae0742cfffa26e7e8a9230d3e87',
    '35e917645edf0497df4626511b132158092a6ac6290032131fed497d9e9f3a81'],
  'expo/build/winter/runtime.native.js': ['expoRuntime','ffe102aa0fa1e5dd6a37d49f1fe814bb7c092c1bba5a3624fe64df9ae03a3264',
    'adff09a18236f9af1dac64abc7fbcfb10757031b94c866ded0ca64e3b21229dc'],
  'expo/src/winter/fetch/fetch.ts': ['expoFetch','f7c7860be4731393b28cdd843cf5eacdd58fd7f36567a3c942773d45d58fe863',
    'ead82c8386116c27ab8c238b19089857afe57fc9bdc6bb891ccf704d0b61dad6'],
  'expo/build/winter/fetch/fetch.js': ['expoFetch','314a79f8ffe10e5fb6b822a2d000331c21539dc9570816bc0db196b62cdf70b4',
    'b30062c18fadb09f02e0b725f2cb2aa2f07ba2398e0e270f28eecfdbd46e0856'],
  'expo/src/winter/fetch/FetchResponse.ts': ['expoResponse','55e24e21de3f7603037711311165a32565ad075280b4e26ebfd7c4ee6ce25681'],
  'expo/build/winter/fetch/FetchResponse.js': ['expoResponse','eb77c2b0b8404149375000d3184d2025b69c2db58a8364bada33bbfe3c89924b'],
  'whatwg-fetch/dist/fetch.umd.js': ['fetch','8c006dece7b95b63787c3ae297593c6bad9386cb8054697d18104177a5f52c87'],
  'whatwg-fetch/fetch.js': ['fetch','5edbcbfbde9540d067d6bbbc9f2747afc4e6323b2a5d38eeaf394bc7261c5447'],
  'react-native/src/setup-env.js': ['setup','f94d5aa7f137425574da86025e97451ea1e5e885626dda2719cba51fc32a5aef'],
  'react-native/Libraries/Core/setUpReactRefresh.js': ['refresh','bc3e165788df91aaf8b9cb169b616cb6ec0feb60df639010e2fc8f15044b2e6b',
    '26005b58e5bf5e83fe9d0c3b36d7efcb2da976fad6ee262de10c6598de788bf9'],
  'react-native/Libraries/Core/setUpReactDevTools.js': ['react','d7f2fc37cc6fdf114e6b9ba54fd00a9a7955ed010ea7906ab597aeba0156c784',
    'e71b72859259b28f83b14213e64800c56da76283ed7d51f58d676b62d468467b'],
  'metro-runtime/src/modules/HMRClient.js': ['hmr','301042c4262b95b15e83f9fbcd897550aa57a1e916c754648327f651a8c223cf',
    '82e78201b9ae2fe21f69f641f03c1d955ce7124f575658a85aa4cb64e0202690'],
  'react-native/src/private/webapis/dom/events/EventTarget.js': ['dom','7474f4be18a11e6de545b28846c75cd143b5b341bc5eb5cc1f9e49407aa9cd46'],
  'react-native/src/private/renderer/events/dispatchNativeEvent.js': ['synthetic','1b473db1db1a2e9e1fb932c1ff252c4d25377427762c836a41bab3f7eb3c76ba',
    '99ad55541afa36f831cf236bb45b1241e34df2470dbc42844f084d90ce587da3'],
  'react-native/Libraries/Pressability/Pressability.js': ['press','e69bf22b5de59c9b5fe61cf97deab986e53f2ec3efd8c855829ff35cbd6a38c1',
    '541acf68550004fd1a35806a6041fc2ffaf66dac775ddf469fbd55c628f4ce09'],
  'react-native/Libraries/Renderer/implementations/ReactFabric-dev.js': ['renderer','18d6fc81760465cebec525cd52e75b159641ccf345f0e38f56d34c054414828c'],
  'react-native/Libraries/Network/XMLHttpRequest.js': ['xhr','933f025b0a803efc91457bd76ef32cddb96a5b9b0e6fc926a71546065a4eda09',
    '0fed093dbc9133729bda04649abbb8a72a275677aaacdb815f623691398ab736'],
  'react-native/Libraries/Network/RCTNetworking.android.js': ['network','0cf21588e1357e057aae3fb932477c22ab8d94dbda624709c622368f51d9e40a',
    '57f8940e83ac006fe0d5ac8c2f9b6c1d9a7cf4bdf4031f6f1264169901efda84'],
  'react-native/Libraries/Network/RCTNetworking.ios.js': ['network','50a770779387c39c0bd68d0b8f40a039a6e53977f9b379e8d775a18685dc5fe8',
    'b2b51aa8fd46ef69489d479e87083e15ce4dbcb11ef6f26a50e20c8ea53e0168'],
};

// Match the innermost installation, including real pnpm store paths. Cheap
// lexical filtering keeps filesystem reads off the ordinary application path.
function installedFile(path) {
  const marker = sep + 'node_modules' + sep;
  const at = path.lastIndexOf(marker);
  return at < 0 ? '' : path.slice(at + marker.length).split(sep).join('/');
}

function verifiedPackage(projectRoot, path, file, src) {
  const real = realpathSync(path);
  if (installedFile(real) !== file) return false;
  const location = relative(realpathSync(projectRoot), real);
  // Above a workspace app only its ancestor dependency trees are eligible.
  if (isAbsolute(location)) return false;
  const parts = location.split(sep);
  if (parts[0] === '..' && parts.find(part => part !== '..') !== 'node_modules') return false;
  const [name, ...within] = file.split('/');
  const root = realpathSync(resolve(path, ...within.map(() => '..')));
  if (join(root, ...within) !== real) return false;
  for (let dir = dirname(real); dir !== root; dir = dirname(dir)) {
    if (existsSync(join(dir, 'package.json'))) return false;
  }
  const manifest = join(root, 'package.json');
  return realpathSync(manifest) === manifest && JSON.parse(readFileSync(manifest, 'utf8')).name === name &&
    readFileSync(real, 'utf8') === src;
}

// Metro owns HMR invalidation and React hook installation.
exports.session = function transform({ filename, src, options }) {
  const { projectRoot, platform, customTransformOptions, dev, type } = options;
  if (dev !== true || ![undefined, 'module'].includes(type) || !['ios', 'android'].includes(platform) ||
      ![undefined, 'client'].includes(customTransformOptions?.environment)) return src;
  const path = resolve(projectRoot, filename);
  const file = installedFile(path);
  if (!Object.hasOwn(pins, file)) return src;
  const [site, hash, variant] = pins[file];
  if (site === 'network' && !file.endsWith('.' + platform + '.js')) return src;
  const trace = 'globalThis.__RNBoxDevTools?.networkHooks';
  const before = src;
  function sub(marker,replacement) {
    if (src.split(marker).length !== 2) throw Error('Unexpected trace site');
    src = src.replace(marker,() => replacement);
  }
  try {
    const digest = createHash('sha256').update(src).digest('hex');
    if ((digest !== hash && digest !== variant) || !verifiedPackage(projectRoot, path, file, src)) return src;
    if (site === 'rnFetch' || site === 'expoRuntime') {
      const rn = site === 'rnFetch';
      const marker = rn ? "polyfillGlobal('fetch', () => require('../Network/fetch').fetch);" :
        file.endsWith('.ts') ? "install('fetch', () => require('./fetch').fetch);" :
          "install('fetch', ()=>require('./fetch').fetch);";
      sub(marker, marker + trace + '?.fetchGetter(' + rn + ');');
      return src;
    }
    if (site === 'expoFetch') {
      // Expo has already resolved Request/init precedence. Capture before the
      // first await, keeping its own async function, receiver and native call.
      const start = 'let abortSubscription';
      sub(start, 'const rnboxEnd = ' + trace + '?.expoBegin(fetch,url,method,body,headers); try { ' + start);
      sub('return response;', 'rnboxEnd?.(response); return response; } catch (error) { rnboxEnd?.(); throw error; }');
      return src + '\n' + trace + '?.expoFetch(fetch);\n';
    }
    if (site === 'expoResponse') {
      // Both json() and text() use this read. Leave stream ownership to Expo.
      sub('return super.text();', 'const pending = super.text(); ' + trace + '?.expoRead(this,pending); return pending;');
      const decoded = 'new TextDecoder().decode(await body.readAsBuffer())';
      sub('return ' + decoded + ';', 'const text = ' + decoded + '; ' + trace + '?.expoText(this,text); return text;');
      sub('return clone;', trace + '?.expoClone(this,clone); return clone;');
      return src;
    }
    if (site === 'fetch') {
      const created = 'var xhr = new XMLHttpRequest()';
      sub(created, created + ';' + trace + '?.delegate(xhr,fetch);');
      return src;
    }
    if (site === 'network') {
      const android = platform === 'android';
      const native = android ? 'NativeNetworkingAndroid' : 'NativeNetworkingIOS';
      // Evaluate getters, body conversion and arguments before opening an attempt.
      // The application call is outside the hook. A throw can never trigger replay.
      sub(native + '.sendRequest(', 'const rnboxModule = ' + native +
        '; const rnboxSend = rnboxModule.sendRequest; const rnboxArgs = [');
      const end = android ? '    );\n    callback(requestId);' : '      callback,\n    );';
      sub(end, (android ? '' : '      callback,\n') + '    ];\n    const rnboxFinish = ' + trace +
        '?.before(callback,' + (android ? 'requestId' : 'undefined') + ',rnboxModule,rnboxSend);' +
        '\n    let rnboxSent = false; try { Reflect.apply(rnboxSend,rnboxModule,rnboxArgs); rnboxSent = true; }' +
        ' finally { rnboxFinish?.(rnboxSent); }' + (android ? '\n    callback(requestId);' : ''));
      return src + '\n' + trace + "?.site('network',RCTNetworking," + native + ');\n';
    }
    if (site === 'renderer') {
      const registration = 'registerEventHandler && registerEventHandler(dispatchEvent);';
      sub(registration,registration + "if(registerEventHandler) " + trace + "?.site('renderer');");
      const start = 'function dispatchEvent(target, topLevelType, nativeEventParam) {';
      sub(start,start + trace + '?.ingress(topLevelType,nativeEventParam);try{');
      const next = '    }\n    function injectInternals(internals) {';
      sub(next,'}finally{' + trace + '?.exit();}' + next);
      sub('        listener(event);',trace + '?.enterListener(event,listener);try{listener(event);}finally{' +
        trace + '?.leaveListener();}');
      return src;
    }
    if (site === 'dom') {
      const call = 'propListener.call(eventTarget, event);';
      sub(call,trace + '?.enterListener(event,propListener,true);try{' + call + '}finally{' + trace + '?.leaveListener();}');
    }
    if (site === 'synthetic') {
      const dispatch = digest === variant ? 'dispatchTrustedEvent(internalTarget, syntheticEvent, true);'
        : 'dispatchTrustedEvent(target, syntheticEvent, true);';
      sub(dispatch,trace + '?.synthetic(payload,syntheticEvent);' + dispatch);
    }
    if (site === 'press') {
      const create = 'this._eventHandlers = this._createEventHandlers();';
      sub(create,create + trace + '?.pressable(this._eventHandlers.onClick);');
      const guarded = 'if (onPress != null && disabled !== true) {\n          onPress(event);';
      sub(guarded,'if (onPress != null && disabled !== true) {\n          const observePress = ' + trace +
        '?.press; if (observePress) observePress(event,onPress,this._eventHandlers?.onClick); else onPress(event);');
    }
    if (site === 'xhr') {
      const state = 'this.readyState = newState;';
      sub(state, state + ' if (newState === this.DONE) ' + trace + '?.response(this);');
      const fn = digest === variant ? '(requestId: number) => this.__didCreateRequest(requestId)'
        : 'this.__didCreateRequest.bind(this)';
      sub(fn + ',', '((fn) => ' + trace + '?.callback(this,fn) ?? fn)(' + fn + '),');
      return src + '\n' + trace + "?.site('xhr',XMLHttpRequest);\n";
    }
    return src + '\n' + trace + "?.site('" + site + "');\n";
  } catch { return before; }
};
