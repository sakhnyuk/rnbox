import { DiagnosticError, issueFor } from '../diagnostics.js';

export function unsupported(reason: string, hint = 'Используйте стандартный проект React Native с одним target без ручной интеграции.') {
  return new DiagnosticError(issueFor('ios', 'project', 'PROJECT_INCOMPATIBLE', reason, hint));
}

// The injected subclass bypasses the ordinary factory only for RNBox launches.
// Recognize the supported RN scene, including the order of initialization.
// Reject extra hooks, conditional overrides and alternative providers.
function compact(text: string) {
  // Preserve space inside string literals and separators between identifiers.
  const tokens = text.match(/"[^"\n]*"|\/\/[^\n]*|\w+|\S/g) ?? [];
  return tokens.filter(token => !token.startsWith('//')).join(' ');
}

export function checkScene(text: string, component: string) {
  const source = compact(text);
  const expected = compact(`
    class SceneDelegate: RCTDefaultReactNativeFactoryDelegate, UIWindowSceneDelegate {
      var window: UIWindow?
      var reactNativeFactory: RCTReactNativeFactory?
      func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }
        dependencyProvider = RCTAppDependencyProvider()
        reactNativeFactory = RCTReactNativeFactory(delegate: self)
        window = UIWindow(windowScene: windowScene)
        reactNativeFactory?.startReactNative(withModuleName: "${component}", in: window, connectionOptions: connectionOptions)
      }
      func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        RCTLinkingManager.scene(scene, openURLContexts: URLContexts)
      }
      func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        RCTLinkingManager.scene(scene, continue: userActivity)
      }
      override func bundleURL() -> URL? {
        #if DEBUG
        RCTBundleURLProvider.sharedSettings().jsBundleURL(forBundleRoot: "index")
        #else
        Bundle.main.url(forResource: "main", withExtension: "jsbundle")
        #endif
      }
    }`);
  const menu = compact(`
    #if DEBUG
    let devMenuConfiguration = RCTDevMenuConfiguration(
      devMenuEnabled: true, shakeGestureEnabled: true, keyboardShortcutsEnabled: true)
    reactNativeFactory?.devMenuConfiguration = devMenuConfiguration
    #endif`);
  if (!/^[\w.-]+$/.test(component) || !source.includes(compact('dependencyProvider=RCTAppDependencyProvider()')) ||
      !source.includes(compact('reactNativeFactory=RCTReactNativeFactory(delegate:self)'))) {
    throw unsupported('Не подтверждены фабрика React Native и dependency provider.',
      'Используйте RCTReactNativeFactory(delegate: self) и сгенерированный RCTAppDependencyProvider.');
  }
  const body = source.replace(/^(?:import (?:React_RCTAppDelegate|ReactAppDependencyProvider|React|UIKit) )+/, '');
  const start = compact('reactNativeFactory?.startReactNative');
  if (body !== expected && body !== expected.replace(start, menu + ' ' + start)) {
    throw unsupported('Не подтверждён жизненный цикл Swift SceneDelegate.',
      'Проверьте окно, имя компонента, единственный startReactNative, bundleURL и отсутствие дополнительных обработчиков сцены.');
  }
}

export function checkEntry(text: string) {
  const body = compact(text).replace(/^(?:import \w+ )+/, '');
  const prefix = compact(`
    @main class AppDelegate: UIResponder, UIApplicationDelegate {
      func application(_ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {`);
  const launch = body.slice(prefix.length).trim();
  if (!body.startsWith(prefix) || !launch.endsWith('true } }') ||
      /@ main|\b(?:func|class|extension|scene|UIApplicationMain)\b|Factory|Provider|startReactNative|# if/.test(launch)) {
    throw unsupported('Не подтверждена точка входа Swift AppDelegate.',
      'Используйте один @main и штатное создание сцены. Инициализация приложения допустима в didFinishLaunchingWithOptions.');
  }
  return launch !== 'true } }' && launch !== 'return true } }';
}
