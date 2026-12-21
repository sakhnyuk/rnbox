// Included only in generated Debug trace modules. The JS runtime is borrowed only
// during a synchronous call on its own thread. Native cleanup never enters JS.
#import <React/RCTCallInvoker.h>
#import <React/RCTCallInvokerModule.h>
#import <time.h>
#include <optional>
#if RNBOX_PRESS
#import <react/bridging/CallbackWrapper.h>
#endif

static double traceNow() {
  return clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) / 1e6;
}

static BOOL traceNumber(id n, double min = 1, double max = 9007199254740991.) {
  if (![n isKindOfClass:NSNumber.class] || CFGetTypeID((__bridge CFTypeRef)n) == CFBooleanGetTypeID()) return NO;
  double d = [n doubleValue];
  return d >= min && d <= max && trunc(d) == d;
}

static BOOL traceUUID(id value) {
  return [value isKindOfClass:NSString.class] && [value length] == 36 &&
      [[NSUUID alloc] initWithUUIDString:value] != nil;
}

// ABI 1 sends compact JSON with ASCII identifiers, unsigned decimals and at
// most one nested object. Count keys before accepting Foundation's decoded map.
static NSDictionary *traceInput(NSString *text) {
  if (![text isKindOfClass:NSString.class] || text.length > 1024) return nil;
  int depth = 0, keys = 0;
  for (NSUInteger i = 0; i < text.length; ++i) {
    unichar c = [text characterAtIndex:i];
    if (c == '{' || c == '[') { if (++depth > 2) return nil; }
    else if (c == '}' || c == ']') { if (--depth < 0) return nil; }
    else if (c == ':') ++keys;
    else if (c > 127 || (!isalnum(c) && c != '-' && c != '"' && c != ',')) return nil;
  }
  NSDictionary *command = object(text, 1024);
  NSDictionary *value = command[@"value"];
  if (value && ![value isKindOfClass:NSDictionary.class]) return nil;
  return command.count + value.count == keys ? command : nil;
}

@class RNBoxTrace;
@protocol RNBoxTraceBridge <RCTBridgeModule, RCTCallInvokerModule>
@property(atomic, strong) RNBoxTrace *trace;
@end

@interface RNBoxTrace : NSObject {
@public
  __weak RCTHost *host;
  __weak id<RNBoxTraceBridge> bridge;
  __weak RCTModuleRegistry *registry;
  facebook::jsi::Runtime *runtime;
  NSThread *thread;
  NSDictionary *key;
  double until, lease;
  BOOL binding, correlation, transport;
  dispatch_source_t timer;
#if RNBOX_PRESS
  std::weak_ptr<facebook::react::CallbackWrapper> callback;
  NSMutableSet *nonces;
  NSDictionary *ticket;
  NSString *armedRoot;
  double ticketUntil;
  BOOL consumed, materialized, registered;
  RCTPromiseResolveBlock receipt;
#endif
#if RNBOX_TRANSPORT
  __weak id network;
  __weak id handler;
  __weak NSURLSession *session;
  NSMutableArray *pairs;
  NSMutableDictionary *attempts;
  NSMutableSet *seen;
  uint64_t last;
  NSUInteger queued;
#endif
}
@property(atomic, copy) NSString *surface;
- (BOOL)bound;
- (BOOL)active;
- (void)close;
- (void)invalidate;
- (NSString *)command:(NSString *)text;
#if RNBOX_TRANSPORT
- (BOOL)attempt:(NSString *)op fields:(NSDictionary *)value;
#endif
- (void)constants:(NSMutableDictionary *)constants;
@end

static BOOL sameTrace(NSDictionary *key, NSDictionary *value) {
  return key && [key[@"captureId"] isEqual:value[@"captureId"]] &&
      traceNumber(value[@"generation"]) && [key[@"generation"] isEqual:value[@"generation"]] &&
      [key[@"epoch"] isEqual:value[@"epoch"]];
}

#if RNBOX_PRESS
#include "RNBoxPress.inc"
#endif
#if RNBOX_TRANSPORT
#include "RNBoxTransport.inc"
#endif

static NSDictionary *reserveClick(RNBoxTrace *s, NSString *text) {
#if RNBOX_PRESS
  return consumePress(s, text);
#else
  return nil;
#endif
}

