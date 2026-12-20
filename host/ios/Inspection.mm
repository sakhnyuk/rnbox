#import "Inspection.h"
#import <React/RCTBackedTextInputViewProtocol.h>
#import <React/RCTComponentViewRegistry.h>
#import <React/RCTMountingManager.h>
#import <React/RCTSurfacePresenter.h>
#import <React/RCTTextInputComponentView.h>
#import <React/RCTViewComponentView.h>

static BOOL clickable(UIView *view) {
  using namespace facebook::react;
  if (![view isKindOfClass:RCTViewComponentView.class]) return NO;
  RCTViewComponentView *component = (RCTViewComponentView *)view;
  auto props = std::static_pointer_cast<const ViewProps>(component.props);
  return props && props->events[ViewEvents::Offset::Click] &&
      !(props->accessibilityState && props->accessibilityState->disabled) &&
      [component touchEventEmitterAtPoint:CGPointZero] != nullptr;
}

static BOOL protectedInput(UIView<UITextInput> *input) {
  NSString *kind = input.textContentType;
  return input.secureTextEntry || [kind isEqual:UITextContentTypePassword] ||
      [kind isEqual:UITextContentTypeNewPassword] || [kind isEqual:UITextContentTypeOneTimeCode];
}

// Hit test inside the app, even when the host deliberately made its own
// window transparent and noninteractive. Never toggle window state for a read.
static UIView *hitInSession(UIWindow *window, CGPoint point) {
  for (UIView *child in window.subviews.reverseObjectEnumerator) {
    UIView *hit = [child hitTest:[child convertPoint:point fromView:window] withEvent:nil];
    if (hit) return hit;
  }
  return nil;
}

static BOOL reachesTarget(UIView *hit, UIView *target) {
  for (UIView *view = hit; view; view = view.superview) {
    if (view == target) return YES;
    if ([view isKindOfClass:UIControl.class] || clickable(view)) return NO;
  }
  return NO;
}

static NSString *role(UIView *view, BOOL field) {
  UIAccessibilityTraits traits = view.accessibilityTraits;
  if (field) return @"textbox";
  if (traits & UIAccessibilityTraitButton) return @"button";
  if (traits & UIAccessibilityTraitLink) return @"link";
  if (traits & UIAccessibilityTraitHeader) return @"header";
  if (traits & UIAccessibilityTraitImage) return @"image";
  if (traits & UIAccessibilityTraitStaticText) return @"text";
  if (traits & UIAccessibilityTraitAdjustable) return @"adjustable";
  return nil;
}

struct Context {
  UIWindow *window;
  UIView *root;
  RCTComponentViewRegistry *registry;
  NSMutableArray<RBNode *> *nodes;
  unsigned hitBudget = 256;
};

struct Branch {
  CGRect clip;
  NSUInteger depth = 0;
  bool hidden = false;
  bool blocked = false;
  bool accessibilityHidden = false;
};

static UIView *fabricOwner(UIView *view, BOOL field, RCTComponentViewRegistry *registry) {
  if (field) {
    while (view && ![view isKindOfClass:RCTTextInputComponentView.class]) view = view.superview;
  }
  if (!view || view.tag <= 0 || view.tag > INT_MAX) return nil;
  return [registry findComponentViewWithTag:(int)view.tag] == view ? view : nil;
}

