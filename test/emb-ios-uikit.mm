// Simulator test source only. In a disposable owners-profile Debug target,
// append to RNBoxEmbedded.mm and call RNBoxTestUIKit(window) on main from
// the test harness after scene activation. Never include in nativeChanges.
#if DEBUG
#import <React/RCTUITextField.h>
#import <React/RCTUITextView.h>
#include <cassert>

@interface RBTestDelegate : NSObject
@property(nonatomic) NSUInteger changes;
@end
@implementation RBTestDelegate
- (NSString *)textInputShouldChangeText:(NSString *)text inRange:(NSRange)range {
  return [text substringToIndex:MIN(text.length, 4)];
}
- (void)textInputDidChange { _changes++; }
- (void)textInputDidChangeSelection {}
@end

@interface RBTestConflict : UIView
@end
@implementation RBTestConflict
- (void)didMoveToWindow { [super didMoveToWindow]; }
@end

@interface RBTestChannel : RCTCallableJSModules
@property(nonatomic) NSUInteger calls;
@property(nonatomic, copy) NSArray *tags;
@end
@implementation RBTestChannel
- (void)invokeModule:(NSString *)module method:(NSString *)method withArgs:(NSArray *)args {
  assert([module isEqual:@"RNBoxDevTools"] && [method isEqual:@"request"]);
  _tags = object(args.firstObject, 16384)[@"tags"];
  _calls++;
}
@end

// Control the point at which the authority returned by execute becomes stale.
// Exercise the real consumption, JS correlation and cancellation paths.
@interface RBTestBridge : RNBoxDevToolsBridge
@property(nonatomic, copy) NSString *failure;
@end
@implementation RBTestBridge
- (NSString *)validate:(NSDictionary *)ref node:(RNBoxNode **)result {
  if (_failure) return _failure;
  if (result) {
    RNBoxNode *node = [RNBoxNode new];
    node.data = @{@"tag": @22};
    *result = node;
  }
  return nil;
}
@end

static void checkOwners() {
  RBTestBridge *bridge = [RBTestBridge new];
  RBTestChannel *channel = [RBTestChannel new];
  bridge.callableJSModules = channel;
  [bridge ready];
  __block NSString *failure = nil;
  __block id success = nil;
  __block NSUInteger completed = 0;
  RCTPromiseResolveBlock resolve = ^(id value) { completed++; success = value; };
  RCTPromiseRejectBlock reject = ^(NSString *code, NSString *message, NSError *error) {
    assert([code isEqual:message] && !error);
    completed++;
    failure = code;
  };
  auto issue = ^() {
    success = nil;
    failure = nil;
    [bridge execute:@"owners" ref:@"{\"tag\":22}" value:@"" resolve:resolve reject:reject];
    assert([success isEqual:@22]);
  };
  auto ask = ^(NSNumber *tag, NSString *key) {
    success = nil;
    failure = nil;
    [bridge owners:tag requestId:key timeoutMs:@1000 resolve:resolve reject:reject];
  };
  ask(@22, @"raw");
  assert([failure isEqual:@"STALE_REF"] && !channel.calls);
  ask(@0, @"ready");
  assert(channel.calls == 1 && channel.tags.count == 0);
  [bridge reply:@"{\"id\":\"ready\",\"ok\":true,\"result\":{\"owners\":[]}}"];
  assert(success);
  issue();
  ask(@23, @"other");
  assert([failure isEqual:@"STALE_REF"]);
  ask(@22, @"consumed");
  assert([failure isEqual:@"STALE_REF"]);
  issue();
  bridge.failure = @"SECURE";
  ask(@22, @"protected");
  assert([failure isEqual:@"SECURE"] && channel.calls == 1);
  bridge.failure = nil;
  issue();
  ask(@22, @"live");
  assert(channel.calls == 2 && [channel.tags isEqual:@[@22]]);
  [bridge reply:@"{\"id\":\"old\"}"];
  assert(!success && !failure);
  bridge.failure = @"STALE_REF";
  [bridge reply:@"{\"id\":\"live\"}"];
  assert(!success && [failure isEqual:@"STALE_REF"]);
  ask(@0, @"closing");
  NSUInteger previous = completed;
  [bridge invalidate];
  [bridge invalidate];
  [bridge reply:@"{\"id\":\"closing\"}"];
  assert([failure isEqual:@"DISCONNECTED"] && completed == previous + 1);
}

