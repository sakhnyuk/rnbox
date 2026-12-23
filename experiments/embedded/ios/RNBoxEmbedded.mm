#if DEBUG
#import "RNBoxEmbedded.h"
#import "RNBoxConnection.h"
#import <objc/runtime.h>
#import <React/RCTBackedTextInputDelegate.h>
#import <React/RCTBackedTextInputViewProtocol.h>
#import <React/RCTBridgeModule.h>
#import <React/RCTComponentViewRegistry.h>
#import <React/RCTFabricSurface.h>
#import <React/RCTInvalidating.h>
#import <React/RCTMountingManager.h>
#import <React/RCTParagraphComponentView.h>
#import <React/RCTSurfaceHostingProxyRootView.h>
#import <React/RCTSurfacePresenter.h>
#import <React/RCTTextInputComponentView.h>
#import <React/RCTViewComponentView.h>
#import <React-RCTAppDelegate/RCTReactNativeFactory.h>
#import <React-RCTAppDelegate/RCTRootViewFactory.h>
#import <ReactCommon/RCTHost.h>

// Accessed only on main. No key-window fallback, no ownership of the app's host.
@interface RNBoxScene : NSObject
@property(nonatomic, weak) UIWindow *window;
@property(nonatomic, weak) RCTReactNativeFactory *factory;
@end
@implementation RNBoxScene
@end

static NSMapTable<UIScene *, RNBoxScene *> *scenes;
#if RNBOX_TRACE
static void detachTrace(RNBoxScene *scene);
#endif

void RNBoxEmbeddedAttach(UIWindowScene *scene, UIWindow *window, NSObject *factory) {
  if (!scenes) scenes = [NSMapTable weakToStrongObjectsMapTable];
  if (!scene || scene != window.windowScene || ![factory isKindOfClass:RCTReactNativeFactory.class]) return;
  RNBoxScene *entry = [RNBoxScene new];
  entry.window = window;
  entry.factory = (RCTReactNativeFactory *)factory;
  [scenes setObject:entry forKey:scene];
}

void RNBoxEmbeddedDetach(UIScene *scene) {
#if RNBOX_TRACE
  detachTrace([scenes objectForKey:scene]);
#endif
  [scenes removeObjectForKey:scene];
}