static BOOL issueTraceClick(RNBoxTrace *s, NSDictionary *proof, NSString *root, const facebook::react::EventEmitter &emitter,
                            NSInteger tag, RCTPromiseResolveBlock resolve) {
#if RNBOX_PRESS
  return dispatchTicket(s, proof, root, emitter, tag, resolve);
#else
  return NO;
#endif
}

static void detachTrace(RNBoxScene *scene) {
  RCTModuleRegistry *registry = scene.factory.rootViewFactory.reactHost.moduleRegistry;
  id<RNBoxTraceBridge> bridge = [registry moduleForName:"RNBoxDevToolsBridge" lazilyLoadIfNecessary:NO];
  if ([bridge respondsToSelector:@selector(trace)]) [bridge.trace invalidate];
}

@implementation RNBoxTraceFactory
- (void)host:(RCTHost *)host didInitializeRuntime:(facebook::jsi::Runtime &)runtime {
  id<RNBoxTraceBridge> bridge = [host.moduleRegistry moduleForName:"RNBoxDevToolsBridge"];
  if (![bridge isMemberOfClass:NSClassFromString(@"RNBoxDevToolsBridge")] ||
      bridge.moduleRegistry != host.moduleRegistry || bridge.trace) return;
  RNBoxTrace *trace = [RNBoxTrace new];
  trace->host = host;
  trace->registry = host.moduleRegistry;
  trace->bridge = bridge;
  trace->runtime = &runtime;
  trace->thread = NSThread.currentThread;
  bridge.trace = trace;
#if RNBOX_TRANSPORT
  // Resolve the provider through RN's read-only selector. It instantiates
  // handlers but never creates a session, a task or a network transaction.
  RCTNetworking *module = [host.moduleRegistry moduleForName:"Networking"];
  if (module == self.traceNetwork && [module isMemberOfClass:RCTNetworking.class] && module.moduleRegistry == host.moduleRegistry &&
      self.dependencyProvider.URLRequestHandlerClassNames.count == 0) {
    [module canHandleRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:@"https://localhost/"]]];
  }
#endif
}
#if RNBOX_TRANSPORT
- (id<RCTTurboModule>)getModuleInstanceFromClass:(Class)cls {
  id<RCTTurboModule> original = [super getModuleInstanceFromClass:cls];
  if (original || cls != RCTNetworking.class || !self.dependencyProvider ||
      self.dependencyProvider.URLRequestHandlerClassNames.count || !traceHTTPAvailable()) return original;
  return traceNetworking(self);
}
#endif
@end

@implementation RNBoxTrace
- (BOOL)bound {
  id<RNBoxTraceBridge> owner = bridge;
  RCTModuleRegistry *r = registry;
  return r && owner.trace == self && owner.moduleRegistry == r && host.moduleRegistry == r && runtime;
}

- (BOOL)active {
  double now = traceNow();
  return key && now < lease && now < until && [self bound];
}

- (void)close {
  key = nil;
  correlation = transport = NO;
  if (timer) dispatch_source_cancel(timer);
  timer = nil;
#if RNBOX_PRESS
  clearPress(self);
#endif
#if RNBOX_TRANSPORT
  [pairs removeAllObjects];
  pairs = nil;
  attempts = nil;
  seen = nil;
  last = queued = 0;
#endif
}

- (void)invalidate {
  @synchronized (self) {
    [self close];
    runtime = nullptr;
    thread = nil;
    self.surface = nil;
  }
}

- (void)tick {
  @synchronized (self) {
    if (![self active]) { [self close]; return; }
#if RNBOX_PRESS
    if (ticket && traceNow() >= ticketUntil) discardTicket(self);
#endif
#if RNBOX_TRANSPORT
    if (transport) expireAttempts(self);
#endif
  }
}

- (void)constants:(NSMutableDictionary *)constants {
  @synchronized (self) {
    if (![self bound]) return;
    constants[@"traceABI"] = @1;
    constants[@"tracePress"] = @NO;
    constants[@"traceMeasures"] = @[];
#if RNBOX_PRESS
    constants[@"tracePress"] = @(bridge.callInvoker != nil);
#endif
#if RNBOX_TRANSPORT
    if (transportBound(self)) constants[@"traceMeasures"] = traceMeasures();
#endif
  }
}

