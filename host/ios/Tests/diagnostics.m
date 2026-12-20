#import "../Diagnostics.h"
#include <assert.h>

static NSData *json(id object) {
  return [NSJSONSerialization dataWithJSONObject:object options:0 error:nil];
}

void checkDiagnostics(NSArray *signals, NSArray *cases) {
  for (NSDictionary *row in cases) {
    assert((RBJSSignal(json(row[@"signal"])) != nil) == [row[@"valid"] boolValue]);
  }
  assert(RBValidDiagnosticID(@"h1:a.1-_") && !RBValidDiagnosticID(@"secret?bad"));
  assert(!RBJSSignal([@"{" dataUsingEncoding:NSUTF8StringEncoding]));
  assert(!RBJSSignal(json(@[])));
  for (NSDictionary *signal in signals) {
    assert([RBJSSignal(json(signal)) isEqual:signal]);
    for (NSString *key in @[@"hostRunId", @"generation", @"sessionId", @"requestId", @"message", @"stack", @"value"]) {
      NSMutableDictionary *bad = [signal mutableCopy];
      bad[key] = @"secret";
      assert(!RBJSSignal(json(bad)));
    }
  }
  assert(!RBJSSignal(json(@{@"source":@"native", @"code":@"NATIVE_READY", @"stage":@"load"})));
  NSDictionary *exception = signals[0];
  for (NSDictionary *fields in @[
    @{@"source":@"native"}, @{@"stage":@"hmr"}, @{@"fatal":@1}, @{@"dropped":@YES},
    @{@"dropped":@2147483648LL}, @{@"dropped":@0}, @{@"bundleId":@"not-a-bundle-id"},
    @{@"revisionId":@"ab"}, @{@"frames":@[]}, @{@"frames":@[@{@"line":@NO, @"column":@1}]},
    @{@"frames":@[@{@"line":@1, @"column":@(-1)}]}, @{@"frames":@[@{@"line":@1.5, @"column":@0}]},
    @{@"frames":@[@{@"line":@1, @"column":@0, @"file":@"secret"}]}
  ]) {
    NSMutableDictionary *bad = [exception mutableCopy];
    [bad addEntriesFromDictionary:fields];
    assert(!RBJSSignal(json(bad)));
  }
  NSMutableDictionary *bad = [exception mutableCopy];
  [bad removeObjectForKey:@"bundleId"];
  assert(!RBJSSignal(json(bad)));
  NSMutableArray *frames = [NSMutableArray new];
  for (int i = 0; i < 9; i++) [frames addObject:@{@"line":@1, @"column":@0}];
  bad = [exception mutableCopy];
  bad[@"frames"] = frames;
  assert(!RBJSSignal(json(bad)));
  NSMutableData *padded = [json(exception) mutableCopy];
  while (padded.length < 4096) [padded appendBytes:" " length:1];
  assert(RBJSSignal(padded));
  [padded appendBytes:" " length:1];
  assert(!RBJSSignal(padded));

  NSMutableArray *received = [NSMutableArray new];
  RBDiagnostics *channel = [[RBDiagnostics alloc] initWithSend:^(NSDictionary *event) { [received addObject:event]; }];
  NSDictionary *log = @{@"source":@"console", @"stage":@"runtime", @"code":@"CONSOLE_LOG"};
  for (int i = 0; i < 100; i++) [channel receive:json(log)];
  [channel receive:json(exception)];
  NSDate *limit = [NSDate dateWithTimeIntervalSinceNow:1];
  while (received.count < 26 && limit.timeIntervalSinceNow > 0)
    [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
  assert(received.count == 26 && [received containsObject:cases[0][@"signal"]] && [received.lastObject isEqual:exception]);
  [channel receive:json(exception)];
  [channel drain];
  assert(received.count == 27 && [received.lastObject isEqual:exception]);
  [channel receive:json(log)];
  [channel close];
  assert(received.count == 28 && [received.lastObject isEqual:log]);
  assert([RBDeferSignal(log, signals[1]) isEqual:cases[1][@"signal"]]);
  NSDictionary *mixed = RBDeferSignal(cases[1][@"signal"], exception);
  assert([mixed[@"dropped"] isEqual:@3] && [mixed[@"logDropped"] isEqual:@4]);
  assert([RBDeferSignal(nil, exception)[@"code"] isEqual:@"NATIVE_COVERAGE_INCOMPLETE"]);
  [channel receive:json(exception)];
  [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
  assert(received.count == 28);
}
