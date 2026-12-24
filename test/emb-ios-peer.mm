// Run the production foreground session and URLSession transport on macOS.
// Only the application lifecycle, JS observer and UI snapshot are stand-ins.
#include "../ios/RNBoxWire.inc"
#include "../ios/RNBoxChannel.inc"
#include <cassert>
static NSString *version;
@interface RNBoxEmbedded : NSObject @end
@implementation RNBoxEmbedded {
  BOOL _polling, _publishing, _background;
  NSURL *_blocked, *_bundle;
  RNBoxChannel *_channel;
  double _delay, _retryAt, _traceUntil;
  NSString *_project, *_runtime, *_instance, *_app, *_previousConnection;
  NSDictionary *_binding, *_scope, *_ready, *_probe, *_trace, *_pending;
  NSMutableSet *_seen;
  NSMutableArray *_outbox;
  int _count;
  BOOL _stall, _pressed;
}
- (BOOL)active { return !_background; }
- (NSURL *)bundle { return _bundle; }
- (void)refreshReady {}
- (void)stopTrace {}
- (void)reset:(NSString *)reason { _pending = _scope = _ready = nil; }
- (void)cancel {
  assert(_pending && [_pending[@"command"][@"op"] isEqual:@"press"]);
  _pending = nil;
  puts("cancel");
  fflush(stdout);
}
- (void)emit:(NSDictionary *)event {
  assert([event[@"type"] isEqual:@"configure"] && [event[@"platform"] isEqual:@"ios"]);
  assert(shape(event[@"scope"],@"runtime connectionId"));
  _ready = @{@"type":@"ready",@"version":@7,@"binding":_binding,@"capabilities":@[@"inspect",@"press"],
             @"unavailable":@[@"fill"],@"missing":@[@"react",@"owners",@"network",@"profile",@"logs",@"errors"]};
  [self send:_ready];
}
- (void)request:(NSDictionary *)q receivedAt:(double)receivedAt {
  if ([q[@"command"][@"op"] isEqual:@"press"]) {
    assert(!_pending);
    NSString *selector = q[@"command"][@"ref"][@"testID"];
    assert(![selector isEqual:@"expired"]);
    if ([selector isEqual:@"ordinary"]) {
      assert(!_pressed);
      _pressed = YES;
      [self send:@{@"type":@"response",@"version":@7,@"binding":_binding,@"id":q[@"id"],@"ok":@YES,
          @"result":@{@"method":@"native",@"handlerDelivered":@"unknown",
              @"changeObserved":@"unknown",@"nativeConfirmed":@"unknown"}}];
      return;
    }
    _pending = q;
    return;
  }
  assert([q[@"command"][@"op"] isEqual:@"inspect"]);
  [self send:@{@"type":@"response",@"version":@7,@"binding":_binding,@"id":q[@"id"],@"ok":@YES,
      @"result":@{@"appState":@"active",@"nodes":@[]}}];
  if (_stall && !_count) {
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW,40*NSEC_PER_MSEC),dispatch_get_main_queue(),^{
      puts("blocked");
      fflush(stdout);
      [NSThread sleepForTimeInterval:1.25];
    });
  }
  if (++_count == 2) {
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW,200*NSEC_PER_MSEC),dispatch_get_main_queue(),^{
      self->_background = YES;
      [self disconnect:@"disconnect" retry:NO];
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW,300*NSEC_PER_MSEC),dispatch_get_main_queue(),^{ exit(0); });
    });
  }
}
- (void)start:(NSDictionary *)args {
  NSDictionary *q = @{@"id":uuid(),@"timeoutMs":@300};
  NSMutableDictionary *ticket = [@{@"traceId":uuid(),@"nonce":uuid(),@"actionId":uuid(),@"remainingMs":@300} mutableCopy];
  assert(validTicket(ticket,q));
  ticket[@"remainingMs"] = @301;
  assert(!validTicket(ticket,q));
  ticket[@"remainingMs"] = @1;
  // The traced press has a shorter budget than its enclosing request.
  _binding = @{@"runtime":uuid(),@"connectionId":uuid(),@"targetId":uuid(),@"projectId":args[@"projectId"]};
  _seen = [NSMutableSet new];
  _outbox = [NSMutableArray new];
  _publishing = YES;
  [self receive:@{@"type":@"request",@"version":@7,@"id":q[@"id"],@"binding":_binding,@"timeoutMs":@300,
      @"command":@{@"op":@"press",@"ticket":ticket,@"ref":@{@"testID":@"expired"}}} receivedAt:nowMs()-50];
  assert(!_pending && [_seen containsObject:q[@"id"]] && [_outbox.firstObject[@"code"] isEqual:@"TIMEOUT"]);
  _publishing = NO;
  _outbox = nil;
  _binding = nil;
  _seen = nil;
  ticket[@"nonce"] = ticket[@"actionId"];
  assert(!validTicket(ticket,q));
  NSMutableDictionary *probe = [@{@"type":@"ready",@"scope":@{@"runtime":uuid(),@"connectionId":uuid()},
      @"capabilities":@[@"network",@"react"],@"unavailable":@[],@"missing":@[@"profile",@"owners",@"logs",@"errors"],
      @"networkSources":@{@"xhr":@"ready",@"fetch":@"missing"},
      @"networkInspector":@{@"fields":@[@"timing"],@"extensions":@{
        @"transport":@{@"ready":@YES,@"sources":@[@"urlSession"],@"measures":args[@"measures"]},
        @"correlation":@{@"ready":@YES,@"sources":@[@"fabric",@"react",@"xhr"],@"measures":@[@"press",@"handler",@"send"]}
      }}} mutableCopy];
  assert(validProbe(probe));
  probe[@"networkSources"] = @{@"xhr":@"missing",@"fetch":@"ready"};
  assert(!validProbe(probe));
  NSMutableDictionary *list = [@{@"op":@"networkInspector",@"action":@"list",@"mode":@"snapshot",
      @"after":@0,@"limit":@25} mutableCopy];
  assert(validInspector(list));
  list[@"after"] = @8;
  assert(!validInspector(list));
  list[@"generation"] = @2;
  assert(validInspector(list));
  list[@"through"] = @7;
  assert(!validInspector(list));
  _stall = [args[@"stall"] boolValue];
  _bundle = [NSURL URLWithString:args[@"url"]];
  _project = args[@"projectId"];
  _instance = uuid();
  _runtime = uuid();
  _app = @"dev.example.local";
  version = args[@"version"];
  [self tick];
  [NSTimer scheduledTimerWithTimeInterval:0.2 repeats:YES block:^(NSTimer *timer) { [self tick]; }];
}
#include "../ios/RNBoxSession.inc"
@end

