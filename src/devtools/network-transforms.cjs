'use strict';

// Worker only. Reviewed React Native 0.88.2 and Metro 0.87.3 call sites.
// Refuse the entire site on drift, including the corresponding readiness mark.
const { createHash } = require('node:crypto');
const { readFileSync, realpathSync } = require('node:fs');
const { join, relative, resolve } = require('node:path');
const pins = {
  'react-native/src/setup-env.js': ['setup','f94d5aa7f137425574da86025e97451ea1e5e885626dda2719cba51fc32a5aef'],
  'react-native/Libraries/Core/setUpReactRefresh.js': ['refresh','bc3e165788df91aaf8b9cb169b616cb6ec0feb60df639010e2fc8f15044b2e6b'],
  'react-native/Libraries/Core/setUpReactDevTools.js': ['react','d7f2fc37cc6fdf114e6b9ba54fd00a9a7955ed010ea7906ab597aeba0156c784'],
  'metro-runtime/src/modules/HMRClient.js': ['hmr','301042c4262b95b15e83f9fbcd897550aa57a1e916c754648327f651a8c223cf'],
  'react-native/src/private/webapis/dom/events/EventTarget.js': ['dom','7474f4be18a11e6de545b28846c75cd143b5b341bc5eb5cc1f9e49407aa9cd46'],
  'react-native/src/private/renderer/events/dispatchNativeEvent.js': ['synthetic','1b473db1db1a2e9e1fb932c1ff252c4d25377427762c836a41bab3f7eb3c76ba'],
  'react-native/Libraries/Pressability/Pressability.js': ['press','e69bf22b5de59c9b5fe61cf97deab986e53f2ec3efd8c855829ff35cbd6a38c1'],
  'react-native/Libraries/Renderer/implementations/ReactFabric-dev.js': ['renderer','18d6fc81760465cebec525cd52e75b159641ccf345f0e38f56d34c054414828c'],
  'react-native/Libraries/Network/XMLHttpRequest.js': ['xhr','933f025b0a803efc91457bd76ef32cddb96a5b9b0e6fc926a71546065a4eda09'],
  'react-native/Libraries/Network/RCTNetworking.android.js': ['network','0cf21588e1357e057aae3fb932477c22ab8d94dbda624709c622368f51d9e40a'],
  'react-native/Libraries/Network/RCTNetworking.ios.js': ['network','50a770779387c39c0bd68d0b8f40a039a6e53977f9b379e8d775a18685dc5fe8'],
};
module.exports = function transform({ filename,src,options }, scope) {
  const { projectRoot,platform,dev } = options;
  if (!dev || scope.version !== 4 || scope.platform !== platform) return src;
  const modules = join(projectRoot,'node_modules');
  const path = resolve(projectRoot,filename);
  const file = relative(modules,path);
  if (!Object.hasOwn(pins,file)) return src;
  const [site,hash] = pins[file];
  const correlate = scope.files.includes('network-correlation');
  const transport = scope.policy.networkInspector.routes.some(r => r.extensions?.includes('transport'));
  if (!correlate && ['dom','synthetic','press','renderer','react','refresh'].includes(site)) return src;
  if (site === 'network' && (!transport || !file.endsWith('.' + platform + '.js'))) return src;
  const trace = 'globalThis.__RNBoxDevTools?.trace';
  const before = src;
  function sub(marker,replacement) {
    if (src.split(marker).length !== 2) throw Error('Unexpected trace site');
    src = src.replace(marker,() => replacement);
  }
  try {
    if (realpathSync(path) !== join(realpathSync(modules),file) ||
        createHash('sha256').update(src).digest('hex') !== hash) return src;
    for (const name of ['react-native','metro','metro-runtime']) {
      const version = JSON.parse(readFileSync(join(modules,name,'package.json'),'utf8')).version;
      if (version !== (name === 'react-native' ? '0.88.2' : '0.87.3')) return src;
    }
    let argument = '';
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
      const dispatch = 'dispatchTrustedEvent(target, syntheticEvent, true);';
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
      argument = ',XMLHttpRequest';
      if (transport) {
        sub('this._sent = true;', 'this._sent = true; const traceAttempt = ' + trace + '?.begin(this);');
        sub('this.__didCreateRequest.bind(this),',
          '((fn) => ' + trace + '?.callback(this,traceAttempt,fn) ?? fn)(this.__didCreateRequest.bind(this)),');
        const accepted = 'if (requestId === this._requestId) {\n      if (error) {';
        sub(accepted,'if (requestId === this._requestId) { ' + trace + '?.complete(this,requestId);\n      if (error) {');
      }
    }
    if (site === 'network') {
      argument = platform === 'android' ? ',RCTNetworking,NativeNetworkingAndroid' : ',RCTNetworking';
      if (platform === 'android') {
        // Keep the receiver, method lookup and argument evaluation in source order.
        sub('NativeNetworkingAndroid.sendRequest(',
          'const traceModule = NativeNetworkingAndroid; const traceSend = traceModule.sendRequest; const traceArgs = [');
        sub('    );\n    callback(requestId);','    ];\n    const forward = ' + trace +
          '?.forward(callback,requestId,traceModule,traceSend);\n    if (!forward || !forward(...traceArgs)) Reflect.apply(traceSend,traceModule,traceArgs);' +
          '\n    callback(requestId);');
      }
    }
    if (site === 'hmr') {
      const marker = 'update.added.forEach(inject);';
      sub(marker, 'if (update.added.length || update.modified.length || update.deleted?.length) ' + trace +
        '?.invalidate();\n  ' + marker);
    }
    return src + '\n' + trace + "?.site('" + site + "'" + argument + ');\n';
  } catch { return before; }
};
