#import "../DevTools.h"
#include <assert.h>

static NSTimeInterval now(void) { return NSProcessInfo.processInfo.systemUptime; }

static NSString *message(NSDictionary *response, NSString *key) {
  NSMutableDictionary *copy = [response mutableCopy];
  copy[@"id"] = key;
  NSData *data = [NSJSONSerialization dataWithJSONObject:copy options:0 error:nil];
  return [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
}

void checkChannel(NSArray *pairs) {
  __block NSDictionary *sent;
  RBDevTools *channel = [[RBDevTools alloc] initWithSend:^(NSString *json) {
    sent = [NSJSONSerialization JSONObjectWithData:[json dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
  }];
  __block int received = 0;
  __block NSDictionary *result;
  __block NSString *error;
  RBDevToolsReply capture = ^(NSDictionary *data, NSString *code) {
    received++;
    result = data;
    error = code;
  };
  [channel request:pairs[0] deadline:now()+1 reply:capture];
  assert(!sent && [error isEqual:@"UNSUPPORTED"]);
  [channel ready];
  NSMutableSet *ids = [NSMutableSet new];
  for (NSUInteger i = 0; i < pairs.count; i += 2) {
    int before = received;
    [channel request:pairs[i] deadline:now()+1 reply:capture];
    NSString *key = sent[@"id"];
    assert(key && ![ids containsObject:key] && ![key isEqual:pairs[i][@"id"]]);
    [ids addObject:key];
    assert([sent[@"timeoutMs"] integerValue] > 0 && [sent[@"timeoutMs"] integerValue] <= 1000);
    [channel receive:message(pairs[i+1], @"wrong")];
    [channel receive:@"[]"];
    [channel receive:@"bad"];
    [channel receive:[@"x" stringByPaddingToLength:262145 withString:@"x" startingAtIndex:0]];
    assert(received == before);
    [channel receive:message(pairs[i+1], key)];
    [channel receive:message(pairs[i+1], key)];
    assert(received == before+1);
    if (pairs[i+1][@"result"]) assert([result isEqual:pairs[i+1][@"result"]] && !error);
    else assert(!result && [error isEqual:pairs[i+1][@"code"]]);
  }

  for (NSDictionary *invalid in @[
    @{@"ok": @1, @"result": pairs[1][@"result"]},
    @{@"ok": @YES, @"result": pairs[3][@"result"]},
    @{@"ok": @YES, @"extra":@"secret", @"result":pairs[1][@"result"]},
    @{@"ok": @YES, @"result": @{@"commitSeq": @1, @"omitted": @0, @"owners": @[@{@"tag": @99, @"components": @[]}]}},
    @{@"ok": @YES, @"result": @{@"commitSeq": @1, @"omitted": @0, @"owners": @[@{@"tag": @18, @"components": @[]}, @{@"tag": @18, @"components": @[]}]}}
  ]) {
    [channel request:pairs[0] deadline:now()+1 reply:capture];
    [channel receive:message(invalid, sent[@"id"])];
    assert(!result && [error isEqual:@"HOST_ERROR"]);
  }
  [channel request:@{@"op":@"network", @"mode":@"read"} deadline:now()+1 reply:capture];
  [channel receive:message(@{@"ok":@YES, @"result":@{@"source":@"xhr", @"dropped":@0, @"pendingRequests":@1,
      @"requests":@[@{@"method":@"GET", @"id":@1, @"state":@"pending", @"ms":@0, @"url":@"secret"}]}}, sent[@"id"])];
  assert(!result && [error isEqual:@"HOST_ERROR"]);
  [channel request:pairs[0] deadline:now()-1 reply:capture];
  assert(!result && [error isEqual:@"TIMEOUT"]);
  int before = received;
  [channel request:pairs[0] deadline:now()+0.02 reply:capture];
  NSDate *limit = [NSDate dateWithTimeIntervalSinceNow:2];
  while (received == before && limit.timeIntervalSinceNow > 0)
    [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
  [channel receive:message(pairs[1], sent[@"id"])];
  assert(received == before+1 && [error isEqual:@"TIMEOUT"]);
  [channel request:pairs[0] deadline:now()+1 reply:capture];
  [channel close];
  [channel ready];
  [channel receive:message(pairs[1], sent[@"id"])];
  assert(received == before+1 && !channel.available);

  channel = [[RBDevTools alloc] initWithSend:^(NSString *ignored) {}];
  [channel ready];
  for (int i = 0; i < 32; i++) [channel request:pairs[0] deadline:now()+1 reply:capture];
  [channel request:pairs[0] deadline:now()+1 reply:capture];
  assert(received == before+2 && [error isEqual:@"SESSION_BUSY"]);
  [channel fail];
  [channel fail];
  assert(received == before+34 && !channel.available && [error isEqual:@"HOST_ERROR"]);
}
