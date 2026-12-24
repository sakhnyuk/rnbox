// Simulator test source only. In a disposable Debug target,
// append to RNBoxEmbedded.mm and call RNBoxTestUIKit(window) on main from
// the test harness after scene activation. Keep out of the package.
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
- (void)willMoveToWindow:(UIWindow *)window { [super willMoveToWindow:window]; }
@end

// Exercise command forwarding independently of UIKit mounting. Only the
// revalidation answer, event sink and host sink are controlled by the test.
@interface RBTestBridge : RNBoxEmbedded
@property(nonatomic, copy) NSString *failure;
@property(nonatomic, copy) NSDictionary *event;
@property(nonatomic, copy) NSDictionary *response;
@end
@implementation RBTestBridge
- (NSString *)validate:(NSDictionary *)command node:(RNBoxNode **)result {
  if (_failure) return _failure;
  RNBoxNode *node = [RNBoxNode new];
  node.data = @{@"tag":@22};
  *result = node;
  return nil;
}
- (void)send:(NSDictionary *)frame { _response = frame; }
- (void)emit:(NSDictionary *)event { _event = event; }
@end

static void checkOwners() {
  RBTestBridge *bridge = [RBTestBridge new];
  NSDictionary *scope = @{@"runtime":uuid(),@"connectionId":uuid()};
  [bridge setValue:scope forKey:@"scope"];
  [bridge setValue:@{@"capabilities":@[@"owners"]} forKey:@"ready"];
  [bridge setValue:scope forKey:@"binding"];
  NSDictionary *ref = @{@"runtime":scope[@"runtime"],@"root":uuid(),@"element":uuid(),@"testID":@"submit",@"tag":@22};
  auto request = ^(NSDictionary *command) {
    bridge.event = bridge.response = nil;
    [bridge request:@{@"id":uuid(),@"command":command,@"timeoutMs":@1000,@"binding":scope} receivedAt:nowMs()];
  };
  request(@{@"op":@"owners",@"tag":@22});
  assert([bridge.response[@"code"] isEqual:@"INVALID_REQUEST"]);
  NSDictionary *owners = @{@"op":@"owners",@"ref":ref};
  bridge.failure = @"SECURE";
  request(owners);
  assert([bridge.response[@"code"] isEqual:@"SECURE"] && [bridge.event[@"type"] isEqual:@"cancel"]);
  bridge.failure = nil;
  request(owners);
  assert([bridge.event[@"type"] isEqual:@"dispatch"] && [bridge.event[@"tag"] isEqual:@22]);
  assert(!bridge.event[@"command"][@"ref"]);
  NSMutableDictionary *reply = [@{@"type":@"reply",@"phase":@"dispatch",@"scope":scope,@"id":uuid(),
      @"ok":@YES,@"result":@{@"owners":@[]}} mutableCopy];
  [bridge complete:reply];
  assert(!bridge.response);
  reply[@"id"] = bridge.event[@"id"];
  bridge.failure = @"STALE_REF";
  [bridge complete:reply];
  assert([bridge.response[@"code"] isEqual:@"STALE_REF"]);
  bridge.failure = nil;
  request(owners);
  reply[@"id"] = bridge.event[@"id"];
  [bridge cancel];
  [bridge complete:reply];
  assert(!bridge.response && [bridge.event[@"type"] isEqual:@"cancel"]);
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
  NSDictionary *action = replaceText(field, @"ab\ncd");
  assert([field.attributedText.string isEqual:expected] && delegate.changes == 1);
  assert([action[@"nativeConfirmed"] isEqual:@"no"] && [action[@"changeObserved"] isEqual:@"yes"]);
  replaceText(field, expected);
  assert(delegate.changes == 1 && (id)field.textInputDelegate == delegate);
  replaceText(field, @"");
  assert(delegate.changes == 2 && !field.attributedText.string.length);
}

void RNBoxTestUIKit(UIWindow *window) {
  assert([NSThread isMainThread] && window.windowScene);
  RNBoxSurface *unrelated = [RNBoxSurface new];
  NSDictionary *snapshot = nil;
  assert([[unrelated inspect:&snapshot includeText:YES] isEqual:@"NO_ROOT"] && !snapshot);
  checkOwners();
  checkInput([RCTUITextField new]);
  checkInput([RCTUITextView new]);
  IMP existing = class_getMethodImplementation(RBTestConflict.class, @selector(willMoveToWindow:));
  assert(!observeMoves(RBTestConflict.class));
  assert(existing == class_getMethodImplementation(RBTestConflict.class, @selector(willMoveToWindow:)));
  assert(observingMoves());
  IMP first = class_getMethodImplementation(RCTViewComponentView.class, @selector(willMoveToWindow:));
  assert(observingMoves() && first == class_getMethodImplementation(RCTViewComponentView.class, @selector(willMoveToWindow:)));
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
      Snapshot s{nil, nil, NSUUID.UUID.UUIDString, nil, [NSMapTable weakToStrongObjectsMapTable], [NSMutableArray new], YES};
      assert(collect(s, parent, 0, NO, NO, window.bounds));
      assert(s.nodes.count == 2 && [s.nodes.lastObject[@"testID"] isEqual:@"field"]);
      assert([s.nodes.lastObject[@"enabled"] isEqual:@"no"] && !reachable([s.current objectForKey:wrapper]));
      assert([s.nodes.firstObject[@"secure"] boolValue] && [s.nodes.lastObject[@"secure"] boolValue]);
      NSString *json = [[NSString alloc] initWithData:encode(s.nodes) encoding:NSUTF8StringEncoding];
      assert(json && ![json containsString:@"private-canary"]);
    }
    field.secureTextEntry = NO;
    field.textContentType = UITextContentTypeEmailAddress;
    for (NSString *selector in @[@"auth-email", @"auth-password", @"account-access-token"]) {
      field.accessibilityIdentifier = selector;
      Snapshot s{nil, nil, uuid(), nil, [NSMapTable weakToStrongObjectsMapTable], [NSMutableArray new], YES};
      assert(collect(s, parent, 0, NO, NO, window.bounds));
      BOOL ordinary = [selector isEqual:@"auth-email"];
      assert([s.nodes.lastObject[@"value"] isEqual:@"private-canary"] == ordinary);
      assert([s.nodes.firstObject[@"secure"] boolValue] != ordinary);
    }
    [parent removeFromSuperview];
  }
  assert(!weakField);
}
#endif
