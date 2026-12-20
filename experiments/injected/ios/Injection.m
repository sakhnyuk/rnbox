#if !DEBUG
#error Injection must be excluded from non-Debug builds
#endif

#import "Injection.h"
#import "Connection.h"
#import "Runtime.h"
#import <React/RCTDevLoadingViewSetEnabled.h>
#import <React/RCTBundleURLProvider.h>
#import <React/RCTRedBoxSetEnabled.h>

@implementation RelayInjection {
  RBConnection *_connection;
}

+ (instancetype)connectToWindow:(UIWindow *)window {
  // UIKit invokes scene delegates on the main thread. Never mix factories
  // or consume another handshake after the first scene chose a mode.
  static BOOL decided, injected;
  if (decided) return injected ? [self new] : nil;
  decided = YES;
  NSString *path = [NSTemporaryDirectory() stringByAppendingPathComponent:@"rnbox-connect.once"];
  NSFileManager *fs = NSFileManager.defaultManager;
  NSDictionary *attrs = [fs attributesOfItemAtPath:path error:nil];
  NSString *link = [NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil];
  if (!attrs || ![fs removeItemAtPath:path error:nil]) return nil;
  NSDate *modified = attrs.fileModificationDate;
  if (!link || !modified || fabs(modified.timeIntervalSinceNow) > 60 || !RBConnectionRequest(link)) return nil;
  injected = YES;

  // These switches affect every runtime in this process. Enable them only
  // on the dedicated connection path, before the first session can mount.
  RCTDevLoadingViewSetEnabled(NO);
  RCTRedBoxSetEnabled(NO);
  RCTBundleURLProviderAllowPackagerServerAccess(NO);
  UIViewController *idle = [UIViewController new];
  idle.view.backgroundColor = UIColor.systemBackgroundColor;
  window.rootViewController = idle;
  [window makeKeyAndVisible];

  RelayInjection *owner = [self new];
  __weak UIWindow *base = window;
  owner->_connection = [[RBConnection alloc] initWithMake:^id<RBSessionRuntime>(NSURL *url, NSString *component, RBStorage *storage) {
    return RBMakeReactRuntime(base, url, component, storage);
  }];
  [owner->_connection open:link];
  return owner;
}

- (void)close {
  [_connection close];
  _connection = nil;
}
@end
