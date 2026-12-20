#import <UIKit/UIKit.h>
#import <React/RCTDevLoadingViewSetEnabled.h>
#import <React/RCTBundleURLProvider.h>
#import <React/RCTRedBoxSetEnabled.h>
#import "Connection.h"
#import "Runtime.h"

#import "Host.h"
#import "Launch.h"

@implementation RBHost {
  RBConnection *_connection;
}

+ (RBLaunch *)launch {
  // Scene callbacks run on the main thread. Disconnect never re-arms this gate.
  static RBLaunch *launch;
  if (!launch) {
    NSArray *arguments = @[];
#if DEBUG
    arguments = NSProcessInfo.processInfo.arguments;
#endif
    launch = [[RBLaunch alloc] initWithArguments:arguments directory:NSTemporaryDirectory()];
  }
  return launch;
}

+ (BOOL)ownsLaunch {
  return self.launch.automated;
}

+ (instancetype)attachToScene:(UIWindowScene *)scene {
  if (![self.launch claim]) return nil;
  RBHost *owner = [self new];
  [owner mount:scene];
  NSString *link = [self.launch takeLink];
  if (link) [owner open:link];
  return owner;
}

- (void)mount:(UIWindowScene *)scene {
  // The DevLoadingView overlay is process-wide, including loads for hidden sessions.
  RCTDevLoadingViewSetEnabled(NO);
  RCTRedBoxSetEnabled(NO);
  RCTBundleURLProviderAllowPackagerServerAccess(NO);
  _window = [[UIWindow alloc] initWithWindowScene:scene];
  UIViewController *idle = [UIViewController new];
  idle.view.backgroundColor = UIColor.systemBackgroundColor;
  UILabel *label = [[UILabel alloc] initWithFrame:idle.view.bounds];
  label.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
  label.text = @"RNBox";
  label.textAlignment = NSTextAlignmentCenter;
  label.font = [UIFont preferredFontForTextStyle:UIFontTextStyleTitle1];
  [idle.view addSubview:label];
  self.window.rootViewController = idle;
  [self.window makeKeyAndVisible];

  __weak UIWindow *base = self.window;
  _connection = [[RBConnection alloc] initWithMake:^id<RBSessionRuntime>(NSURL *url, NSString *component, RBStorage *storage) {
    return RBMakeReactRuntime(base, url, component, storage);
  }];
}

- (void)open:(NSString *)link {
  [_connection open:link];
}

- (void)close {
  [_connection close];
  _connection = nil;
  _window = nil;
}
@end
