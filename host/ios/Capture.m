#import "Capture.h"
#import "Pixels.h"

// Never infer ownership from UIApplication.connectedScenes or from z-order.
// The session registry supplies the exact window and its scene's idle backdrop.
static BOOL ownsWindow(UIWindow *window, UIWindow *base) {
  UIWindowScene *scene = window.windowScene;
  if (!scene || scene != base.windowScene || scene.activationState != UISceneActivationStateForegroundActive ||
      !window.isKeyWindow || window.hidden || window.alpha != 1 || !window.userInteractionEnabled ||
      (window.rootViewController.view.window != window && !window.rootViewController.presentedViewController)) return NO;
  for (UIWindow *other in scene.windows) {
    if (other == window || other == base || other.hidden || other.alpha == 0) continue;
    if (CGRectIntersectsRect(window.bounds, [window convertRect:other.bounds fromWindow:other])) return NO;
  }
  return YES;
}

static BOOL keyboard(UIWindow *window) {
  CGRect frame = window.keyboardLayoutGuide.layoutFrame;
  return !CGRectIsEmpty(frame) && CGRectGetMinY(frame) < CGRectGetMaxY(window.bounds) - window.safeAreaInsets.bottom;
}

static BOOL busy(UIView *view, BOOL yielding, BOOL visible, NSUInteger depth, NSUInteger *budget) {
  if (!*budget || depth > 256) return YES;
  --*budget;
  if (yielding && view.isFirstResponder) return YES;
  // Hidden refresh controls can animate indefinitely. Still check their responders.
  visible = visible && !view.hidden && view.alpha > 0;
  if (!visible && !yielding) return NO;
  if (visible && view.layer.animationKeys.count) return YES;
  if (visible && [view isKindOfClass:UIScrollView.class]) {
    UIScrollView *scroll = (UIScrollView *)view;
    if (scroll.dragging || scroll.decelerating || scroll.tracking || scroll.zooming) return YES;
  }
  for (UIView *child in view.subviews) if (busy(child, yielding, visible, depth + 1, budget)) return YES;
  return NO;
}

static BOOL moving(UIWindow *window, BOOL yielding) {
  NSUInteger budget = 10000;
  for (UIViewController *vc = window.rootViewController; vc; vc = vc.presentedViewController) {
    if (vc.transitionCoordinator || vc.isBeingPresented || vc.isBeingDismissed) return YES;
  }
  return busy(window, yielding, YES, 0, &budget);
}

BOOL RBCanYield(UIWindow *window, UIWindow *base) {
  return ownsWindow(window, base) && !window.rootViewController.presentedViewController &&
      !keyboard(window) && !moving(window, YES);
}

// Transparent UIKit and RN containers may span the entire window. Inspect
// their sublayers for painted content even when they ignore pointer events.
static BOOL overlaps(CALayer *layer, CALayer *window, CGRect region, NSUInteger depth, NSUInteger *budget) {
  if (!*budget || depth > 256) return YES;
  --*budget;
  if (layer.hidden || layer.opacity == 0) return NO;
  BOOL intersects = CGRectIntersectsRect(region, [layer convertRect:layer.bounds toLayer:window]);
  if (!intersects && layer.masksToBounds) return NO;
  if (intersects && (layer.contents || (layer.backgroundColor && CGColorGetAlpha(layer.backgroundColor) > 0) ||
      layer.borderWidth > 0 || layer.shadowOpacity > 0 || [layer isKindOfClass:CAShapeLayer.class] ||
      [layer isKindOfClass:CAGradientLayer.class] || [(id)layer.delegate isKindOfClass:UIVisualEffectView.class])) return YES;
  for (CALayer *child in layer.sublayers) if (overlaps(child, window, region, depth + 1, budget)) return YES;
  return NO;
}

