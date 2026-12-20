#import "Diagnostics.h"

static BOOL characters(NSString *value, NSString *allowed, NSUInteger min, NSUInteger max) {
  return [value isKindOfClass:NSString.class] && value.length >= min && value.length <= max &&
      [value rangeOfCharacterFromSet:[NSCharacterSet characterSetWithCharactersInString:allowed].invertedSet].location == NSNotFound;
}

BOOL RBValidDiagnosticID(NSString *identifier) {
  return characters(identifier, @"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.:-", 1, 128);
}

static BOOL number(NSNumber *value, int min) {
  return [value isKindOfClass:NSNumber.class] && CFGetTypeID((__bridge CFTypeRef)value) != CFBooleanGetTypeID() &&
      value.intValue >= min && [value isEqual:@(value.intValue)];
}

// Mirror jsSignalSchema. Unknown keys, arbitrary strings and native codes must
// never cross the WebSocket, even if app code calls the TurboModule directly.
NSDictionary *RBJSSignal(NSData *bytes) {
  if (!bytes.length || bytes.length > 4096) return nil;
  NSDictionary *signal = [NSJSONSerialization JSONObjectWithData:bytes options:0 error:nil];
  if (![signal isKindOfClass:NSDictionary.class]) return nil;
  NSString *code = signal[@"code"];
  if (![code isKindOfClass:NSString.class]) return nil;
  static NSDictionary *kinds;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    kinds = @{
      @"JS_EXCEPTION":@[@"js", @"runtime"], @"JS_REJECTION":@[@"js", @"runtime"],
      @"JS_COVERAGE_INCOMPLETE":@[@"js", @"runtime"],
      @"REACT_ERROR":@[@"react", @"render"], @"REACT_WARNING":@[@"react", @"render"],
      @"REACT_COMMIT":@[@"react", @"render"],
      @"CONSOLE_LOG":@[@"console", @"runtime"], @"CONSOLE_ERROR":@[@"console", @"runtime"],
      @"CONSOLE_WARNING":@[@"console", @"runtime"],
      @"HMR_ERROR":@[@"hmr", @"hmr"], @"HMR_APPLIED":@[@"hmr", @"hmr"],
    };
  });
  NSArray *kind = kinds[code];
  if (!kind || ![signal[@"source"] isEqual:kind[0]] || ![signal[@"stage"] isEqual:kind[1]]) return nil;
  NSUInteger keys = 3;
  if (signal[@"dropped"]) {
    if (!number(signal[@"dropped"], 1)) return nil;
    keys++;
  }
  if (signal[@"logDropped"]) {
    if (![code isEqual:@"CONSOLE_LOG"] || !number(signal[@"logDropped"], 1)) return nil;
    keys++;
  }
  NSString *hex = @"0123456789abcdef";
  if ([code isEqual:@"REACT_COMMIT"] || [code isEqual:@"HMR_APPLIED"]) {
    if ([code isEqual:@"REACT_COMMIT"]) {
      if (!number(signal[@"commitSeq"], 1)) return nil;
      keys++;
    }
    if (signal[@"revisionId"] || [code isEqual:@"HMR_APPLIED"]) {
      if (!characters(signal[@"revisionId"], hex, 1, 64)) return nil;
      keys++;
    }
  } else if (![code isEqual:@"JS_COVERAGE_INCOMPLETE"]) {
    if (signal[@"fatal"]) {
      if (![kind[0] isEqual:@"js"] && ![kind[0] isEqual:@"react"]) return nil;
      if (signal[@"fatal"] != (__bridge id)kCFBooleanTrue && signal[@"fatal"] != (__bridge id)kCFBooleanFalse) return nil;
      keys++;
    }
    if (signal[@"bundleId"]) {
      if (!characters(signal[@"bundleId"], hex, 16, 64)) return nil;
      keys++;
    }
    NSArray *frames = signal[@"frames"];
    if (frames) {
      if (!signal[@"bundleId"] || ![frames isKindOfClass:NSArray.class] || !frames.count || frames.count > 8) return nil;
      for (NSDictionary *frame in frames) {
        if (![frame isKindOfClass:NSDictionary.class] || frame.count != 2 ||
            !number(frame[@"line"], 1) || !number(frame[@"column"], 0)) return nil;
      }
      keys++;
    }
  }
  return signal.count == keys ? signal : nil;
}

// Keep one real log as the carrier for skipped logs. A dropped signal's own
// coverage loss must survive both queues, even if its code was CONSOLE_LOG.
NSDictionary *RBDeferSignal(NSDictionary *pending, NSDictionary *signal) {
  BOOL log = [signal[@"code"] isEqual:@"CONSOLE_LOG"];
  NSUInteger lost = [pending[@"dropped"] unsignedIntegerValue] + [signal[@"dropped"] unsignedIntegerValue] + !log;
  NSUInteger logs = [pending[@"logDropped"] unsignedIntegerValue] + [signal[@"logDropped"] unsignedIntegerValue] +
      [pending[@"code"] isEqual:@"CONSOLE_LOG"] + log;
  if (!logs) return @{@"source":@"native", @"stage":@"runtime", @"code":@"NATIVE_COVERAGE_INCOMPLETE",
                      @"dropped":@(MIN(lost, INT_MAX))};
  NSMutableDictionary *result = [@{@"source":@"console", @"stage":@"runtime", @"code":@"CONSOLE_LOG"} mutableCopy];
  if (logs > 1) result[@"logDropped"] = @(MIN(logs - 1, INT_MAX));
  if (lost) result[@"dropped"] = @(MIN(lost, INT_MAX));
  return result;
}

@implementation RBDiagnostics {
  void (^_send)(NSDictionary *);
  NSMutableArray<NSDictionary *> *_pending;
  NSDictionary *_deferred;
}

- (instancetype)initWithSend:(void (^)(NSDictionary *))send {
  if ((self = [super init])) {
    _send = [send copy];
    _pending = [NSMutableArray new];
  }
  return self;
}

- (void)receive:(NSData *)bytes {
  NSDictionary *signal = RBJSSignal(bytes);
  if (!signal) return;
  @synchronized (self) {
    if (!_send) return;
    // Reserve room for errors and recovery after a burst of console output.
    if (_pending.count >= ([signal[@"code"] isEqual:@"CONSOLE_LOG"] ? 24 : 32)) {
      _deferred = RBDeferSignal(_deferred, signal);
      return;
    }
    [_pending addObject:signal];
    if (_pending.count > 1) return;
  }
  dispatch_async(dispatch_get_main_queue(), ^{ [self drain]; });
}

// Detach one bounded batch on main. Never call the socket under the JS lock.
- (void)drain {
  [self deliverClosing:NO];
}

- (void)close {
  [self deliverClosing:YES];
}

- (void)deliverClosing:(BOOL)closing {
  NSArray *batch;
  NSDictionary *deferred;
  void (^send)(NSDictionary *);
  @synchronized (self) {
    send = _send;
    if (closing) _send = nil;
    if (!_pending.count || !send) return;
    batch = _pending;
    _pending = [NSMutableArray new];
    deferred = _deferred;
    _deferred = nil;
  }
  for (NSDictionary *signal in batch) {
    send(signal);
    if (deferred) {
      send(deferred);
      deferred = nil;
    }
  }
}
@end
