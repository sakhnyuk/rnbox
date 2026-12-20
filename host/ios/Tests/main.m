#import "../Sessions.h"
#include <assert.h>

void checkLaunch(void);
void checkPixels(void);
void checkDiagnostics(NSArray *signals, NSArray *cases);
void checkStorage(void);
void checkChannel(NSArray *pairs);

@interface FakeRuntime : NSObject <RBSessionRuntime>
@property(nonatomic, copy) NSString *hmrTraceID;
@property(nonatomic, strong) RBDevTools *devTools;
@property(nonatomic, copy) void (^diagnostic)(NSDictionary *);
@property(nonatomic, strong) RBStorage *storage;
@property(nonatomic, strong) NSObject *button;
@property(nonatomic, copy) NSString *buttonID;
@property(nonatomic, strong) NSObject *field;
@property(nonatomic, strong) NSObject *fieldOwner;
@property(nonatomic) NSInteger fieldTag;
@property(nonatomic, copy) NSString *text;
@property(nonatomic) BOOL disabled;
@property(nonatomic) BOOL covered;
@property(nonatomic) BOOL secure;
@property(nonatomic) NSInteger tag;
@property(nonatomic) int presses;
@property(nonatomic) int fills;
@property(nonatomic) BOOL visible;
@property(nonatomic) int shown;
@property(nonatomic) int stops;
@property(nonatomic) BOOL editing;
@property(nonatomic, strong) NSNumber *version;
@property(nonatomic, strong) id target;
@property(nonatomic, copy) RBCaptureReply capture;
@property(nonatomic, copy) void (^mount)(NSString *);
@end

@implementation FakeRuntime
- (void)start:(void (^)(NSString *))complete { self.mount = complete; }
- (void)show:(BOOL)visible {
  assert(!_stops);
  _visible = visible;
  _shown += visible;
}
- (NSArray *)nodes {
  if (!_button) _button = [NSObject new];
  if (!_field) _field = [NSObject new];
  NSString *visibility = _visible ? @"visible" : @"hidden";
  RBNode *button = [RBNode new];
  button.view = _button;
  button.tag = button.fabricTag = _tag;
  button.operation = _disabled || _covered ? nil : @"press";
  button.fields = @{@"elementId": _buttonID ?: @"n1", @"role": @"RCTViewComponentView", @"visibility": visibility, @"testID": @"button"};
  RBNode *field = [RBNode new];
  field.view = _field;
  field.fabricView = _fieldOwner;
  field.fabricTag = _fieldTag;
  field.operation = _secure ? nil : @"fill";
  NSMutableDictionary *fields = [@{@"elementId": @"n2", @"role": @"RCTUITextField", @"visibility": visibility, @"testID": @"title"} mutableCopy];
  if (!_secure) fields[@"text"] = _text ?: @"";
  else fields[@"secure"] = @YES;
  field.fields = fields;
  return @[button, field];
}
- (void)press:(id)view {
  assert(view == _button && !_disabled);
  _presses++;
}
- (NSString *)fill:(id)view text:(NSString *)text {
  assert(view == _field && !_secure);
  _fills++;
  self.text = [text substringToIndex:MIN(5, text.length)];
  return self.text;
}
- (NSNumber *)mountedRevision { return _version; }
- (BOOL)canYieldWindow { return !_editing; }
- (void)capture:(RBCommand *)command target:(id)view validate:(BOOL (^)(void))validate reply:(RBCaptureReply)reply {
  assert(self.visible && !self.capture && validate());
  self.target = view;
  self.capture = reply;
}
- (BOOL)captureIsCurrent { return YES; }
- (void)cancelCapture { self.capture = nil; }
- (void)stop { _stops++; }
@end

static NSString *json(NSDictionary *object) {
  NSData *bytes = [NSJSONSerialization dataWithJSONObject:object options:0 error:nil];
  return [[NSString alloc] initWithData:bytes encoding:NSUTF8StringEncoding];
}

static NSArray *frames;
static NSMutableArray<FakeRuntime *> *runtimes;
static NSMutableArray<NSDictionary *> *replies;
static NSMutableArray<NSDictionary *> *events;
static RBSessions *sessions;

static RBSessions *registry(NSString *run) {
  return [[RBSessions alloc] initWithRun:run make:^id<RBSessionRuntime>(NSURL *url, NSString *name, RBStorage *storage) {
    assert([url.absoluteString isEqual:frames[1][@"runtime"][@"bundleUrl"]] && [name isEqual:@"Relay"]);
    FakeRuntime *runtime = [FakeRuntime new];
    runtime.storage = storage;
    [runtimes addObject:runtime];
    return runtime;
  } reply:^(NSDictionary *response) {
    [(response[@"diagnostic"] ? events : replies) addObject:response];
  }];
}

static RBCommand *command(NSString *op, NSString *key, int generation) {
  NSMutableDictionary *r = [frames[1][@"request"] mutableCopy];
  r[@"requestId"] = NSUUID.UUID.UUIDString;
  r[@"op"] = op;
  r[@"generation"] = @(generation);
  r[@"sessionId"] = key;
  if (![op isEqual:@"create"]) [r removeObjectsForKeys:@[@"name", @"project"]];
  NSMutableDictionary *frame = [@{@"request": r} mutableCopy];
  if ([op isEqual:@"create"] || [op isEqual:@"reset"]) frame[@"runtime"] = frames[1][@"runtime"];
  return [RBCommand parse:json(frame) receivedAt:NSProcessInfo.processInfo.systemUptime];
}

static NSDictionary *send(NSString *op, NSString *key, int generation) {
  NSUInteger before = replies.count;
  [sessions accept:command(op, key, generation)];
  return replies.count > before ? replies.lastObject : nil;
}