// Clip in window space, independent of RN's root-relative inspect coordinates.
// A transformed bounding box is unsafe for non-axis-aligned content.
static CGRect visibleRegion(UIWindow *window, UIView *target) {
  if (!target) return window.bounds;
  if (target.window != window) return CGRectNull;
  UIViewController *presented = window.rootViewController.presentedViewController;
  while (presented.presentedViewController) presented = presented.presentedViewController;
  if (presented && ![target isDescendantOfView:presented.view]) return CGRectNull;
  CGRect region = [target convertRect:target.bounds toView:window];
  if (!CGRectContainsRect(window.bounds, region)) return CGRectNull;
  NSUInteger budget = 10000;
  for (UIView *view = target; view && view != window; view = view.superview) {
    CGAffineTransform t = view.transform;
    if (view.hidden || view.alpha <= 0.01 || !CATransform3DIsAffine(view.layer.transform) ||
        t.b || t.c || view.maskView) return CGRectNull;
    if (view.clipsToBounds && !CGRectContainsRect([view convertRect:view.bounds toView:window], region))
      return CGRectNull;
    // Hit testing skips passive overlays. Check visible siblings above each ancestor.
    BOOL above = NO;
    for (UIView *other in view.superview.subviews) {
      if (other == view) { above = YES; continue; }
      if (other.hidden || other.alpha == 0 || other.layer.zPosition < view.layer.zPosition ||
          (!above && other.layer.zPosition == view.layer.zPosition)) continue;
      if (overlaps(other.layer, window.layer, region, 0, &budget)) return CGRectNull;
    }
  }
  if (CGRectIsEmpty(region)) return CGRectNull;
  CGPoint center = CGPointMake(CGRectGetMidX(region), CGRectGetMidY(region));
  UIView *hit = [window hitTest:center withEvent:nil];
  if (!hit || (![hit isDescendantOfView:target] && ![target isDescendantOfView:hit])) return CGRectNull;
  return region;
}

static NSDictionary *metadata(UIWindow *window, NSDictionary *request, RBPixels p) {
  UIUserInterfaceStyle style = window.traitCollection.userInterfaceStyle;
  NSString *appearance = style == UIUserInterfaceStyleDark ? @"dark" :
      style == UIUserInterfaceStyleLight ? @"light" : @"unknown";
  NSMutableDictionary *image = [@{@"revision":request[@"revision"], @"platform":@"ios",
      @"source":@"drawHierarchy", @"osVersion":UIDevice.currentDevice.systemVersion,
      @"appearance":appearance, @"scale":@(p.scale), @"rootWidth":@(p.size.width),
      @"rootHeight":@(p.size.height), @"rect":@{@"x":@(p.crop.origin.x), @"y":@(p.crop.origin.y),
      @"width":@(p.crop.size.width), @"height":@(p.crop.size.height)}} mutableCopy];
  if (request[@"ref"]) image[@"elementId"] = request[@"ref"][@"elementId"];
  return image;
}

// Do not accumulate bitmaps when cancellation wins a race with ImageIO.
static dispatch_semaphore_t encoder(void) {
  static dispatch_semaphore_t slot;
  static dispatch_once_t once;
  dispatch_once(&once, ^{ slot = dispatch_semaphore_create(1); });
  return slot;
}

@interface RBWindowCapture ()
@property(atomic) BOOL cancelled;
@end

@implementation RBWindowCapture {
  __weak id<RBSessionRuntime> _runtime;
  UIWindow *_window;
  UIWindow *_base;
  UIView *_target;
  RBCommand *_command;
  CADisplayLink *_link;
  BOOL (^_validate)(void);
  RBCaptureReply _reply;
  NSNumber *_mounted;
  NSDictionary *_image;
  CGRect _bounds;
  NSArray<RBNode *> *_nodes;
}

- (instancetype)initWithWindow:(UIWindow *)window base:(UIWindow *)base runtime:(id<RBSessionRuntime>)runtime {
  if ((self = [super init])) {
    _window = window;
    _base = base;
    _runtime = runtime;
  }
  return self;
}

- (void)start:(RBCommand *)command target:(UIView *)target validate:(BOOL (^)(void))validate reply:(RBCaptureReply)reply {
  _command = command;
  _target = target;
  _validate = [validate copy];
  _reply = [reply copy];
  _link = [CADisplayLink displayLinkWithTarget:self selector:@selector(tick:)];
  [_link addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];
}

