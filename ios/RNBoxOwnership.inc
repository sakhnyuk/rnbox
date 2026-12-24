// Compare attachment epochs even when a view leaves and returns to the
// same parent between two snapshots. Never replace an existing implementation.
// The two process-lifetime blocks capture only a selector and its parent class.
static char attachmentKey;
static void invalidateAttachment(UIView *view) {
  if (objc_getAssociatedObject(view, &attachmentKey))
    objc_setAssociatedObject(view, &attachmentKey, nil, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
}

// Use the inherited willMoveToWindow: on both RN versions. didMoveToWindow
// is owned by RN for TextInput and, since RN 0.89, for safe area updates.
static IMP observeMoves(Class type) {
  SEL selector = @selector(willMoveToWindow:);
  Class parent = class_getSuperclass(type);
  Method inherited = class_getInstanceMethod(parent,selector);
  if (!inherited || class_getInstanceMethod(type,selector) != inherited) return nullptr;
  IMP observer = imp_implementationWithBlock(^(UIView *view, UIWindow *window) {
    invalidateAttachment(view);
    auto original = (void (*)(id, SEL, UIWindow *))class_getMethodImplementation(parent,selector);
    original(view,selector,window);
  });
  if (class_addMethod(type,selector,observer,method_getTypeEncoding(inherited))) return observer;
  imp_removeBlock(observer);
  return nullptr;
}

static BOOL observingMoves() {
  SEL selector = @selector(willMoveToWindow:);
  if (class_getSuperclass(RCTViewComponentView.class) != UIView.class ||
      class_getSuperclass(RCTTextInputComponentView.class) != RCTViewComponentView.class ||
      class_getInstanceMethod(RCTTextInputComponentView.class,selector) !=
          class_getInstanceMethod(RCTViewComponentView.class,selector)) return NO;
  static IMP component = observeMoves(RCTViewComponentView.class);
  static IMP root = observeMoves(RCTSurfaceHostingProxyRootView.class);
  return component && root && class_getMethodImplementation(RCTViewComponentView.class,selector) == component &&
      class_getMethodImplementation(RCTTextInputComponentView.class,selector) == component &&
      class_getMethodImplementation(RCTSurfaceHostingProxyRootView.class,selector) == root;
}

static NSString *attachment(UIView *view) {
  NSString *token = objc_getAssociatedObject(view, &attachmentKey);
  if (!token) {
    token = NSUUID.UUID.UUIDString;
    objc_setAssociatedObject(view, &attachmentKey, token, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
  }
  return token;
}

@interface RNBoxOwnership : NSObject
@property(nonatomic, weak) RCTSurfacePresenter *presenter;
- (NSString *)locate;
- (NSString *)clear:(NSString *)error;
@property(nonatomic, weak) RCTViewRegistry *registry;
@property(nonatomic, weak) UIWindow *window;
@property(nonatomic, copy) NSString *identity;
@end

@implementation RNBoxOwnership {
 @protected
  __weak UIWindowScene *_scene;
  __weak UIView *_root;
  __weak id<RCTSurfaceProtocol> _surface;
  __weak UIView *_mounted;
  NSString *_epoch;
}
- (NSString *)clear:(NSString *)error {
  _identity = nil;
  _window = nil;
  return error;
}
- (NSString *)locate {
  if (UIApplication.sharedApplication.applicationState != UIApplicationStateActive) return [self clear:@"NO_ROOT"];
  RCTSurfaceHostingProxyRootView *found = nil;
  UIView *mount = nil;
  NSUInteger count = 0;
  for (UIScene *scene in UIApplication.sharedApplication.connectedScenes) {
    if (![scene isKindOfClass:UIWindowScene.class] || scene.activationState != UISceneActivationStateForegroundActive) continue;
    for (UIWindow *window in ((UIWindowScene *)scene).windows) {
      UIView *container = window.rootViewController.viewIfLoaded;
      if (window.hidden || window.alpha <= 0.01 || window.windowScene != scene || container.window != window) continue;
      NSMutableArray<UIView *> *stack = [NSMutableArray arrayWithObject:container];
      while (stack.count) {
        if (++count > 10000) return [self clear:@"HOST_ERROR"];
        UIView *view = stack.lastObject;
        [stack removeLastObject];
        if (view.hidden || view.alpha <= 0.01 || view.window != window) continue;
        [stack addObjectsFromArray:view.subviews];
        if (![view isKindOfClass:RCTSurfaceHostingProxyRootView.class]) continue;
        RCTSurfaceHostingProxyRootView *candidate = (id)view;
        id<RCTSurfaceProtocol> surface = candidate.surface;
        if (!surface || !RCTSurfaceStageIsRunning(surface.stage) || surface.rootTag <= 0 || surface.rootTag > INT_MAX) continue;
        if (_presenter && [_presenter surfaceForRootTag:(int)surface.rootTag] != surface) continue;
        UIView *mounted = _presenter ?
          [_presenter.mountingManager.componentViewRegistry findComponentViewWithTag:(int)surface.rootTag] :
          [_registry viewForReactTag:@(surface.rootTag)];
        if (!mounted || mounted.window != window || ![mounted isDescendantOfView:view]) continue;
        if (found) return [self clear:@"AMBIGUOUS_ROOT"];
        found = candidate;
        mount = mounted;
      }
    }
  }
  if (!found) return [self clear:@"NO_ROOT"];
  if (found.class != RCTSurfaceHostingProxyRootView.class || !observingMoves()) return [self clear:@"UNSUPPORTED"];
  NSString *epoch = attachment(found);
  if (!_identity || found != _root || found.window != _window || _window.windowScene != _scene ||
      _surface != found.surface || _mounted != mount || ![epoch isEqual:_epoch]) {
    [self clear:nil];
    _identity = uuid();
    _epoch = epoch;
    _root = found;
    _window = found.window;
    _scene = _window.windowScene;
    _surface = found.surface;
    _mounted = mount;
  }
  return nil;
}
@end