static void checkWire(void) {
  assert(frames.count == 13);
  NSMutableDictionary *hello = [frames[0] mutableCopy];
  hello[@"capabilities"] = [hello[@"capabilities"] arrayByAddingObjectsFromArray:@[@"react", @"profile", @"network", @"trace", @"screenshot", @"frame", @"cancelCapture", @"diagnostics"]];
  assert([RBHello(@"h1") isEqual:hello]);
  assert(![hello[@"capabilities"] containsObject:@"back"]);
  for (int i = 1; i < frames.count; i += 2) {
    [sessions accept:[RBCommand parse:json(frames[i]) receivedAt:NSProcessInfo.processInfo.systemUptime]];
    if (frames[i][@"runtime"]) runtimes.lastObject.mount(nil);
    // Retain the complete original v1 response after stripping extensions.
    NSMutableDictionary *reply = [replies.lastObject mutableCopy];
    for (NSString *key in @[@"tree", @"action"]) if (reply[key]) {
      NSMutableDictionary *data = [reply[key] mutableCopy];
      [data removeObjectsForKeys:@[@"sources", @"reasons", @"windowVisible"]];
      reply[key] = data;
    }
    assert([reply isEqual:frames[i+1]]);
  }
  assert(runtimes.firstObject.stops == 1 && !runtimes.firstObject.shown && !runtimes.lastObject.shown);
  // Only the digest prefix of runtimeId ("r1"), generation and port are public.
  assert([runtimes.firstObject.hmrTraceID isEqual:@"runtime=82f3e9c695dc6b8d generation=1 port=50101"]);
  [sessions close];
}

static void checkInput(void) {
  NSString *token = [@"" stringByPaddingToLength:64 withString:@"a" startingAtIndex:0];
  NSString *link = [@"rnbox://connect?port=1234&token=" stringByAppendingString:token];
  NSURLRequest *req = RBConnectionRequest(link);
  assert([req.URL.absoluteString isEqual:@"ws://127.0.0.1:1234/host"]);
  assert([[req valueForHTTPHeaderField:@"Authorization"] isEqual:[@"Bearer " stringByAppendingString:token]]);
  assert([[req valueForHTTPHeaderField:@"X-RNBox-Resources"] isEqual:
          @"1;asyncStorage=isolated;mmkv=unsupported;files=shared;cookies=shared;network=shared"]);
  for (NSString *invalid in @[@"0", @"65536", @"1234@elsewhere", @"-1", @"12.34"]) {
    assert(!RBConnectionRequest([link stringByReplacingOccurrencesOfString:@"1234" withString:invalid]));
  }
  assert(!RBConnectionRequest([link stringByAppendingString:@"\n"]));
  assert(!RBConnectionRequest([link stringByAppendingString:@"&token=123"]));
  assert(!RBConnectionRequest([link substringFromIndex:1]));
  assert(![RBCommand parse:@"null" receivedAt:0] && ![RBCommand parse:@"[]" receivedAt:0]);
  NSMutableDictionary *frame = [frames[1] mutableCopy];
  for (NSString *bad in @[@"localhost:1234", @"127.0.0.1:0", @"127.0.0.1:65536", @"127.0.0.1:80@evil:80",
                          @"10.0.2.2:1234", @"user@127.0.0.1:1234", @"127.0.0.1:80/#"]) {
    NSMutableDictionary *spec = [frames[1][@"runtime"] mutableCopy];
    spec[@"bundleUrl"] = [spec[@"bundleUrl"] stringByReplacingOccurrencesOfString:@"127.0.0.1:50101" withString:bad];
    frame[@"runtime"] = spec;
    assert(![RBCommand parse:json(frame) receivedAt:0].bundleURL);
  }
  assert(![RBCommand parse:[json(frames[1]) stringByReplacingOccurrencesOfString:@"platform=ios" withString:@"platform=android"] receivedAt:0].bundleURL);
  NSMutableDictionary *r = [frames[1][@"request"] mutableCopy];
  frame[@"request"] = r;
  for (id invalid in @[@YES, @0, @1.5, @(-1), @9007199254740992LL, @"1", NSNull.null]) {
    r[@"generation"] = invalid;
    assert(![RBCommand parse:json(frame) receivedAt:0]);
  }
}

static NSDictionary *act(NSDictionary *ref, NSString *text) {
  NSMutableDictionary *r = [frames[text ? 7 : 5][@"request"] mutableCopy];
  r[@"requestId"] = NSUUID.UUID.UUIDString;
  r[@"ref"] = ref;
  if (text) r[@"text"] = text;
  [sessions accept:[RBCommand parse:json(@{@"request":r}) receivedAt:NSProcessInfo.processInfo.systemUptime]];
  return replies.lastObject;
}

static NSMutableDictionary *inspect(NSString *element) {
  NSMutableDictionary *ref = [frames[5][@"request"][@"ref"] mutableCopy];
  ref[@"revision"] = send(@"inspect", @"s1", 1)[@"tree"][@"revision"];
  ref[@"elementId"] = element;
  return ref;
}

