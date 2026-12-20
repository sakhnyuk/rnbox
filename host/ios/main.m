#import "Host.h"

@interface RNBoxScene : UIResponder <UIWindowSceneDelegate>
@property(nonatomic, strong) UIWindow *window;
@end

@implementation RNBoxScene {
  RBHost *_owner;
}

- (void)scene:(UIScene *)scene willConnectToSession:(UISceneSession *)session
    options:(UISceneConnectionOptions *)options {
  if (_owner || ![scene isKindOfClass:UIWindowScene.class]) return;
  _owner = [RBHost attachToScene:(UIWindowScene *)scene];
  self.window = _owner.window;
  if (![RBHost ownsLaunch]) [self scene:scene openURLContexts:options.URLContexts];
}

- (void)scene:(UIScene *)scene openURLContexts:(NSSet<UIOpenURLContext *> *)contexts {
#if DEBUG
  if (contexts.count == 1) [_owner open:contexts.anyObject.URL.absoluteString];
#endif
}

- (void)sceneDidDisconnect:(UIScene *)scene {
  [_owner close];
  _owner = nil;
  self.window = nil;
}
@end

@interface RNBoxApp : UIResponder <UIApplicationDelegate>
@end
@implementation RNBoxApp
@end

int main(int argc, char **argv) {
  @autoreleasepool {
    return UIApplicationMain(argc, argv, nil, NSStringFromClass(RNBoxApp.class));
  }
}
