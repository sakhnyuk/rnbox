// Minimal stand-ins exercise the production ownership checks and Objective-C
// callback installation on macOS. No UIKit behavior is inferred from this test.
#import <objc/runtime.h>
#include "../ios/RNBoxWire.inc"
#define check(...) do { if (!(__VA_ARGS__)) exit(__LINE__); } while (0)
@class UIWindow;
static int moves, safeAreas;
@interface UIView : NSObject
@property(nonatomic, weak) UIWindow *window;
@property(nonatomic) BOOL hidden;
@property(nonatomic) double alpha;
@property(nonatomic) NSArray *subviews;
@end
@implementation UIView
- (instancetype)init {
  if ((self = [super init])) { _alpha = 1; _subviews = @[]; }
  return self;
}
- (BOOL)isDescendantOfView:(UIView *)v { return [v.subviews containsObject:self]; }
- (void)willMoveToWindow:(UIWindow *)w { ++moves; }
@end
@interface RCTViewComponentView : UIView @end
@implementation RCTViewComponentView
- (void)didMoveToWindow { ++safeAreas; }
@end
@interface RCTTextInputComponentView : RCTViewComponentView @end
@implementation RCTTextInputComponentView @end

static const int UIApplicationStateActive = 0, UISceneActivationStateForegroundActive = 0;
@interface UIScene : NSObject
@property(nonatomic) int activationState;
@end
@implementation UIScene @end
@interface UIWindowScene : UIScene
@property(nonatomic) NSArray *windows;
@end
@implementation UIWindowScene @end
@interface UIWindow : UIView
@property(nonatomic, weak) UIWindowScene *windowScene;
@property(nonatomic) UIView *viewIfLoaded;
@end
@implementation UIWindow
- (UIWindow *)rootViewController { return self; }
@end
@interface UIApplication : NSObject
@property(nonatomic) int applicationState;
@property(nonatomic) NSArray *connectedScenes;
@end
@implementation UIApplication
+ (UIApplication *)sharedApplication {
  static UIApplication *app = [UIApplication new];
  return app;
}
@end
static BOOL RCTSurfaceStageIsRunning(int stage) { return stage == 1; }
@protocol RCTSurfaceProtocol
@property(nonatomic) int rootTag, stage;
@end
@interface Surface : NSObject <RCTSurfaceProtocol> @end
@implementation Surface
@synthesize stage, rootTag;
@end
@interface RCTSurfaceHostingProxyRootView : UIView
@property(nonatomic) Surface *surface;
@end
@implementation RCTSurfaceHostingProxyRootView @end

@interface RCTViewRegistry : NSObject
@property(nonatomic) NSDictionary *mounts;
@end
@implementation RCTViewRegistry
- (UIView *)viewForReactTag:(NSNumber *)tag { return _mounts[tag]; }
@end
@interface RCTSurfacePresenter : RCTViewRegistry
@property(nonatomic) NSDictionary *surfaces;
@end
@implementation RCTSurfacePresenter
- (RCTSurfacePresenter *)mountingManager { return self; }
- (RCTSurfacePresenter *)componentViewRegistry { return self; }
- (UIView *)findComponentViewWithTag:(int)tag { return self.mounts[@(tag)]; }
- (Surface *)surfaceForRootTag:(int)tag { return self.surfaces[@(tag)]; }
@end
#include "../ios/RNBoxOwnership.inc"

static RCTSurfaceHostingProxyRootView *root(UIWindow *w, int tag) {
  auto view = [RCTSurfaceHostingProxyRootView new];
  auto mount = [UIView new];
  view.window = mount.window = w;
  view.surface = [Surface new];
  view.surface.rootTag = tag;
  view.surface.stage = 1;
  view.subviews = @[mount];
  return view;
}
int main() {
  @autoreleasepool {
    auto ownership = [RNBoxOwnership new];
    auto scene = [UIWindowScene new];
    auto w = [UIWindow new];
    w.windowScene = scene;
    scene.windows = @[w];
    UIApplication.sharedApplication.connectedScenes = @[scene];
    check([[ownership locate] isEqual:@"NO_ROOT"]);
    auto a = root(w,1), b = root(w,11);
    w.viewIfLoaded = [UIView new];
    w.viewIfLoaded.window = w;
    w.viewIfLoaded.subviews = @[a,b];
    auto registry = [RCTSurfacePresenter new];
    ownership.registry = registry;
    registry.mounts = @{@1:a.subviews[0],@11:b.subviews[0]};
    check([[ownership locate] isEqual:@"AMBIGUOUS_ROOT"]);
    ownership.presenter = registry;
    registry.surfaces = @{@1:b.surface};
    check([[ownership locate] isEqual:@"NO_ROOT"]);
    registry.surfaces = @{@1:a.surface};
    check(![ownership locate]);
    auto first = ownership.identity;
    check(![ownership locate] && [first isEqual:ownership.identity]);
    [a willMoveToWindow:nil];
    check(![ownership locate] && ![first isEqual:ownership.identity]);
    first = ownership.identity;
    a.surface = root(w,1).surface;
    registry.surfaces = @{@1:a.surface};
    check(![ownership locate] && ![first isEqual:ownership.identity]);
    registry.mounts = @{@1:b.subviews[0]};
    check([[ownership locate] isEqual:@"NO_ROOT"]);
    registry.mounts = @{@1:a.subviews[0]};
    ownership.presenter = nil;
    check(![ownership locate]);
    first = ownership.identity;
    [ownership clear:nil];
    check(![ownership locate] && ![first isEqual:ownership.identity]);
    scene.activationState = 1;
    check([[ownership locate] isEqual:@"NO_ROOT"]);
    scene.activationState = 0;
    w.windowScene = nil;
    check([[ownership locate] isEqual:@"NO_ROOT"]);
    w.windowScene = scene;
    auto field = [RCTTextInputComponentView new];
    auto previous = attachment(field);
    [field willMoveToWindow:nil];
    [field willMoveToWindow:w];
    [field didMoveToWindow];
    check(moves == 3 && safeAreas == 1 && ![attachment(field) isEqual:previous]);
    // A plugin replacing the inherited callback must make further actions unavailable.
    SEL selector = @selector(willMoveToWindow:);
    Method method = class_getInstanceMethod(UIView.class,selector);
    check(class_addMethod(field.class,selector,method_getImplementation(method),method_getTypeEncoding(method)));
    check([[ownership locate] isEqual:@"UNSUPPORTED"] && !ownership.identity);
  }
}
