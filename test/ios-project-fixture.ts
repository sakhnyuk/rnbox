import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const app = `import UIKit
@main class AppDelegate: UIResponder, UIApplicationDelegate {
  func application(_ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
      return true
  }
}`;

const scene = `import React
import React_RCTAppDelegate
import ReactAppDependencyProvider
import UIKit
class SceneDelegate: RCTDefaultReactNativeFactoryDelegate, UIWindowSceneDelegate {
  var window: UIWindow?
  var reactNativeFactory: RCTReactNativeFactory?

  func scene(_ scene: UIScene, willConnectTo session: UISceneSession,
      options connectionOptions: UIScene.ConnectionOptions) {
    guard let windowScene = scene as? UIWindowScene else { return }
    dependencyProvider = RCTAppDependencyProvider()
    reactNativeFactory = RCTReactNativeFactory(delegate: self)
    window = UIWindow(windowScene: windowScene)
    reactNativeFactory?.startReactNative(withModuleName: "Example", in: window,
      connectionOptions: connectionOptions)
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
}`;

export const podfile = "target 'App' do\nconfig = use_native_modules!\nuse_react_native!()\nend";

// JSON as returned by plutil. Keep these tests runnable without an Apple SDK.
export function writeIOSProject(root: string, options: {
  extra?: string; resource?: string; changeScene?: (text: string) => string;
  changeApp?: (text: string) => string; multiple?: boolean; id?: string;
} = {}) {
  const ios = join(root, 'ios');
  const project = join(ios, 'App.xcodeproj');
  mkdirSync(join(project, 'xcshareddata/xcschemes'), { recursive: true });
  mkdirSync(join(ios, 'App'));
  writeFileSync(join(ios, 'Podfile'), podfile);
  writeFileSync(join(ios, 'Podfile.lock'), readFileSync('host/ios/Podfile.lock', 'utf8')
    .replace(/^  - (?:RNScreens|react-native-safe-area-context|RNCAsyncStorage).*\n/gm, ''));
  writeFileSync(join(project, 'xcshareddata/xcschemes/App.xcscheme'), '<BuildableReference BuildableName="App.app"/>');
  writeFileSync(join(ios, 'App/Info.plist'), JSON.stringify({
    RCTNewArchEnabled: true, CFBundleIdentifier: '$(PRODUCT_BUNDLE_IDENTIFIER)',
    UIApplicationSceneManifest: { UIApplicationSupportsMultipleScenes: options.multiple ?? false,
      UISceneConfigurations: { UIWindowSceneSessionRoleApplication: [
        { UISceneDelegateClassName: '$(PRODUCT_MODULE_NAME).SceneDelegate' },
      ] } },
  }));
  const buildSettings = { INFOPLIST_FILE: 'App/Info.plist', PRODUCT_NAME: 'App',
    PRODUCT_BUNDLE_IDENTIFIER: options.id ?? 'example.app' };
  const sources = ['AppDelegate.swift', 'SceneDelegate.swift', ...(options.extra ? [options.extra] : [])];
  const resources = options.resource ? [options.resource] : [];
  const objects: Record<string, unknown> = {
    app: { isa: 'PBXNativeTarget', name: 'App', productType: 'com.apple.product-type.application',
      buildConfigurationList: 'configs', buildPhases: ['sources', 'resources'] },
    configs: { isa: 'XCConfigurationList', buildConfigurations: ['debug', 'release'] },
    debug: { isa: 'XCBuildConfiguration', name: 'Debug', buildSettings },
    release: { isa: 'XCBuildConfiguration', name: 'Release', buildSettings },
    sources: { isa: 'PBXSourcesBuildPhase', files: sources },
    resources: { isa: 'PBXResourcesBuildPhase', files: resources },
  };
  for (const file of [...sources, ...resources]) {
    objects[file] = { isa: 'PBXBuildFile', fileRef: 'ref' + file };
    objects['ref' + file] = { isa: 'PBXFileReference', path: 'App/' + file, sourceTree: '<group>' };
    writeFileSync(join(ios, 'App', file), '');
  }
  writeFileSync(join(ios, 'App/AppDelegate.swift'), options.changeApp?.(app) ?? app);
  writeFileSync(join(ios, 'App/SceneDelegate.swift'), options.changeScene?.(scene) ?? scene);
  writeFileSync(join(project, 'project.pbxproj'), JSON.stringify({ objects }));
}
