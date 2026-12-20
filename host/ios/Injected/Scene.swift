#if DEBUG && RNBOX_INJECTED
import UIKit

// Only the Debug plist points to this subclass. UIApplicationDelegate has
// already initialized process-wide services when UIKit connects the scene.
final class RNBoxSceneDelegate: SceneDelegate {
  private var host: RBHost?

  override func scene(
    _ scene: UIScene,
    willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    guard RBHost.ownsLaunch() else {
      super.scene(scene, willConnectTo: session, options: connectionOptions)
      return
    }
    guard let scene = scene as? UIWindowScene, let owner = RBHost.attach(to: scene) else { return }
    host = owner
    window = owner.window
  }

  @objc func sceneDidDisconnect(_ scene: UIScene) {
    guard let host else { return }
    host.close()
    self.host = nil
    window = nil
  }
}
#else
#error("Injected sources must be excluded outside Debug")
#endif