- (NSString *)activate:(NSDictionary *)input {
  NSArray *names = input[@"extensions"];
  if (key || binding || input.count != 5 || !traceUUID(input[@"captureId"]) ||
      !traceNumber(input[@"generation"]) || !traceNumber(input[@"remainingMs"], 1, 300000) ||
      ![names isKindOfClass:NSArray.class] || !names.count || names.count > 2 ||
      [NSSet setWithArray:names].count != names.count) return nil;
  BOOL press = [names containsObject:@"correlation"], http = [names containsObject:@"transport"];
  if (names.count != press + http) return nil;
  BOOL supportedPress = NO, supportedHTTP = NO;
#if RNBOX_PRESS
  supportedPress = bridge.callInvoker != nil;
#endif
#if RNBOX_TRANSPORT
  supportedHTTP = transportBound(self);
#endif
  if ((press && !supportedPress) || (http && !supportedHTTP)) return nil;
  double start = traceNow();
  until = start + [input[@"remainingMs"] doubleValue];
  lease = MIN(until, start + 2000);
#if RNBOX_PRESS
  if (press) {
    binding = YES;
    BOOL bound = bindPress(self);
    binding = NO;
    if (!bound || ![self bound] || traceNow() >= lease) { [self close]; return nil; }
    nonces = [NSMutableSet new];
  }
#endif
#if RNBOX_TRANSPORT
  if (http) {
    attempts = [NSMutableDictionary new];
    seen = [NSMutableSet new];
    pairs = [NSMutableArray new];
  }
#endif
  correlation = press;
  transport = http;
  key = @{@"captureId":input[@"captureId"], @"generation":input[@"generation"], @"epoch":NSUUID.UUID.UUIDString};
  __weak RNBoxTrace *weak = self;
  timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_global_queue(QOS_CLASS_UTILITY, 0));
  dispatch_source_set_timer(timer, dispatch_time(DISPATCH_TIME_NOW, 100 * NSEC_PER_MSEC), 100 * NSEC_PER_MSEC, NSEC_PER_MSEC);
  dispatch_source_set_event_handler(timer, ^{ [weak tick]; });
  dispatch_resume(timer);
  return json(@{@"epoch":key[@"epoch"]});
}

#if RNBOX_TRANSPORT
- (BOOL)attempt:(NSString *)op fields:(NSDictionary *)value {
  @synchronized (self) {
    if (NSThread.currentThread != thread || binding || ![self active] || !transport ||
        !sameTrace(key, value) || !transportBound(self)) return NO;
    return attemptCommand(self, op, value) != nil;
  }
}
#endif

- (NSString *)command:(NSString *)text {
  NSDictionary *input = traceInput(text);
  NSString *op = input[@"op"];
  if (![op isKindOfClass:NSString.class]) return nil;
  @synchronized (self) {
    if (![self bound] || NSThread.currentThread != thread || binding) return nil;
    if (key && ![self active]) [self close];
    if ([op isEqual:@"activate"]) return [self activate:input];
    NSDictionary *v = input[@"value"];
    if (![self active] || !sameTrace(key, v ?: input)) return nil;
    if (v) {
      if (input.count != 2) return nil;
#if RNBOX_PRESS
      if (correlation && [op isEqual:@"arm"]) return armPress(self, v) ? @"true" : nil;
#endif
#if RNBOX_TRANSPORT
      if (transport && [op isEqual:@"revoke"] && transportBound(self))
        return attemptCommand(self, op, v);
#endif
      return nil;
    }
    if ([op isEqual:@"renew"] && input.count == 5 && traceNumber(input[@"remainingMs"], 1, 300000)) {
      double now = traceNow();
      if (now >= lease) return nil;
      lease = MIN(until, now + MIN(2000., [input[@"remainingMs"] doubleValue]));
      return @"true";
    }
    if (input.count == 4 && [op isEqual:@"close"]) { [self close]; return @"true"; }
#if RNBOX_TRANSPORT
    if (transport && transportBound(self) && [op isEqual:@"drain"] && input.count == 5 &&
        traceNumber(input[@"limit"], 1, 32)) return drainAttempts(self, [input[@"limit"] unsignedIntegerValue]);
#endif
    return nil;
  }
}
@end