- (void)cancel {
  self.cancelled = YES;
  [_link invalidate];
  _link = nil;
  _reply = nil;
  _validate = nil;
  // Release the UI graph on main even if a cancelled encoder is still retiring.
  _window = nil;
  _base = nil;
  _target = nil;
  _nodes = nil;
}

- (BOOL)pixels:(RBPixels *)p {
  return RBGetPixels(_window.bounds, visibleRegion(_window, _target), _window.windowScene.screen.scale, p);
}

- (BOOL)isCurrent {
  if (self.cancelled || !ownsWindow(_window, _base) || moving(_window, NO) ||
      ![_mounted isEqual:_runtime.mountedRevision] || !CGRectEqualToRect(_bounds, _window.bounds)) return NO;
  RBPixels p;
  return !_image || (!keyboard(_window) && [self pixels:&p] && [_image isEqual:metadata(_window, _command.request, p)]);
}

- (void)tick:(CADisplayLink *)link {
  if (self.cancelled) return;
  [_window layoutIfNeeded];
  if (!ownsWindow(_window, _base)) return _reply(nil, @"Session window inactive or covered");
  if (moving(_window, NO)) {
    _mounted = nil;
    return;
  }
  NSNumber *revision = _runtime.mountedRevision;
  BOOL stable = [revision isEqual:_mounted] && CGRectEqualToRect(_bounds, _window.bounds);
  _bounds = _window.bounds;
  _mounted = revision;
  if (!_command.request[@"revision"]) {
    NSArray<RBNode *> *nodes = _runtime.nodes;
    stable &= nodes && _nodes && nodes.count == _nodes.count;
    for (NSUInteger i = 0; stable && i < nodes.count; i++) stable = [_nodes[i] matches:nodes[i]];
    _nodes = nodes;
  }
  if (!stable || !_validate()) return;
  RBPixels p = {0};
  if (_command.request[@"revision"]) {
    if (keyboard(_window)) return _reply(nil, @"Keyboard overlaps session");
    if (![self pixels:&p]) return _reply(nil, @"Target covered, offscreen or beyond image limits");
    // A cancelled worker may still own its bitmap. Keep the display link
    // alive and revalidate on the next frame within the original deadline.
    if (dispatch_semaphore_wait(encoder(), DISPATCH_TIME_NOW)) return;
  }
  [_link invalidate];
  _link = nil;
  if (!_command.request[@"revision"]) return _reply(@{}, nil);
  _image = metadata(_window, _command.request, p);
  CGContextRef ctx = RBCreateBitmap(p);
  CGImageRef bitmap = NULL;
  if (ctx) {
    UIGraphicsPushContext(ctx);
    BOOL drawn = [_window drawViewHierarchyInRect:_window.bounds afterScreenUpdates:YES];
    UIGraphicsPopContext();
    if (drawn) bitmap = CGBitmapContextCreateImage(ctx);
    CGContextRelease(ctx);
  }
  if (!bitmap || self.cancelled || ![self isCurrent] || !_validate()) {
    if (bitmap) CGImageRelease(bitmap);
    dispatch_semaphore_signal(encoder());
    if (!self.cancelled) _reply(nil, @"Incomplete or unstable window drawing");
    return;
  }
  // Only the immutable bitmap crosses queues. Never read UIKit on the worker.
  NSTimeInterval deadline = _command.deadline;
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
    @autoreleasepool {
      NSData *data = RBEncodePNG(bitmap, ^BOOL{
        return self.cancelled || NSProcessInfo.processInfo.systemUptime >= deadline;
      });
      CGImageRelease(bitmap);
      NSString *png = self.cancelled || NSProcessInfo.processInfo.systemUptime >= deadline
          ? nil : [data base64EncodedStringWithOptions:0];
      dispatch_semaphore_signal(encoder());
      dispatch_async(dispatch_get_main_queue(), ^{
        if (self.cancelled) return;
        if (!png) return self->_reply(nil, @"PNG encoding failed or exceeded 8 MiB");
        self->_reply(@{@"image":self->_image, @"png":png}, nil);
      });
    }
  });
}
@end
