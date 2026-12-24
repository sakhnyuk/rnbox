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
#import <React/RCTSurfacePresenterStub.h>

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

#include "RNBoxOwnership.inc"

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
  RCTViewRegistry *registry;
  RCTComponentViewRegistry *components;
  NSString *root;
  NSMapTable<UIView *, RNBoxNode *> *previous;
  NSMapTable<UIView *, RNBoxNode *> *current;
  NSMutableArray<NSDictionary *> *nodes;
  BOOL includeText;
};

// Emit a single logical field per TextInput. Never walk UIKit text internals
// or use aggregated accessibility labels as text.
static BOOL collect(Snapshot &s, UIView *view, int depth, BOOL hidden, BOOL blocked, CGRect clip) {
  if (depth > 256 || s.nodes.count >= 10000) return NO;
  BOOL fabric = view.tag > 0 && view.tag <= INT_MAX && (s.components
      ? [s.components findComponentViewWithTag:(int)view.tag] : [s.registry viewForReactTag:@(view.tag)]) == view;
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
    data[@"secure"] = @(secret(input) || protectedInput(identifier) || protectedInput(view.accessibilityIdentifier));
    if (s.includeText && ![data[@"secure"] boolValue]) {
      NSString *value = [(id)input attributedText].string ?: @"";
      if (value.length <= 2048) data[@"value"] = safeText(value);
    }
  } else if (s.includeText && [view isKindOfClass:RCTParagraphComponentView.class]) {
    NSString *text = ((RCTParagraphComponentView *)view).attributedText.string;
    if (text && text.length <= 2048) data[@"text"] = safeText(text);
  } else if (s.includeText && [view isKindOfClass:UILabel.class]) {
    NSString *text = ((UILabel *)view).text;
    if (text && text.length <= 2048) data[@"text"] = safeText(text);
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

static NSDictionary *signals(NSString *changed, NSString *confirmed) {
  return @{@"method": @"native", @"handlerDelivered": @"unknown",
                @"changeObserved": changed, @"nativeConfirmed": confirmed};
}

static NSDictionary *replaceText(id<RCTBackedTextInputViewProtocol> input, NSString *value) {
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

@interface RNBoxSurface : RNBoxOwnership
@end

@implementation RNBoxSurface {
  NSMapTable<UIView *, RNBoxNode *> *_nodes;
}
- (NSString *)clear:(NSString *)error {
  _nodes = nil;
  return [super clear:error];
}
- (NSString *)inspect:(NSDictionary **)result includeText:(BOOL)includeText {
  NSString *error = [self locate];
  if (error) return error;
  Snapshot s{self.registry, self.presenter.mountingManager.componentViewRegistry, self.identity, _nodes,
             [NSMapTable weakToStrongObjectsMapTable], [NSMutableArray new], includeText};
  if (!collect(s, _root, 0, NO, !self.window.userInteractionEnabled, self.window.bounds)) return [self clear:@"HOST_ERROR"];
  _nodes = s.current;
  if (result) *result = @{@"appState":@"active",@"nodes":s.nodes};
  return nil;
}
- (NSString *)resolve:(NSDictionary *)ref node:(RNBoxNode **)result {
  NSString *error = [self inspect:nullptr includeText:NO];
  if (error) return error;
  RNBoxNode *match = nil;
  for (RNBoxNode *node in _nodes.objectEnumerator) {
    if (![node.data[@"testID"] isEqual:ref[@"testID"]]) continue;
    if (match) return @"AMBIGUOUS";
    match = node;
  }
  NSDictionary *data = match.data;
  if (!match || ![data[@"element"] isEqual:ref[@"element"]] || ![data[@"root"] isEqual:ref[@"root"]] ||
      ![data[@"tag"] isEqual:ref[@"tag"]] || match.view.window != self.window || match->emitter.expired()) return @"STALE_REF";
  if ([data[@"secure"] boolValue]) return @"SECURE";
  *result = match;
  return nil;
}
@end