static void checkActions(void) {
  NSMutableDictionary *bad = [frames[7][@"request"] mutableCopy];
  for (id value in @[@1, NSNull.null, @[]]) {
    bad[@"text"] = value;
    assert(![RBCommand parse:json(@{@"request":bad}) receivedAt:0]);
  }
  bad = [frames[5][@"request"] mutableCopy];
  for (id value in @[@YES, @0, @1.5, NSNull.null, @"1"]) {
    NSMutableDictionary *ref = [bad[@"ref"] mutableCopy];
    ref[@"revision"] = value;
    bad[@"ref"] = ref;
    assert(![RBCommand parse:json(@{@"request":bad}) receivedAt:0]);
  }
  sessions = registry(@"h1");
  for (NSString *key in @[@"neighbor", @"s1", @"third"]) {
    assert(!send(@"create", key, 1));
    runtimes.lastObject.mount(nil);
  }
  FakeRuntime *neighbor = runtimes[runtimes.count - 3], *target = runtimes[runtimes.count - 2];
  assert([send(@"show", @"neighbor", 1)[@"ok"] boolValue]);
  NSMutableDictionary *ref = inspect(@"n1");
  for (NSString *key in ref.allKeys) {
    NSMutableDictionary *wrong = [ref mutableCopy];
    wrong[key] = [ref[key] isKindOfClass:NSString.class] ? (id)@"other" : @2;
    assert([act(wrong, nil)[@"error"][@"code"] isEqual:@"STALE_REF"]);
  }
  assert([act(ref, @"")[@"error"][@"code"] isEqual:@"UNSUPPORTED"]);
  target.button = [NSObject new];
  assert([act(ref, nil)[@"error"][@"code"] isEqual:@"STALE_REF"]);
  ref = inspect(@"n1");
  target.tag++;
  assert([act(ref, nil)[@"error"][@"code"] isEqual:@"STALE_REF"]);
  ref = inspect(@"n1");
  target.disabled = YES;
  assert([act(ref, nil)[@"error"][@"code"] isEqual:@"STALE_REF"]);
  assert([act(inspect(@"n1"), nil)[@"error"][@"code"] isEqual:@"UNSUPPORTED"]);
  target.disabled = NO;
  target.covered = YES;
  assert([act(inspect(@"n1"), nil)[@"error"][@"code"] isEqual:@"UNSUPPORTED"]);
  target.covered = NO;
  assert([act(inspect(@"n1"), nil)[@"ok"] boolValue]);
  assert(target.presses == 1 && neighbor.visible && !target.visible && !neighbor.presses);
  target.fieldOwner = [NSObject new];
  target.fieldTag = 18;
  ref = inspect(@"n2");
  target.fieldOwner = [NSObject new];
  assert([act(ref, @"wrong owner")[@"error"][@"code"] isEqual:@"STALE_REF"]);
  ref = inspect(@"n2");
  target.fieldTag = 20;
  assert([act(ref, @"wrong tag")[@"error"][@"code"] isEqual:@"STALE_REF"]);
  assert([act(inspect(@"n2"), @"123456")[@"action"][@"nativeConfirmed"] isEqual:@"no"]);
  NSDictionary *repeat = act(inspect(@"n2"), @"12345")[@"action"];
  assert([repeat[@"changeObserved"] isEqual:@"no"] && [repeat[@"nativeConfirmed"] isEqual:@"yes"]);
  assert([act(inspect(@"n2"), @"")[@"action"][@"changeObserved"] isEqual:@"yes"]);
  target.secure = YES;
  assert([act(inspect(@"n2"), @"secret")[@"error"][@"code"] isEqual:@"UNSUPPORTED"]);
  assert(target.fills == 3 && !neighbor.fills);
  ref = inspect(@"n1");
  send(@"hide", @"neighbor", 1);
  send(@"show", @"s1", 1);
  assert([act(ref, nil)[@"error"][@"code"] isEqual:@"STALE_REF"]);
  assert([act(inspect(@"n1"), nil)[@"ok"] boolValue] && target.visible && target.presses == 2);
  [sessions close];
}

static void writeValue(RBStorage *store, NSString *value) {
  assert(([store multiSet:@[@[@"shared", value]]][0] == NSNull.null));
}

static id valueOf(RBStorage *store) {
  return [store multiGet:@[@"shared"]][1][0][1];
}

static void checkSessionStorage(void) {
  sessions = registry(@"h1");
  NSMutableArray<RBStorage *> *stores = [NSMutableArray new];
  for (NSString *key in @[@"a", @"b", @"c"]) {
    assert(!send(@"create", key, 1));
    FakeRuntime *runtime = runtimes.lastObject;
    runtime.mount(nil);
    assert(valueOf(runtime.storage) == NSNull.null);
    writeValue(runtime.storage, key);
    [stores addObject:runtime.storage];
  }
  RBStorage *old = stores[1];
  assert(old.clear[0] == NSNull.null);
  assert([valueOf(stores[0]) isEqual:@"a"] && [valueOf(stores[2]) isEqual:@"c"]);
  writeValue(old, @"before");
  assert(!send(@"reset", @"b", 1));
  FakeRuntime *conflict = runtimes.lastObject;
  assert([valueOf(conflict.storage) isEqual:@"before"]);
  writeValue(conflict.storage, @"candidate");
  assert([valueOf(old) isEqual:@"before"]);
  writeValue(old, @"concurrent");
  conflict.mount(nil);
  NSDictionary *failure = replies.lastObject[@"error"];
  assert([failure[@"code"] isEqual:@"HOST_ERROR"] && [failure[@"outcome"] isEqual:@"rejected"]);
  assert(conflict.storage.clear[0] != NSNull.null && [valueOf(old) isEqual:@"concurrent"]);
  assert(!send(@"reset", @"b", 1));
  FakeRuntime *next = runtimes.lastObject;
  assert([valueOf(next.storage) isEqual:@"concurrent"]);
  next.mount(nil);
  assert([replies.lastObject[@"nextGeneration"] isEqual:@2]);
  assert(([old multiSet:@[@[@"shared", @"late"]]][0] != NSNull.null));
  assert([valueOf(next.storage) isEqual:@"concurrent"]);
  assert([send(@"destroy", @"b", 2)[@"ok"] boolValue]);
  assert(next.storage.clear[0] != NSNull.null);
  assert(!send(@"create", @"b", 3));
  runtimes.lastObject.mount(nil);
  assert(valueOf(runtimes.lastObject.storage) == NSNull.null);
  assert([valueOf(stores[0]) isEqual:@"a"] && [valueOf(stores[2]) isEqual:@"c"]);
  [sessions close];
  assert(stores[0].clear[0] != NSNull.null && stores[2].clear[0] != NSNull.null);
}