int main() {
  @autoreleasepool {
    alarm(20);
    for (NSString *url in @[@"file:///main.jsbundle",@"http://localhost",@"https://localhost:8081",
         @"http://localhost:0",@"http://127.1:8081",@"http://127.0.0.1:65536",@"http://localhost:08081",
         @"http://10.0.2.2:8081",@"http://192.168.1.2:8081",@"http://user@localhost:8081",
         @"http://localhost:8081@remote.invalid:8081",@"http://localhost.example:8081"])
      assert(!metroEndpoint([NSURL URLWithString:url]));
    assert([metroEndpoint([NSURL URLWithString:@"http://[::1]:7777/a"]).absoluteString isEqual:@"http://[::1]:7777/__rnbox/v7"]);
    assert([metroEndpoint([NSURL URLWithString:@"http://localhost:9191/a?dev=true"]).absoluteString
            isEqual:@"http://127.0.0.1:9191/__rnbox/v7"]);
    assert(!protectedInput(@"auth-email") && !protectedInput(@"auth-submit") && protectedInput(@"auth-password"));
    assert(protectedInput(@"oneTimeCode") && protectedInput(@"userPin") && protectedInput(@"secret_token"));
    assert([safeText(@"Bearer dummy") isEqual:@"[redacted]"] && [safeText(@"a@example.org") isEqual:@"a@example.org"]);
    NSDictionary *args = decode(NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile);
    if (args[@"mode"]) {
      RNBoxChannel *channel = [[RNBoxChannel alloc] initWithBundle:[NSURL URLWithString:args[@"url"]]];
      [channel post:@{@"type":@"hello"} completion:^(NSInteger status, NSDictionary *body, double receivedAt) {
        assert(status == [args[@"status"] integerValue]);
        if (status == 200) assert([body[@"chunked"] isEqual:@YES]);
        else assert(!body);
        [channel stop];
        exit(0);
      }];
    } else [[RNBoxEmbedded new] start:args];
    [NSRunLoop.mainRunLoop run];
  }
  return 1;
}