static NSString *json(id value) {
  NSData *data = [NSJSONSerialization dataWithJSONObject:value options:0 error:nil];
  if (!data || data.length > 1024 * 1024 - 512) return nil;
  return [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
}

static NSDictionary *object(NSString *value, NSUInteger limit) {
  if (![value isKindOfClass:NSString.class] || value.length > limit) return nil;
  NSData *data = [value dataUsingEncoding:NSUTF8StringEncoding];
  if (!data || data.length > limit) return nil;
  id result = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
  return [result isKindOfClass:NSDictionary.class] ? result : nil;
}

static BOOL label(NSString *s) {
  return s.length <= 256 && [s stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet].length;
}

static BOOL secret(UIView<UITextInput> *field) {
  NSString *kind = field.textContentType;
  if (@available(iOS 17, *)) {
    if ([kind isEqual:UITextContentTypeCreditCardSecurityCode] ||
        [kind isEqual:UITextContentTypeCreditCardExpiration] ||
        [kind isEqual:UITextContentTypeCreditCardExpirationMonth] ||
        [kind isEqual:UITextContentTypeCreditCardExpirationYear]) return YES;
  }
  return field.secureTextEntry || [kind isEqual:UITextContentTypeCreditCardNumber] ||
      [kind isEqual:UITextContentTypePassword] ||
      [kind isEqual:UITextContentTypeNewPassword] || [kind isEqual:UITextContentTypeOneTimeCode];
}

// Compare attachment epochs even when a view leaves and returns to the
// same parent between two snapshots. Never replace an existing implementation.
// The two process-lifetime blocks capture only a selector and a function pointer.
static char attachmentKey;
static void invalidateAttachment(UIView *view) {
  if (objc_getAssociatedObject(view, &attachmentKey))
    objc_setAssociatedObject(view, &attachmentKey, nil, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
}

static IMP observeMoves(Class type, SEL selector = @selector(didMoveToWindow)) {
  Method inherited = class_getInstanceMethod(class_getSuperclass(type), selector);
  if (!inherited || class_getInstanceMethod(type, selector) != inherited) return nullptr;
  IMP observer;
  if (selector == @selector(willMoveToWindow:)) {
    // RN 0.89 adds its own didMoveToWindow for safe area updates. Both stock
    // component classes must still inherit willMoveToWindow: from UIView.
    if (type != RCTViewComponentView.class || class_getSuperclass(type) != UIView.class ||
        class_getSuperclass(RCTTextInputComponentView.class) != type ||
        class_getInstanceMethod(RCTTextInputComponentView.class, selector) != inherited ||
        class_getInstanceMethod(type, @selector(didMoveToWindow)) ==
            class_getInstanceMethod(UIView.class, @selector(didMoveToWindow))) return nullptr;
    auto original = (void (*)(id, SEL, UIWindow *))method_getImplementation(inherited);
    observer = imp_implementationWithBlock(^(UIView *view, UIWindow *window) {
      invalidateAttachment(view);
      original(view, selector, window);
    });
  } else if (selector == @selector(didMoveToWindow)) {
    auto original = (void (*)(id, SEL))method_getImplementation(inherited);
    observer = imp_implementationWithBlock(^(UIView *view) {
      invalidateAttachment(view);
      original(view, selector);
    });
  } else {
    return nullptr;
  }
  if (class_addMethod(type, selector, observer, method_getTypeEncoding(inherited))) return observer;
  imp_removeBlock(observer);
  return nullptr;
}

static BOOL observingMoves() {
  static SEL const componentSelector = @selector(didMoveToWindow);
  static IMP component = observeMoves(RCTViewComponentView.class, componentSelector);
  static IMP root = observeMoves(RCTSurfaceHostingProxyRootView.class);
  return component && root && class_getMethodImplementation(RCTViewComponentView.class, componentSelector) == component &&
      (componentSelector != @selector(willMoveToWindow:) ||
       class_getMethodImplementation(RCTTextInputComponentView.class, componentSelector) == component) &&
      class_getMethodImplementation(RCTSurfaceHostingProxyRootView.class, @selector(didMoveToWindow)) == root;
}

static NSString *attachment(UIView *view) {
  NSString *token = objc_getAssociatedObject(view, &attachmentKey);
  if (!token) {
    token = NSUUID.UUID.UUIDString;
    objc_setAssociatedObject(view, &attachmentKey, token, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
  }
  return token;
}

static BOOL clickable(UIView *view) {
  using namespace facebook::react;
  if (![view isKindOfClass:RCTViewComponentView.class]) return NO;
  auto props = std::static_pointer_cast<const ViewProps>(((RCTViewComponentView *)view).props);
  return props && props->events[ViewEvents::Offset::Click] &&
      !(props->accessibilityState && props->accessibilityState->disabled);
}

@interface RNBoxNode : NSObject
@property(nonatomic, weak) UIView *view;
@property(nonatomic, weak) UIView *parent;
@property(nonatomic, copy) NSString *attachment;
@property(nonatomic) CGRect visible;
@property(nonatomic, weak) UIView<UITextInput> *input;
@property(nonatomic, strong) NSDictionary *data;
@end
@implementation RNBoxNode {
 @public
  std::weak_ptr<const facebook::react::EventEmitter> emitter;
}
@end

struct Snapshot {
  RCTComponentViewRegistry *registry;
  NSString *root;
  NSMapTable<UIView *, RNBoxNode *> *previous;
  NSMapTable<UIView *, RNBoxNode *> *current;
  NSMutableArray<NSDictionary *> *nodes;
  BOOL testData;
};

// Emit a single logical field per TextInput. Never walk UIKit text internals
// or use aggregated accessibility labels as text.
static BOOL collect(Snapshot &s, UIView *view, int depth, BOOL hidden, BOOL blocked, CGRect clip) {
  if (depth > 256 || s.nodes.count >= 10000) return NO;
  BOOL fabric = view.tag > 0 && view.tag <= INT_MAX && [s.registry findComponentViewWithTag:(int)view.tag] == view;
  BOOL wrapper = [view isKindOfClass:RCTTextInputComponentView.class];
  BOOL field = [view isKindOfClass:UITextField.class] || [view isKindOfClass:UITextView.class];
  UIView<UITextInput> *input = field ? (id)view : wrapper ? (id)((RCTTextInputComponentView *)view).accessibilityElement : nil;
  if (wrapper && (![input conformsToProtocol:@protocol(UITextInput)] || ![input isDescendantOfView:view])) return NO;
  UIView *target = input ?: view;
  hidden |= view.hidden || view.alpha <= 0.01 || target.hidden || target.alpha <= 0.01;
  blocked |= !view.userInteractionEnabled || !target.userInteractionEnabled ||
      (view.accessibilityTraits & UIAccessibilityTraitNotEnabled) ||
      ([target isKindOfClass:UIControl.class] && !((UIControl *)target).enabled);
  if ([input conformsToProtocol:@protocol(RCTBackedTextInputViewProtocol)] &&
      ![(id<RCTBackedTextInputViewProtocol>)input isEditable]) blocked = YES;
  CGRect frame = [target convertRect:target.bounds toView:view.window];
  CGRect visible = CGRectIntersection(frame, clip);
  NSString *identifier = target.accessibilityIdentifier ?: view.accessibilityIdentifier;
  NSMutableDictionary *data = [@{@"root": s.root, @"type": NSStringFromClass(view.class),
    @"visibility": hidden || CGRectIsEmpty(visible) ? @"hidden" : @"unknown", @"enabled": blocked ? @"no" : @"unknown"} mutableCopy];
  if (fabric) data[@"tag"] = @(view.tag);
  if (label(identifier)) data[@"testID"] = identifier;
  if (input) {
    data[@"secure"] = @(secret(input));
    if (s.testData && !secret(input)) {
      NSString *value = [(id)input attributedText].string ?: @"";
      if (value.length <= 2048) data[@"value"] = value;
    }
  } else if (s.testData && [view isKindOfClass:RCTParagraphComponentView.class]) {
    NSString *text = ((RCTParagraphComponentView *)view).attributedText.string;
    if (text && text.length <= 2048) data[@"text"] = text;
  } else if (s.testData && [view isKindOfClass:UILabel.class]) {
    NSString *text = ((UILabel *)view).text;
    if (text && text.length <= 2048) data[@"text"] = text;
  }

  RNBoxNode *prior = [s.previous objectForKey:view];
  RNBoxNode *entry = [RNBoxNode new];
  entry.view = view;
  entry.visible = visible;
  entry.parent = view.superview;
  entry.input = input;
  // Only the stock classes have a verified window callback chain.
  if (fabric && (view.class == RCTViewComponentView.class || view.class == RCTTextInputComponentView.class)) {
    entry.attachment = attachment(view);
    entry->emitter = [(RCTViewComponentView *)view touchEventEmitterAtPoint:CGPointZero];
  }
  BOOL same = prior && [entry.attachment isEqual:prior.attachment] && prior.parent == view.superview && prior.input == input &&
      [prior.data[@"root"] isEqual:s.root] && [prior.data[@"tag"] isEqual:data[@"tag"]] &&
      [prior.data[@"testID"] isEqual:data[@"testID"]] && !entry->emitter.expired() &&
      prior->emitter.lock() == entry->emitter.lock();
  data[@"element"] = same ? prior.data[@"element"] : NSUUID.UUID.UUIDString;
  entry.data = data;
  [s.current setObject:entry forKey:view];
  [s.nodes addObject:data];
  if (!input) for (UIView *child in view.subviews) {
    if (!collect(s, child, depth + 1, hidden, blocked, view.clipsToBounds ? visible : clip)) return NO;
    if ([[s.current objectForKey:child].data[@"secure"] boolValue]) {
      data[@"secure"] = @YES;
      [data removeObjectForKey:@"text"];
      [data removeObjectForKey:@"value"];
    }
  }
  return YES;
}

static BOOL reachable(RNBoxNode *node) {
  UIView *view = node.view;
  UIWindow *window = view.window;
  if (!window || [node.data[@"enabled"] isEqual:@"no"] || [node.data[@"visibility"] isEqual:@"hidden"]) return NO;
  CGPoint center = CGPointMake(CGRectGetMidX(node.visible), CGRectGetMidY(node.visible));
  UIView *hit = [window hitTest:center withEvent:nil];
  for (; hit; hit = hit.superview) {
    if (hit == view || hit == node.input) return YES;
    if ([hit isKindOfClass:UIControl.class] || clickable(hit)) return NO;
  }
  return NO;
}

static NSString *signals(NSString *changed, NSString *confirmed) {
  return json(@{@"method": @"native", @"handlerDelivered": @"unknown",
                @"changeObserved": changed, @"nativeConfirmed": confirmed});
}

static NSString *replaceText(id<RCTBackedTextInputViewProtocol> input, NSString *value) {
  NSString *before = input.attributedText.string ?: @"";
  if ([before isEqual:value]) return signals(@"no", @"yes");
  id<RCTBackedTextInputDelegate> delegate = input.textInputDelegate;
  NSString *replacement = [delegate textInputShouldChangeText:value inRange:NSMakeRange(0, before.length)];
  if (replacement && ![before isEqual:replacement]) {
    // UITextView setters can synchronously notify the delegate. Deliver one
    // actual change through Fabric for both single- and multi-line fields.
    @try {
      input.textInputDelegate = nil;
      input.attributedText = [[NSAttributedString alloc] initWithString:replacement attributes:input.defaultTextAttributes];
    } @finally {
      input.textInputDelegate = delegate;
    }
    if (![before isEqual:input.attributedText.string ?: @""]) [delegate textInputDidChange];
  }
  NSString *after = input.attributedText.string ?: @"";
  return signals([before isEqual:after] ? @"no" : @"yes", [value isEqual:after] ? @"yes" : @"no");
}

#if RNBOX_TRACE
#include "RNBoxTrace.inc"
#endif
@interface RNBoxDevToolsBridge : NSObject <RCTBridgeModule, RCTInvalidating>
#if RNBOX_TRACE
@property(atomic, strong) RNBoxTrace *trace;
@property(nonatomic, strong) RCTCallInvoker *callInvoker;
#endif
@end

@implementation RNBoxDevToolsBridge {
  NSString *_runtime;
  __weak RNBoxScene *_scene;
  __weak UIView *_root;
  __weak RCTSurfacePresenter *_presenter;
  NSString *_rootID;
  NSString *_rootAttachment;
  NSDictionary *_issuedOwner;
  NSDictionary *_pendingOwner;
  NSMapTable<UIView *, RNBoxNode *> *_nodes;
  BOOL _ready;
  BOOL _invalid;
  NSString *_pending;
  NSTimeInterval _deadline;
  dispatch_source_t _timer;
  RCTPromiseResolveBlock _resolve;
  RCTPromiseRejectBlock _reject;
}

RCT_EXPORT_MODULE(RNBoxDevToolsBridge)
@synthesize callableJSModules = _callableJSModules;
@synthesize moduleRegistry = _moduleRegistry;

+ (BOOL)requiresMainQueueSetup { return NO; }
- (dispatch_queue_t)methodQueue { return dispatch_get_main_queue(); }

- (instancetype)init {
  if ((self = [super init])) _runtime = NSUUID.UUID.UUIDString;
  return self;
}

#if RNBOX_TRACE
RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(traceCommand:(NSString *)text) {
  @try { return [self.trace command:text] ?: @"false"; }
  @catch (NSException *) { [self.trace invalidate]; return @"false"; }
}
#if RNBOX_TRANSPORT
RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(traceOpen:(NSString *)captureId generation:(double)generation
    epoch:(NSString *)epoch attempt:(double)attempt routeIndex:(double)routeIndex remainingMs:(double)remainingMs) {
  @try {
    return @([self.trace attempt:@"open" fields:@{@"captureId":captureId, @"generation":@(generation), @"epoch":epoch,
             @"attempt":@(attempt), @"routeIndex":@(routeIndex), @"remainingMs":@(remainingMs)}]);
  } @catch (NSException *) { [self.trace invalidate]; return @NO; }
}

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(traceConfirm:(NSString *)captureId generation:(double)generation
    epoch:(NSString *)epoch attempt:(double)attempt rid:(double)rid) {
  @try {
    return @([self.trace attempt:@"confirm" fields:@{@"captureId":captureId, @"generation":@(generation), @"epoch":epoch,
             @"attempt":@(attempt), @"rid":@(rid)}]);
  } @catch (NSException *) { [self.trace invalidate]; return @NO; }
}
#endif
#endif
- (NSDictionary *)constantsToExport {
  NSMutableDictionary *constants = [RNBoxConnection() mutableCopy];
  constants[@"runtime"] = _runtime;
  constants[@"capabilities"] = @[@"inspect", @"press", @"fill", @"owners"];
#if RNBOX_TRACE
  [self.trace constants:constants];
#endif
  return constants;
}

- (NSString *)inspect:(NSArray **)result {
  RNBoxScene *found = nil;
  UIView *root = nil;
  RCTSurfacePresenter *presenter = nil;
  for (UIWindowScene *scene in scenes) {
    RNBoxScene *entry = [scenes objectForKey:scene];
    UIWindow *window = entry.window;
    RCTHost *host = entry.factory.rootViewFactory.reactHost;
    if (scene.activationState != UISceneActivationStateForegroundActive || window.windowScene != scene ||
        !host || host.moduleRegistry != self.moduleRegistry ||
        [host.moduleRegistry moduleForName:"RNBoxDevToolsBridge" lazilyLoadIfNecessary:NO] != self) continue;
    UIView *container = window.rootViewController.viewIfLoaded;
    if (container.window != window) continue;
    NSMutableArray<UIView *> *stack = [NSMutableArray arrayWithObject:container];
    NSUInteger seen = 0;
    while (stack.count) {
      if (++seen > 10000) return @"HOST_ERROR";
      UIView *view = stack.lastObject;
      [stack removeLastObject];
      [stack addObjectsFromArray:view.subviews];
      if (![view isKindOfClass:RCTSurfaceHostingProxyRootView.class]) continue;
      id<RCTSurfaceProtocol> surface = ((RCTSurfaceHostingProxyRootView *)view).surface;
      if (!surface || !RCTSurfaceStageIsRunning(surface.stage) ||
          [host.surfacePresenter surfaceForRootTag:(int)surface.rootTag] != surface) continue;
      if (found) return @"AMBIGUOUS_ROOT";
      found = entry;
      root = view;
      presenter = host.surfacePresenter;
    }
  }
  if (!found) return @"NO_ROOT";
  if (root.class != RCTSurfaceHostingProxyRootView.class || !observingMoves()) return @"UNSUPPORTED";
  NSString *epoch = attachment(root);
  if (found != _scene || root != _root || presenter != _presenter || ![epoch isEqual:_rootAttachment]) {
    _rootAttachment = epoch;
    _scene = found;
    _root = root;
    _presenter = presenter;
    _rootID = NSUUID.UUID.UUIDString;
  }
  Snapshot s{presenter.mountingManager.componentViewRegistry, _rootID, _nodes,
             [NSMapTable weakToStrongObjectsMapTable], [NSMutableArray new],
             [RNBoxConnection()[@"policy"][@"testData"] boolValue]};
  if (!collect(s, root, 0, root.window.hidden || root.window.alpha <= 0.01, !root.window.userInteractionEnabled, root.window.bounds))
    return @"HOST_ERROR";
  _nodes = s.current;
#if RNBOX_PRESS
  self.trace.surface = _rootID;
#endif
  *result = s.nodes;
  return nil;
}

- (NSString *)validate:(NSDictionary *)ref node:(RNBoxNode **)result {
  if (![_runtime isEqual:ref[@"runtime"]]) return @"STALE_REF";
  NSArray *snapshot = nil;
  NSString *error = [self inspect:&snapshot];
  if (error) {
    _nodes = nil;
    return error;
  }
  RNBoxNode *match = nil;
  for (RNBoxNode *node in _nodes.objectEnumerator) {
    if (![node.data[@"testID"] isEqual:ref[@"testID"]]) continue;
    if (match) return @"AMBIGUOUS";
    match = node;
  }
  NSDictionary *data = match.data;
  if (!match || ![data[@"element"] isEqual:ref[@"element"]] || ![data[@"root"] isEqual:ref[@"root"]] ||
      ![data[@"tag"] isEqual:ref[@"tag"]]) return @"STALE_REF";
  if ([data[@"secure"] boolValue]) return @"SECURE";
  if (!match.view.window || match.view.window != _scene.window || match->emitter.expired()) return @"STALE_REF";
  if (result) *result = match;
  return nil;
}

RCT_EXPORT_METHOD(execute:(NSString *)op ref:(NSString *)reference value:(NSString *)value
                  resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject) {
  @try {
    _issuedOwner = nil;
    if (_invalid) return reject(@"DISCONNECTED", @"DISCONNECTED", nil);
    if (![RNBoxConnection()[@"policy"][@"capabilities"] containsObject:op] ||
        ![@[@"inspect", @"owners", @"react", @"press", @"fill"] containsObject:op])
      return reject(@"UNSUPPORTED", @"UNSUPPORTED", nil);
    if ([op isEqual:@"inspect"]) {
      NSArray *snapshot = nil;
      NSString *error = [self inspect:&snapshot];
      if (error) {
        _nodes = nil;
        return reject(error, error, nil);
      }
      NSString *encoded = json(snapshot);
      if (!encoded) return reject(@"HOST_ERROR", @"HOST_ERROR", nil);
      return resolve(encoded);
    }
#if RNBOX_TRACE
    NSDictionary *proof = nil;
    if ([op isEqual:@"press"] && ![value isEqual:@""]) {
      proof = reserveClick(self.trace, value);
      if (!proof) return reject(@"STALE_REF", @"STALE_REF", nil);
    }
#endif
    NSDictionary *ref = object(reference, 16384);
    RNBoxNode *match = nil;
    NSString *error = [self validate:ref node:&match];
    if (error) return reject(error, error, nil);
    if ([op isEqual:@"owners"] || [op isEqual:@"react"]) {
      if ([op isEqual:@"owners"]) _issuedOwner = ref;
      return resolve(match.data[@"tag"]);
    }
    if (!reachable(match)) return reject(@"NOT_ACTIONABLE", @"NOT_ACTIONABLE", nil);
    if ([op isEqual:@"press"]) {
      if (!clickable(match.view)) return reject(@"NOT_ACTIONABLE", @"NOT_ACTIONABLE", nil);
      auto emitter = match->emitter.lock();
      if (!emitter) return reject(@"STALE_REF", @"STALE_REF", nil);
#if RNBOX_TRACE
      if (proof) {
        if (!issueTraceClick(self.trace, proof, _rootID, *emitter, match.view.tag, resolve))
          return reject(@"STALE_REF", @"STALE_REF", nil);
        return;
      }
#endif
      emitter->dispatchEvent("click", facebook::react::EventEmitter::defaultPayloadFactory(),
                             facebook::react::RawEvent::Category::Discrete);
      return resolve(signals(@"unknown", @"unknown"));
    }
    id<RCTBackedTextInputViewProtocol> input = (id)match.input;
    if (![input conformsToProtocol:@protocol(RCTBackedTextInputViewProtocol)] || !input.editable ||
        input.markedTextRange || (id)input.textInputDelegate != match.view ||
        ![value isKindOfClass:NSString.class] || value.length > 2048)
      return reject(@"NOT_ACTIONABLE", @"NOT_ACTIONABLE", nil);
    if (secret(match.input)) return reject(@"SECURE", @"SECURE", nil);
    return resolve(replaceText(input, value));
  } @catch (NSException *) {
    _nodes = nil;
    reject(@"HOST_ERROR", @"HOST_ERROR", nil);
  }
}

RCT_EXPORT_METHOD(ready) { _ready = !_invalid; }
RCT_EXPORT_METHOD(diagnostic:(NSString *)payload) {
  // This profile has no native diagnostic sink. Never forward raw data.
}

- (void)finish:(NSString *)response error:(NSString *)code {
  if (!_pending) return;
  dispatch_source_cancel(_timer);
  _timer = nil;
  _pending = nil;
  _pendingOwner = nil;
  RCTPromiseResolveBlock resolve = _resolve;
  RCTPromiseRejectBlock reject = _reject;
  _resolve = nil;
  _reject = nil;
  if (code) reject(code, code, nil);
  else resolve(response);
}

RCT_EXPORT_METHOD(reply:(NSString *)response) {
  if (!_pending) return;
  NSDictionary *parsed = object(response, 256 * 1024);
  if (![_pending isEqual:parsed[@"id"]]) return;
  @try {
    NSString *error = _pendingOwner ? [self validate:_pendingOwner node:nullptr] : nil;
    if (NSProcessInfo.processInfo.systemUptime >= _deadline) error = @"TIMEOUT";
    [self finish:response error:error];
  } @catch (NSException *) {
    [self finish:nil error:@"HOST_ERROR"];
  }
}

RCT_EXPORT_METHOD(owners:(NSNumber *)tag requestId:(NSString *)requestId timeoutMs:(NSNumber *)ms
                  resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject) {
  NSDictionary *issued = _issuedOwner;
  _issuedOwner = nil;
  RCTCallableJSModules *invoker = self.callableJSModules;
  if (_invalid || !_ready || !invoker || ![RNBoxConnection()[@"policy"][@"capabilities"] containsObject:@"owners"])
    return reject(@"UNAVAILABLE", @"UNAVAILABLE", nil);
  if (_pending) return reject(@"BUSY", @"BUSY", nil);
  if (![tag isKindOfClass:NSNumber.class] || tag.doubleValue != tag.integerValue ||
      ![ms isKindOfClass:NSNumber.class] || ms.doubleValue != ms.integerValue ||
      ![requestId isKindOfClass:NSString.class] || !requestId.length || requestId.length > 128 || ms.integerValue < 1 || ms.integerValue > 120000 ||
      tag.integerValue < 0 || tag.integerValue > INT_MAX) return reject(@"UNSUPPORTED", @"UNSUPPORTED", nil);
  if (tag.integerValue) {
    if (![issued[@"tag"] isEqual:tag]) return reject(@"STALE_REF", @"STALE_REF", nil);
    @try {
      NSString *error = [self validate:issued node:nullptr];
      if (error) return reject(error, error, nil);
    } @catch (NSException *) {
      return reject(@"HOST_ERROR", @"HOST_ERROR", nil);
    }
    _pendingOwner = issued;
  }
  _pending = [requestId copy];
  _resolve = [resolve copy];
  _reject = [reject copy];
  _deadline = NSProcessInfo.processInfo.systemUptime + ms.doubleValue / 1000;
  _timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
  dispatch_source_set_timer(_timer, dispatch_time(DISPATCH_TIME_NOW, ms.longLongValue * NSEC_PER_MSEC),
                            DISPATCH_TIME_FOREVER, 0);
  __weak RNBoxDevToolsBridge *weakSelf = self;
  NSString *active = _pending;
  dispatch_source_set_event_handler(_timer, ^{
    RNBoxDevToolsBridge *bridge = weakSelf;
    if (bridge && bridge->_pending == active) [bridge finish:nil error:@"TIMEOUT"];
  });
  dispatch_resume(_timer);
  NSString *request = json(@{@"op": @"owners", @"id": requestId, @"timeoutMs": ms,
                             @"tags": tag.integerValue ? @[tag] : @[]});
  @try {
    [invoker invokeModule:@"RNBoxDevTools" method:@"request" withArgs:@[request]];
  } @catch (NSException *) {
    [self finish:nil error:@"HOST_ERROR"];
  }
}

- (void)invalidate {
#if RNBOX_TRACE
  [self.trace invalidate];
#endif
  if (!NSThread.isMainThread) {
    dispatch_async(dispatch_get_main_queue(), ^{ [self invalidate]; });
    return;
  }
  _invalid = YES;
  _issuedOwner = nil;
  _nodes = nil;
  [self finish:nil error:@"DISCONNECTED"];
}
@end
#endif
