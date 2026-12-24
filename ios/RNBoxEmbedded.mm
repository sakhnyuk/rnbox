#if DEBUG && (POD_CONFIGURATION_DEBUG || RNBOX_SWIFTPM_DEBUG)
#import <React/RCTNetworking.h>
#import <React/RCTHTTPRequestHandler.h>
#include "RNBoxWire.inc"
#include "RNBoxChannel.inc"
#include "RNBoxSurface.inc"
#include "RNBoxPress.inc"
#include "RNBoxExtensions.inc"

#define RNBOX_STRING_IMPL(x) #x
#define RNBOX_STRING(x) RNBOX_STRING_IMPL(x)
static NSString *const version = @RNBOX_STRING(RNBOX_VERSION);

static NSString *processID() {
  static NSString *instance = uuid();
  return instance;
}

@interface RNBoxEmbedded : NSObject <RCTBridgeModule, RCTInvalidating>
@property(nonatomic, weak) RCTSurfacePresenter *surfacePresenter;
@end

static __weak RNBoxEmbedded *owner;

@implementation RNBoxEmbedded {
  BOOL _invalid, _issued, _polling, _publishing;
  NSString *_runtime, *_instance, *_app, *_project, *_phase, *_previousConnection;
  RNBoxSurface *_surface;
  RNBoxChannel *_channel;
  NSURL *_blocked;
  NSTimer *_timer;
  double _retryAt, _delay, _deadline, _traceUntil, _started;
  NSDictionary *_binding, *_scope, *_probe, *_ready, *_pending, *_trace;
  NSMutableArray<NSDictionary *> *_outbox;
  NSMutableSet *_seen;
  NSMutableArray<NSString *> *_events;
  RCTPromiseResolveBlock _receive;
  RCTPromiseRejectBlock _reject;
  RNBoxMetrics *_metrics;
  RNBoxReceipt *_receipt;
}
RCT_EXPORT_MODULE(RNBoxEmbedded)
@synthesize viewRegistry_DEPRECATED = _viewRegistry_DEPRECATED;
@synthesize bundleManager = _bundleManager;
@synthesize moduleRegistry = _moduleRegistry;

+ (BOOL)requiresMainQueueSetup { return NO; }
- (dispatch_queue_t)methodQueue { return dispatch_get_main_queue(); }

RCT_EXPORT_METHOD(attach:(NSString *)json resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject) {
  NSDictionary *input = object(json);
  if (_invalid || _runtime || !shape(input,@"version packageVersion projectId") ||
      !integer(input[@"version"],7,7) || !matches(input[@"projectId"],@"[a-f0-9]{64}") || ![input[@"packageVersion"] isEqual:version])
    return reject(@"VERSION_MISMATCH",@"VERSION_MISMATCH",nil);
  if (owner && owner != self) [owner invalidate];
  owner = self;
  _project = input[@"projectId"];
  _instance = processID();
  _runtime = uuid();
  _app = NSBundle.mainBundle.bundleIdentifier;
  _surface = [RNBoxSurface new];
  _events = [NSMutableArray new];
  [self installCollector];
  resolve([[NSString alloc] initWithData:encode(@{@"version":@7,@"runtime":_runtime,@"packageVersion":version})
      encoding:NSUTF8StringEncoding]);
  __weak RNBoxEmbedded *weak = self;
  _timer = [NSTimer scheduledTimerWithTimeInterval:1 repeats:YES block:^(NSTimer *timer) {
    if (!weak) [timer invalidate];
    else [weak tick];
  }];
  [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(foreground:)
      name:UIApplicationDidBecomeActiveNotification object:nil];
  [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(background:)
      name:UIApplicationDidEnterBackgroundNotification object:nil];
  [self tick];
}
- (void)foreground:(NSNotification *)note { [self tick]; }
- (void)background:(NSNotification *)note { [self disconnect:@"disconnect" retry:NO]; }
- (NSURL *)bundle { return self.bundleManager.bundleURL; }
- (BOOL)active {
  return !_invalid && owner == self && _app.length && [_app isEqual:NSBundle.mainBundle.bundleIdentifier] &&
      UIApplication.sharedApplication.applicationState == UIApplicationStateActive;
}
- (NSString *)locate {
  if (![self active]) return @"STALE_TARGET";
  _surface.presenter = self.surfacePresenter;
  _surface.registry = self.viewRegistry_DEPRECATED;
  return [_surface locate];
}
RCT_EXPORT_METHOD(next:(NSString *)runtime resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject) {
  if (_invalid || ![_runtime isEqual:runtime] || _receive) return reject(@"CLOSED",@"CLOSED",nil);
  if (_events.count) {
    NSString *first = _events.firstObject;
    [_events removeObjectAtIndex:0];
    return resolve(first);
  }
  _receive = resolve;
  _reject = reject;
}
- (void)emit:(NSDictionary *)event {
  NSData *data = encode(event);
  if (!data.length || data.length > frameLimit || _events.count >= 64) {
    [self disconnect:@"disconnect" retry:YES];
    return;
  }
  NSString *s = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
  if (_receive) {
    RCTPromiseResolveBlock resolve = _receive;
    _receive = nil;
    _reject = nil;
    resolve(s);
  } else [_events addObject:s];
}
- (void)clearPending {
  [_receipt invalidate];
  _receipt = nil;
  _pending = nil;
  _phase = nil;
  _issued = NO;
}
- (void)reset:(NSString *)reason {
  [self clearPending];
  [_surface clear:nil];
  [self stopTrace];
  _ready = nil;
  if (_scope) {
    [_events removeAllObjects];
    NSDictionary *scope = _scope;
    _scope = nil;
    [self emit:@{@"type":@"invalidate",@"scope":scope,@"reason":reason}];
  }
}
- (void)invalidate {
  if (!NSThread.isMainThread) {
    dispatch_async(dispatch_get_main_queue(),^{ [self invalidate]; });
    return;
  }
  _invalid = YES;
  [_timer invalidate];
  [NSNotificationCenter.defaultCenter removeObserver:self];
  [_metrics invalidate];
  _metrics = nil;
  if (_reject) _reject(@"CLOSED",@"CLOSED",nil);
  _receive = nil;
  _reject = nil;
  [self disconnect:@"reload" retry:NO];
  [_events removeAllObjects];
  if (owner == self) owner = nil;
}

#include "RNBoxSession.inc"
#include "RNBoxCommands.inc"
@end
#endif