static bool collect(Context &context, UIView *view, Branch branch) {
  if (branch.depth > 256 || context.nodes.count >= 10000) return false;
  RBNode *entry = [RBNode new];
  entry.view = view;
  entry.tag = view.tag;
  entry.depth = branch.depth;
  BOOL field = [view isKindOfClass:UITextField.class] || [view isKindOfClass:UITextView.class];
  entry.fabricView = fabricOwner(view, field, context.registry);
  entry.fabricTag = [(UIView *)entry.fabricView tag];

  // Only the host window's flags are artificial. An unclipped parent's own
  // bounds may be empty or outside the viewport with visible children.
  if (view != context.window) {
    branch.hidden |= view.hidden || view.alpha <= 0.01;
    branch.blocked |= !view.userInteractionEnabled ||
        (view.accessibilityTraits & UIAccessibilityTraitNotEnabled) != 0 ||
        ([view isKindOfClass:UIControl.class] && !((UIControl *)view).enabled);
    branch.accessibilityHidden |= view.accessibilityElementsHidden;
  }
  CGRect frame = [view convertRect:view.bounds toView:context.window];
  CGRect visible = CGRectIntersection(branch.clip, frame);
  BOOL shown = !branch.hidden && !CGRectIsEmpty(visible);
  BOOL windowShown = !context.window.hidden && context.window.alpha > 0.01;
  NSMutableDictionary *node = [@{
    @"elementId": [NSString stringWithFormat:@"n%lu", (unsigned long)context.nodes.count + 1],
    @"role": NSStringFromClass(view.class),
    @"visibility": !branch.hidden && windowShown ? @"visible" : @"hidden",
    @"sessionVisibility": shown ? @"visible" : @"hidden",
    @"enabled": branch.blocked ? @"no" : @"yes",
    @"accessible": !branch.accessibilityHidden && view.isAccessibilityElement ? @"yes" : @"no"
  } mutableCopy];

  NSMutableDictionary *reasons = [NSMutableDictionary new];
  if (entry.fabricTag) {
    node[@"fabricTag"] = @(entry.fabricTag);
    node[@"sources"] = @{@"fabricTag":@"fabric"};
  }
  NSString *accessibilityRole = role(view, field);
  if (accessibilityRole) node[@"accessibilityRole"] = accessibilityRole;
  if (view.window == context.root.window) {
    CGRect rect = [view convertRect:view.bounds toView:context.root];
    if (isfinite(rect.origin.x) && isfinite(rect.origin.y) && isfinite(rect.size.width) && isfinite(rect.size.height))
      node[@"frame"] = @{@"x": @(rect.origin.x), @"y": @(rect.origin.y),
                          @"width": @(CGRectGetWidth(rect)), @"height": @(CGRectGetHeight(rect)), @"unit": @"pt"};
  }
  if (!node[@"frame"]) reasons[@"frame"] = @"No shared root coordinates";

  // Container accessibility labels may aggregate secure text. Do not walk
  // the internal UIKit labels of an input, even if it is currently empty.
  NSString *text = nil;
  BOOL wrapper = [view isKindOfClass:RCTTextInputComponentView.class];
  UIView<UITextInput> *input = field ? (UIView<UITextInput> *)view :
      wrapper ? (UIView<UITextInput> *)((RCTTextInputComponentView *)view).accessibilityElement : nil;
  if (input && protectedInput(input)) {
    node[@"secure"] = @YES;
    reasons[@"value"] = @"Protected input";
  } else if (field) {
    node[@"secure"] = @NO;
    text = ([view isKindOfClass:UITextField.class] ? ((UITextField *)view).text : ((UITextView *)view).text) ?: @"";
    if ([view conformsToProtocol:@protocol(RCTBackedTextInputViewProtocol)]) {
      id<RCTBackedTextInputViewProtocol> backed = (id)view;
      if (!backed.editable) node[@"enabled"] = @"no";
      if (backed.editable && backed.textInputDelegate && !backed.markedTextRange) entry.operation = @"fill";
    }
    node[@"value"] = text;
  } else if (!wrapper) {
    if ([view isKindOfClass:UILabel.class]) text = ((UILabel *)view).text;
    else if ([view isKindOfClass:NSClassFromString(@"RCTParagraphComponentView")] || !view.subviews.count)
      text = view.accessibilityLabel;
    if (entry.fabricView && clickable(view)) entry.operation = @"press";
  }
  if (text != nil) node[@"text"] = text;
  NSString *identifier = view.accessibilityIdentifier;
  if ([identifier stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet].length)
    node[@"testID"] = identifier;

  if (entry.operation) {
    node[@"occluded"] = @"unknown";
    if (shown && !branch.blocked && entry.fabricView && context.hitBudget) {
      context.hitBudget--;
      CGPoint point = CGPointMake(CGRectGetMidX(visible), CGRectGetMidY(visible));
      UIView *hit = hitInSession(context.window, point);
      if (!hit) reasons[@"occluded"] = @"No local hit target";
      else node[@"occluded"] = reachesTarget(hit, view) ? @"no" : @"yes";
      if (![node[@"occluded"] isEqual:@"no"]) entry.operation = nil;
    } else {
      reasons[@"occluded"] = !shown ? @"Outside session viewport" : branch.blocked ? @"Interaction disabled" :
          !entry.fabricView ? @"No mounted Fabric view" : @"Hit test budget exceeded";
      entry.operation = nil;
    }
  }
  if (reasons.count) node[@"reasons"] = reasons;
  entry.fields = node;
  [context.nodes addObject:entry];
  if (view.clipsToBounds) branch.clip = visible;
  branch.depth++;
  if (!field) for (UIView *child in view.subviews) if (!collect(context, child, branch)) return false;
  return true;
}

NSArray<RBNode *> *RBInspect(UIWindow *window, UIView *root, RCTSurfacePresenter *presenter) {
  Context context{window, root, presenter.mountingManager.componentViewRegistry, [NSMutableArray new]};
  if (!context.registry || !collect(context, window, {window.bounds})) return nil;
  // UIKit can detach the presenting view while a full-screen controller is up.
  if (![root isDescendantOfView:window] && !collect(context, root, {CGRectNull, 0, true, true, true})) return nil;
  return context.nodes;
}