static void checkInput(UIView<RCTBackedTextInputViewProtocol> *field) {
  // UIKit may normalize line breaks in a single-line field. Compare the
  // delegate's four-character replacement against an independent native field.
  UIView<RCTBackedTextInputViewProtocol> *control = [[field class] new];
  control.attributedText = [[NSAttributedString alloc] initWithString:@"ab\nc"];
  NSString *expected = control.attributedText.string;
  assert(expected.length == 4);
  if ([field isKindOfClass:UITextView.class]) assert([expected isEqual:@"ab\nc"]);
  RBTestDelegate *delegate = [RBTestDelegate new];
  field.textInputDelegate = (id)delegate;
  NSDictionary *action = object(replaceText(field, @"ab\ncd"), 1024);
  assert([field.attributedText.string isEqual:expected] && delegate.changes == 1);
  assert([action[@"nativeConfirmed"] isEqual:@"no"] && [action[@"changeObserved"] isEqual:@"yes"]);
  replaceText(field, expected);
  assert(delegate.changes == 1 && (id)field.textInputDelegate == delegate);
  replaceText(field, @"");
  assert(delegate.changes == 2 && !field.attributedText.string.length);
}

void RNBoxTestUIKit(UIWindow *window) {
  assert([NSThread isMainThread] && window.windowScene);
  RNBoxDevToolsBridge *unrelated = [RNBoxDevToolsBridge new];
  NSArray *snapshot = nil;
  assert([[unrelated inspect:&snapshot] isEqual:@"NO_ROOT"] && !snapshot);
  RNBoxNode *node = nil;
  assert([[unrelated validate:@{@"runtime": NSUUID.UUID.UUIDString} node:&node] isEqual:@"STALE_REF"] && !node);
  [unrelated invalidate];
  checkOwners();
  checkInput([RCTUITextField new]);
  checkInput([RCTUITextView new]);
  IMP existing = class_getMethodImplementation(RBTestConflict.class, @selector(didMoveToWindow));
  assert(!observeMoves(RBTestConflict.class));
  assert(existing == class_getMethodImplementation(RBTestConflict.class, @selector(didMoveToWindow)));
  assert(observingMoves());
  IMP first = class_getMethodImplementation(RCTViewComponentView.class, @selector(didMoveToWindow));
  assert(observingMoves() && first == class_getMethodImplementation(RCTViewComponentView.class, @selector(didMoveToWindow)));
  __weak UIView *weakField;
  @autoreleasepool {
    UIView *parent = [UIView new];
    parent.hidden = YES;
    [window addSubview:parent];
    RCTTextInputComponentView *wrapper = [RCTTextInputComponentView new];
    [parent addSubview:wrapper];
    weakField = wrapper;
    NSString *old = attachment(wrapper);
    [wrapper removeFromSuperview];
    [parent addSubview:wrapper];
    assert(![attachment(wrapper) isEqual:old]);
    UIView<RCTBackedTextInputViewProtocol> *field = (id)wrapper.accessibilityElement;
    field.accessibilityIdentifier = @"field";
    field.editable = NO;
    field.attributedText = [[NSAttributedString alloc] initWithString:@"private-canary"];
    parent.accessibilityLabel = @"private-canary";
    for (NSString *kind in @[@"", UITextContentTypePassword, UITextContentTypeNewPassword, UITextContentTypeOneTimeCode, UITextContentTypeCreditCardNumber]) {
      field.textContentType = kind;
      field.secureTextEntry = !kind.length;
      Snapshot s{nil, NSUUID.UUID.UUIDString, nil, [NSMapTable weakToStrongObjectsMapTable], [NSMutableArray new], YES};
      assert(collect(s, parent, 0, NO, NO, window.bounds));
      assert(s.nodes.count == 2 && [s.nodes.lastObject[@"testID"] isEqual:@"field"]);
      assert([s.nodes.lastObject[@"enabled"] isEqual:@"no"] && !reachable([s.current objectForKey:wrapper]));
      assert([s.nodes.firstObject[@"secure"] boolValue] && [s.nodes.lastObject[@"secure"] boolValue]);
      assert(![json(s.nodes) containsString:@"private-canary"]);
    }
    [parent removeFromSuperview];
  }
  assert(!weakField);
}
#endif