static void checkLifecycle(void) {
  sessions = registry(@"h1");
  [sessions accept:[RBCommand parse:json(frames[1]) receivedAt:NSProcessInfo.processInfo.systemUptime - 61]];
  assert([replies.lastObject[@"error"][@"code"] isEqual:@"TIMEOUT"]);
  for (NSString *key in @[@"a", @"b", @"c"]) {
    assert(!send(@"create", key, 1));
    runtimes.lastObject.mount(nil);
    assert([replies.lastObject[@"ok"] boolValue] && !runtimes.lastObject.shown);
  }
  assert([send(@"show", @"c", 1)[@"ok"] boolValue]);
  FakeRuntime *old = runtimes.lastObject;
  assert(old.visible);
  assert([send(@"show", @"a", 1)[@"error"][@"code"] isEqual:@"WINDOW_BUSY"]);
  assert([send(@"hide", @"b", 1)[@"ok"] boolValue] && old.visible);
  assert(!send(@"reset", @"c", 1));
  FakeRuntime *failed = runtimes.lastObject;
  assert(!failed.visible && old.visible);
  assert([send(@"destroy", @"c", 1)[@"error"][@"code"] isEqual:@"SESSION_BUSY"]);
  writeValue(failed.storage, @"never committed");
  failed.mount(@"Metro failed");
  assert(failed.storage.clear[0] != NSNull.null && valueOf(old.storage) == NSNull.null);
  assert([replies.lastObject[@"error"][@"code"] isEqual:@"HOST_ERROR"]);
  assert(failed.stops == 1 && !failed.shown && old.visible && !old.stops);
  assert([send(@"inspect", @"c", 1)[@"tree"][@"revision"] isEqual:@1]);
  assert([send(@"inspect", @"c", 1)[@"tree"][@"revision"] isEqual:@2]);
  NSMutableDictionary *timedReset = [command(@"reset", @"c", 1).request mutableCopy];
  timedReset[@"timeoutMs"] = @20;
  NSString *message = json(@{@"request": timedReset, @"runtime": frames[1][@"runtime"]});
  NSUInteger beforeTimeout = replies.count;
  [sessions accept:[RBCommand parse:message receivedAt:NSProcessInfo.processInfo.systemUptime]];
  FakeRuntime *expired = runtimes.lastObject;
  NSDate *limit = [NSDate dateWithTimeIntervalSinceNow:2];
  while (replies.count == beforeTimeout && limit.timeIntervalSinceNow > 0) {
    [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
  }
  assert([replies.lastObject[@"error"][@"code"] isEqual:@"TIMEOUT"]);
  assert([events.lastObject[@"diagnostic"][@"code"] isEqual:@"NATIVE_LOAD_FAILED"]);
  assert([events.lastObject[@"requestId"] isEqual:timedReset[@"requestId"]]);
  expired.mount(nil);
  assert(expired.storage.clear[0] != NSNull.null && valueOf(old.storage) == NSNull.null);
  assert(replies.count == beforeTimeout + 1 && expired.stops == 1 && old.visible && !old.stops);
  assert(!send(@"reset", @"c", 1));
  FakeRuntime *next = runtimes.lastObject;
  failed.mount(nil);
  assert(!next.shown && !old.stops);
  next.mount(nil);
  assert(next.visible && old.stops == 1 && !old.visible);
  assert([send(@"inspect", @"c", 2)[@"tree"][@"revision"] isEqual:@1]);
  assert([send(@"hide", @"c", 2)[@"ok"] boolValue] && !next.visible);
  assert([send(@"show", @"a", 1)[@"ok"] boolValue]);
  assert([send(@"destroy", @"a", 1)[@"ok"] boolValue]);
  assert([send(@"create", @"a", 1)[@"error"][@"code"] isEqual:@"STALE_SESSION"]);
  assert(!send(@"create", @"a", 2));
  runtimes.lastObject.mount(nil);
  assert([send(@"show", @"a", 2)[@"ok"] boolValue]);

  RBCommand *duplicate = command(@"inspect", @"a", 2);
  [sessions accept:duplicate];
  [sessions accept:duplicate];
  assert([replies.lastObject[@"error"][@"code"] isEqual:@"DUPLICATE_REQUEST"]);
  assert(!send(@"reset", @"a", 2));
  FakeRuntime *pending = runtimes.lastObject;
  RBSessions *closed = sessions;
  [closed close];
  assert(pending.storage.clear[0] != NSNull.null);
  sessions = registry(@"h2");
  NSUInteger count = replies.count;
  pending.mount(nil);
  [closed accept:duplicate];
  assert(count == replies.count);
  for (FakeRuntime *runtime in runtimes) assert(runtime.stops == 1);
  assert([send(@"inspect", @"a", 2)[@"error"][@"code"] isEqual:@"STALE_SESSION"]);
  [sessions close];
}

static NSMutableArray *bindChannel(FakeRuntime *runtime) {
  NSMutableArray *calls = [NSMutableArray new];
  runtime.devTools = [[RBDevTools alloc] initWithSend:^(NSString *message) {
    [calls addObject:[NSJSONSerialization JSONObjectWithData:[message dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil]];
  }];
  [runtime.devTools ready];
  return calls;
}

static void answer(FakeRuntime *runtime, NSDictionary *call, NSDictionary *result) {
  [runtime.devTools receive:json(@{@"id":call[@"id"], @"ok":@YES, @"result":result})];
}

static void issue(NSString *key, NSString *op, NSDictionary *params) {
  NSMutableDictionary *request = [command(@"inspect", key, 1).request mutableCopy];
  request[@"op"] = op;
  [request addEntriesFromDictionary:params];
  RBCommand *c = [RBCommand parse:json(@{@"request":request}) receivedAt:NSProcessInfo.processInfo.systemUptime];
  assert(c);
  [sessions accept:c];
}

static void checkExtended(NSArray *examples, NSArray *pairs) {
  assert(examples.count == 23);
  // The original API fixture advertised Back. The corrected shared fixture
  // omits it. Neither permits an iOS success for the raw Back request.
  NSMutableDictionary *hello = [examples[0] mutableCopy];
  NSMutableArray *capabilities = [hello[@"capabilities"] mutableCopy];
  [capabilities removeObject:@"back"];
  [capabilities addObjectsFromArray:@[@"screenshot", @"frame", @"cancelCapture", @"diagnostics"]];
  hello[@"capabilities"] = capabilities;
  assert([RBHello(@"h1") isEqual:hello]);
  sessions = registry(@"h1");
  FakeRuntime *runtime = nil;
  NSMutableArray *calls = nil;
  int next = 0;
  for (int i = 1; i < examples.count; i += 2) {
    NSMutableDictionary *bad = [examples[i][@"request"] mutableCopy];
    bad[@"extra"] = @1;
    assert(![RBCommand parse:json(@{@"request":bad}) receivedAt:0]);
    RBCommand *c = [RBCommand parse:json(examples[i]) receivedAt:NSProcessInfo.processInfo.systemUptime];
    assert(c);
    NSUInteger before = replies.count;
    [sessions accept:c];
    if (i == 1) {
      runtime = runtimes.lastObject;
      runtime.tag = 18;
      runtime.fieldTag = 24;
      runtime.secure = YES;
      calls = bindChannel(runtime);
      runtime.mount(nil);
    } else if (i != 21) {
      if (next == 4) next += 2; // The extra JS-only stale-ref example.
      do {
        assert(calls.count == 1);
        NSDictionary *call = calls.firstObject;
        [calls removeObjectAtIndex:0];
        NSDictionary *expected = pairs[next];
        assert([expected[@"op"] isEqual:call[@"op"]] && [call[@"timeoutMs"] intValue] > 0);
        assert(!call[@"text"] && !call[@"sessionId"] && !call[@"hostRunId"] && !call[@"ref"]);
        NSMutableDictionary *result = [pairs[next+1][@"result"] mutableCopy];
        if ([call[@"op"] isEqual:@"owners"]) {
          assert(([call[@"tags"] isEqual:@[@18]]));
          result[@"owners"] = @[result[@"owners"][0]];
        } else for (NSString *key in expected) {
          if (![key isEqual:@"id"] && ![key isEqual:@"timeoutMs"]) assert([call[key] isEqual:expected[key]]);
        }
        answer(runtime, call, result);
        answer(runtime, call, result);
        next += 2;
      } while (calls.count);
    }
    assert(replies.count == before + 1);
    NSDictionary *reply = replies.lastObject;
    if (i == 3) {
      NSDictionary *tree = reply[@"tree"];
      assert([tree[@"revision"] isEqual:@1] && [tree[@"windowVisible"] isEqual:@"no"]);
      assert([tree[@"route"][@"name"] isEqual:@"Form"] && [tree[@"commitSeq"] isEqual:@2]);
      assert([tree[@"nodes"][0][@"react"] isEqual:examples[4][@"tree"][@"nodes"][0][@"react"]]);
      assert(!tree[@"nodes"][1][@"react"] && !tree[@"nodes"][1][@"text"] && !tree[@"nodes"][1][@"value"]);
    } else if (i == 13) {
      assert([reply[@"action"][@"handlerDelivered"] isEqual:@"yes"] && runtime.presses == 1);
      assert([reply[@"action"][@"changeObserved"] isEqual:@"no"] && [reply[@"action"][@"nativeConfirmed"] isEqual:@"unknown"]);
    } else assert([reply isEqual:examples[i+1]]);
  }
  assert(next == pairs.count && !calls.count);
  for (NSDictionary *extra in @[@{@"op":@"inspect", @"react":@1}, @{@"op":@"inspect", @"react":@NO},
          @{@"op":@"react", @"component":@" "}, @{@"op":@"react", @"tag":@18}, @{@"op":@"profile", @"mode":@"clear"},
          @{@"op":@"network", @"mode":@"start"}, @{@"op":@"trace", @"mode":@"start", @"recordingId":@"x"}]) {
    NSMutableDictionary *request = [frames[3][@"request"] mutableCopy];
    [request addEntriesFromDictionary:extra];
    assert(![RBCommand parse:json(@{@"request":request}) receivedAt:0]);
  }
  [sessions close];
}

static void checkPending(void) {
  sessions = registry(@"h1");
  assert(!send(@"create", @"s1", 1));
  FakeRuntime *a = runtimes.lastObject;
  a.tag = 18;
  a.mount(nil);
  issue(@"s1", @"inspect", @{@"react":@YES});
  assert(replies.lastObject[@"tree"][@"reactReason"]);
  issue(@"s1", @"react", @{});
  assert([replies.lastObject[@"error"][@"code"] isEqual:@"UNSUPPORTED"]);
  NSMutableArray *first = bindChannel(a);
  issue(@"s1", @"profile", @{@"mode":@"stop"});
  answer(a, first.lastObject, @{});
  assert([replies.lastObject[@"error"][@"code"] isEqual:@"HOST_ERROR"]);
  assert([replies.lastObject[@"error"][@"outcome"] isEqual:@"unknown"]);
  [first removeAllObjects];
  assert(!send(@"create", @"s2", 1));
  FakeRuntime *b = runtimes.lastObject;
  b.tag = 18;
  b.mount(nil);
  NSMutableArray *second = bindChannel(b);
  NSDictionary *owner = @{@"owners":@[@{@"tag":@18, @"components":@[@{@"name":@"A"}]}], @"commitSeq":@4, @"omitted":@0};
  NSUInteger before = replies.count;
  issue(@"s1", @"inspect", @{@"react":@YES});
  issue(@"s2", @"inspect", @{@"react":@YES});
  answer(b, first.lastObject, owner);
  answer(a, second.lastObject, owner);
  assert(replies.count == before);
  answer(a, first.lastObject, owner);
  assert([replies.lastObject[@"sessionId"] isEqual:@"s1"]);
  send(@"inspect", @"s2", 1);
  answer(b, second.lastObject, owner);
  assert([replies.lastObject[@"error"][@"code"] isEqual:@"STALE_TREE"]);

  // owners enriches the selected native snapshot. A replacement with the
  // same tag and fields or a different mounted revision must break the link.
  a.version = @7;
  NSDictionary *selected = inspect(@"n1");
  issue(@"s1", @"inspect", @{@"react":@YES});
  answer(a, first.lastObject, owner);
  assert([replies.lastObject[@"tree"][@"revision"] isEqual:selected[@"revision"]]);
  assert([replies.lastObject[@"tree"][@"nodes"][0][@"react"][@"components"][0][@"name"] isEqual:@"A"]);
  for (int replacement = 0; replacement < 2; replacement++) {
    selected = inspect(@"n1");
    if (replacement) a.button = [NSObject new];
    else a.version = @8;
    issue(@"s1", @"inspect", @{@"react":@YES});
    answer(a, first.lastObject, owner);
    assert([replies.lastObject[@"tree"][@"revision"] integerValue] > [selected[@"revision"] integerValue]);
    assert([act(selected, nil)[@"error"][@"code"] isEqual:@"STALE_REF"]);
  }

  // A read that misses its deadline must not evict a still-valid reference.
  NSDictionary *ref = inspect(@"n1");
  before = replies.count;
  issue(@"s1", @"inspect", @{@"react":@YES, @"timeoutMs":@20});
  NSDate *limit = [NSDate dateWithTimeIntervalSinceNow:2];
  while (replies.count == before && limit.timeIntervalSinceNow > 0)
    [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
  answer(a, first.lastObject, owner);
  assert(replies.count == before+1 && [replies.lastObject[@"error"][@"code"] isEqual:@"TIMEOUT"]);
  act(ref, nil);
  assert([first.lastObject[@"op"] isEqual:@"beginAction"]);
  assert([act(ref, nil)[@"error"][@"code"] isEqual:@"SESSION_BUSY"]);
  answer(a, first.lastObject, @{@"armed":@YES});
  assert(a.presses == 1 && [first.lastObject[@"op"] isEqual:@"endAction"]);
  answer(a, first.lastObject, @{@"handlerDelivered":@"unknown", @"source":@"react", @"reason":@"Unconfirmed"});
  assert([replies.lastObject[@"action"][@"handlerDelivered"] isEqual:@"unknown"]);
  a.secure = YES;
  a.fieldTag = 24;
  issue(@"s1", @"react", @{@"ref":inspect(@"n2")});
  assert([replies.lastObject[@"error"][@"code"] isEqual:@"UNSUPPORTED"]);
  a.secure = NO;
  act(inspect(@"n2"), @"not-for-js");
  assert(![json(first.lastObject) containsString:@"not-for-js"]);
  answer(a, first.lastObject, @{@"armed":@YES});
  assert(a.fills == 1 && ![json(first.lastObject) containsString:@"not-for-js"]);
  answer(a, first.lastObject, @{@"handlerDelivered":@"yes", @"source":@"react"});
  assert([replies.lastObject[@"action"][@"nativeConfirmed"] isEqual:@"no"]);
  issue(@"s1", @"react", @{@"ref":inspect(@"n1")});
  a.button = [NSObject new];
  answer(a, first.lastObject, @{@"source":@"react", @"commitSeq":@5, @"omitted":@0, @"components":@[]});
  assert([replies.lastObject[@"error"][@"code"] isEqual:@"STALE_REF"]);
  act(inspect(@"n1"), nil);
  a.covered = YES;
  answer(a, first.lastObject, @{@"armed":@YES});
  assert([replies.lastObject[@"error"][@"code"] isEqual:@"STALE_REF"] && a.presses == 1);
  assert([first.lastObject[@"op"] isEqual:@"endAction"]);
  assert([first.lastObject[@"cancel"] boolValue]);
  answer(a, first.lastObject, @{@"handlerDelivered":@"unknown", @"source":@"react"});
  a.covered = NO;
  act(inspect(@"n1"), nil);
  assert(!send(@"reset", @"s1", 1));
  answer(a, first.lastObject, @{@"armed":@YES});
  assert([replies.lastObject[@"error"][@"code"] isEqual:@"SESSION_BUSY"] && a.presses == 1);
  runtimes.lastObject.mount(@"Failed");
  issue(@"s1", @"inspect", @{@"react":@YES});
  assert(!send(@"reset", @"s1", 1));
  runtimes.lastObject.mount(nil);
  issue(@"s2", @"inspect", @{@"react":@YES});
  send(@"destroy", @"s2", 1);
  before = replies.count;
  answer(a, first.lastObject, owner);
  answer(b, second.lastObject, owner);
  assert(!a.devTools.available && !b.devTools.available && replies.count == before);
  FakeRuntime *next = runtimes.lastObject;
  NSMutableArray *third = bindChannel(next);
  assert(!send(@"react", @"s1", 2));
  [sessions close];
  answer(next, third.lastObject, owner);
  assert(replies.count == before && !next.devTools.available);
}

static RBCommand *captureCommand(NSString *op, NSDictionary *args) {
  NSMutableDictionary *r = [command(@"inspect", @"a", 1).request mutableCopy];
  r[@"op"] = op;
  [r addEntriesFromDictionary:args];
  return [RBCommand parse:json(@{@"request":r}) receivedAt:NSProcessInfo.processInfo.systemUptime];
}

static void checkScreenFrames(NSArray *examples) {
  assert(examples.count == 19);
  sessions = registry(@"h1");
  FakeRuntime *runtime = nil;
  for (NSUInteger i = 1; i < examples.count; i += 2) {
    RBCommand *c = [RBCommand parse:json(examples[i]) receivedAt:NSProcessInfo.processInfo.systemUptime];
    assert(c);
    NSUInteger before = replies.count;
    [sessions accept:c];
    NSDictionary *expected = examples[i+1];
    if (i == 1) {
      runtime = runtimes.lastObject;
      runtime.version = @1;
      runtime.buttonID = @"e1";
      runtime.mount(nil);
    } else if (i == 5) {
      assert([replies.lastObject[@"tree"][@"revision"] isEqual:expected[@"tree"][@"revision"]]);
      continue;
    } else if (i == 7) {
      runtime.capture(@{}, nil);
    } else if (i == 9 || i == 11) {
      assert(runtime.capture && runtime.target == (i == 11 ? runtime.button : nil));
      runtime.capture([expected dictionaryWithValuesForKeys:@[@"image", @"png"]], nil);
    } else if (i == 13) {
      assert(runtime.capture && replies.count == before);
      continue;
    } else if (i == 15) {
      assert(replies.count == before + 2 && [replies[before] isEqual:examples[14]]);
    }
    assert([replies.lastObject isEqual:expected]);
  }
  assert(!runtime.visible);
  [sessions close];
}

static void checkCapture(void) {
  assert(!captureCommand(@"hide", @{@"temporary":@1}));
  assert(!captureCommand(@"screenshot", @{@"revision":@YES}));
  assert(!captureCommand(@"frame", @{@"revision":@1}));
  assert(!captureCommand(@"cancelCapture", @{@"captureId":@" "}));
  assert(!captureCommand(@"screenshot", @{@"revision":@2, @"path":@"/tmp/wrong"}));
  NSDictionary *ref = @{@"hostRunId":@"h1", @"sessionId":@"a", @"generation":@1, @"revision":@1, @"elementId":@"n1"};
  assert(!captureCommand(@"screenshot", @{@"revision":@2, @"ref":ref}));
  NSDictionary *args = @{@"revision":@1, @"ref":ref};
  sessions = registry(@"h1");
  for (NSString *key in @[@"a", @"b"]) {
    assert(!send(@"create", key, 1));
    runtimes.lastObject.mount(nil);
  }
  FakeRuntime *a = runtimes[runtimes.count - 2];
  a.version = @9;
  send(@"inspect", @"a", 1);
  send(@"show", @"b", 1);
  issue(@"a", @"screenshot", args);
  assert([replies.lastObject[@"error"][@"code"] isEqual:@"WINDOW_BUSY"]);
  send(@"hide", @"b", 1);
  send(@"show", @"a", 1);
  a.editing = YES;
  issue(@"a", @"hide", @{@"temporary":@YES});
  assert([replies.lastObject[@"error"][@"code"] isEqual:@"WINDOW_BUSY"] && a.visible);
  a.editing = NO;
  issue(@"a", @"screenshot", args);
  assert(a.capture && a.target == a.button);
  assert([send(@"hide", @"a", 1)[@"error"][@"code"] isEqual:@"SESSION_BUSY"]);
  assert([send(@"reset", @"a", 1)[@"error"][@"code"] isEqual:@"SESSION_BUSY"]);
  a.capture(@{@"image":@{}, @"png":@"eA=="}, nil);
  assert([replies.lastObject[@"ok"] boolValue] && [replies.lastObject[@"png"] isEqual:@"eA=="]);
  issue(@"a", @"screenshot", args);
  a.button = [NSObject new];
  a.capture(@{@"image":@{}, @"png":@"eA=="}, nil);
  assert([replies.lastObject[@"error"][@"code"] isEqual:@"STALE_REF"] && !replies.lastObject[@"png"]);
  a.secure = YES;
  send(@"inspect", @"a", 1);
  issue(@"a", @"screenshot", @{@"revision":@2});
  assert([replies.lastObject[@"error"][@"code"] isEqual:@"UNSUPPORTED"] && !a.capture);
  a.secure = NO;
  send(@"inspect", @"a", 1);
  issue(@"a", @"screenshot", @{@"revision":@3});
  a.version = @10;
  a.capture(@{@"image":@{}, @"png":@"eA=="}, nil);
  assert([replies.lastObject[@"error"][@"code"] isEqual:@"STALE_TREE"] && !replies.lastObject[@"png"]);
  send(@"inspect", @"a", 1);
  for (NSString *op in @[@"screenshot", @"frame"]) {
    RBCommand *c = captureCommand(op, [op isEqual:@"frame"] ? @{} : @{@"revision":@4});
    [sessions accept:c];
    RBCaptureReply late = a.capture;
    assert(late);
    NSDictionary *cancel = @{@"captureId":c.request[@"requestId"]};
    issue(@"b", @"cancelCapture", cancel);
    assert(![replies.lastObject[@"ok"] boolValue] && a.capture);
    NSUInteger before = replies.count;
    issue(@"a", @"cancelCapture", cancel);
    assert(!a.capture && replies.count == before + 2);
    assert([replies[before][@"error"][@"code"] isEqual:@"CANCELLED"]);
    assert([replies.lastObject[@"captureId"] isEqual:c.request[@"requestId"]]);
    late(@{}, nil);
    assert(replies.count == before + 2 && a.visible);
    issue(@"a", @"cancelCapture", cancel);
    assert([replies.lastObject[@"ok"] boolValue] && replies.count == before + 3);
    issue(@"b", @"cancelCapture", cancel);
    assert(![replies.lastObject[@"ok"] boolValue]);
  }
  RBCommand *timeout = captureCommand(@"frame", @{@"timeoutMs":@20});
  [sessions accept:timeout];
  NSDate *limit = [NSDate dateWithTimeIntervalSinceNow:2];
  while (a.capture && limit.timeIntervalSinceNow > 0)
    [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
  assert(!a.capture && [replies.lastObject[@"error"][@"code"] isEqual:@"TIMEOUT"]);
  NSMutableArray *calls = bindChannel(a);
  issue(@"a", @"screenshot", @{@"revision":@4});
  answer(a, calls.lastObject, @{@"owners":@[], @"commitSeq":@12, @"omitted":@0});
  assert(a.capture);
  a.capture(@{@"image":@{}, @"png":@"eA=="}, nil);
  answer(a, calls.lastObject, @{@"owners":@[], @"commitSeq":@13, @"omitted":@0});
  assert([replies.lastObject[@"error"][@"code"] isEqual:@"STALE_TREE"] && !replies.lastObject[@"png"]);
  // A cancellation during a pending JS check must fence its late callback.
  RBCommand *checking = captureCommand(@"screenshot", @{@"revision":@4});
  [sessions accept:checking];
  issue(@"a", @"cancelCapture", @{@"captureId":checking.request[@"requestId"]});
  NSUInteger cancelled = replies.count;
  answer(a, calls.lastObject, @{@"owners":@[], @"commitSeq":@13, @"omitted":@0});
  assert(!a.capture && replies.count == cancelled);
  assert(!send(@"frame", @"a", 1));
  RBCaptureReply late = a.capture;
  NSUInteger before = replies.count;
  [sessions close];
  assert(!a.capture && late);
  late(@{}, nil);
  assert(replies.count == before);
}

static void checkDiagnosticAddress(void) {
  sessions = registry(@"h1");
  RBCommand *first = command(@"create", @"a", 1);
  [sessions accept:first];
  FakeRuntime *a = runtimes.lastObject;
  assert(a.diagnostic);
  NSDictionary *event = @{@"source": @"native", @"stage": @"runtime", @"code": @"NATIVE_RUNTIME_ERROR"};
  a.diagnostic(event);
  assert([events.lastObject isEqual:(@{@"version":@1, @"hostRunId":@"h1", @"sessionId":@"a",
     @"requestId":first.request[@"requestId"], @"generation":@1, @"diagnostic":event})]);
  a.mount(nil);
  assert(!send(@"create", @"b", 1));
  FakeRuntime *b = runtimes.lastObject;
  b.mount(nil);
  assert(!send(@"reset", @"a", 1));
  FakeRuntime *failed = runtimes.lastObject;
  void (^late)(NSDictionary *) = failed.diagnostic;
  late(event);
  NSString *attempt = events.lastObject[@"requestId"];
  assert([events.lastObject[@"generation"] isEqual:@2]);
  a.diagnostic(event);
  assert([events.lastObject[@"requestId"] isEqual:first.request[@"requestId"]]);
  failed.mount(@"failed");
  assert([events.lastObject[@"requestId"] isEqual:attempt]);
  assert([events.lastObject[@"diagnostic"][@"code"] isEqual:@"NATIVE_LOAD_FAILED"]);
  assert(!send(@"reset", @"a", 1));
  FakeRuntime *replacement = runtimes.lastObject;
  replacement.diagnostic(event);
  NSString *next = events.lastObject[@"requestId"];
  assert([events.lastObject[@"generation"] isEqual:@2] && ![next isEqual:attempt]);
  assert([failed.hmrTraceID hasSuffix:@" generation=2 port=50101"]);
  assert([replacement.hmrTraceID hasSuffix:@" generation=2 port=50101"]);
  assert(![failed.hmrTraceID isEqual:replacement.hmrTraceID]);
  assert(![a.hmrTraceID isEqual:b.hmrTraceID]);
  NSUInteger count = events.count;
  late(event);
  assert(count == events.count);
  void (^old)(NSDictionary *) = a.diagnostic;
  replacement.mount(nil);
  assert([events.lastObject[@"diagnostic"][@"code"] isEqual:@"NATIVE_READY"]);
  assert([events.lastObject[@"requestId"] isEqual:next]);
  old(event);
  assert(events.count == count + 1);
  replacement.diagnostic(event);
  assert([events.lastObject[@"requestId"] isEqual:next]);
  b.diagnostic(event);
  assert([events.lastObject[@"sessionId"] isEqual:@"b"] && !b.visible);
  sessions.canSendDiagnostic = ^BOOL(NSDictionary *ignored) { return NO; };
  count = events.count;
  NSDictionary *log = @{@"source":@"console", @"stage":@"runtime", @"code":@"CONSOLE_LOG"};
  replacement.diagnostic(log);
  replacement.diagnostic(log);
  b.diagnostic(event);
  [sessions resumeDiagnostics];
  assert(events.count == count);
  sessions.canSendDiagnostic = nil;
  [sessions resumeDiagnostics];
  assert(events.count == count + 2);
  for (NSDictionary *frame in [events subarrayWithRange:NSMakeRange(count, 2)]) {
    NSDictionary *signal = frame[@"diagnostic"];
    if ([frame[@"sessionId"] isEqual:@"a"]) {
      assert([signal[@"logDropped"] isEqual:@1] && !signal[@"dropped"]);
    } else {
      assert([signal[@"dropped"] isEqual:@1] && !signal[@"logDropped"]);
    }
  }
  sessions.canSendDiagnostic = ^BOOL(NSDictionary *ignored) { return NO; };
  replacement.diagnostic(event);
  void (^destroyed)(NSDictionary *) = replacement.diagnostic;
  void (^disconnected)(NSDictionary *) = b.diagnostic;
  send(@"destroy", @"a", 2);
  count = events.count;
  destroyed(event);
  sessions.canSendDiagnostic = nil;
  [sessions resumeDiagnostics];
  [sessions close];
  disconnected(event);
  assert(events.count == count && !replacement.diagnostic && !b.diagnostic);
}

static NSArray *readFrames(NSString *path) {
  NSString *example = [NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil];
  NSMutableArray *rows = [NSMutableArray new];
  for (NSString *line in [example componentsSeparatedByString:@"\n"]) {
    if (line.length) [rows addObject:[NSJSONSerialization JSONObjectWithData:[line dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil]];
  }
  assert(rows.count);
  return rows;
}

int main(int argc, const char **argv) {
  @autoreleasepool {
    assert(argc == 2);
    frames = readFrames(@(argv[1]));
    checkChannel(readFrames(@"../../examples/devtools-js.jsonl"));
    runtimes = [NSMutableArray new];
    replies = [NSMutableArray new];
    events = [NSMutableArray new];
    sessions = registry(@"h1");
    checkWire();
    NSString *fixture = NSProcessInfo.processInfo.environment[@"RNBOX_IOS_FIXTURE"] ?: @"../../examples/devtools-ios.jsonl";
    checkExtended(readFrames(fixture), readFrames(@"../../examples/devtools-js.jsonl"));
    checkPending();
    checkInput();
    checkActions();
    checkScreenFrames(readFrames(@"../../examples/screen-ios.jsonl"));
    checkCapture();
    checkLaunch();
    checkPixels();
    checkStorage();
    checkSessionStorage();
    checkLifecycle();
    checkDiagnosticAddress();
    checkDiagnostics(readFrames(@"../../examples/diagnostics-js.jsonl"), readFrames(@"Tests/diagnostics.jsonl"));
    puts("iOS v1, capture, pixels, DevTools, input, storage and lifecycle tests passed");
  }
}
