// Compiled on macOS with the production functions inserted by the test.
// The clock and transactions are controlled inputs. No network is started.
#import <Foundation/Foundation.h>
#include <cassert>

static double nowMs = 1000;
static double traceNow() { return nowMs; }
static NSDictionary *profile;
static NSDictionary *RNBoxConnection() { return profile; }

@interface RNBoxTrace : NSObject {
@public
  NSMutableDictionary *attempts;
  NSMutableSet *seen, *nonces;
  NSMapTable *pairs;
  NSUInteger queued;
  uint64_t last;
  NSDictionary *key, *ticket;
  NSString *armedRoot;
  BOOL consumed, materialized, registered, correlation;
  double until, lease, ticketUntil;
  struct { bool expired() const { return false; } } callback;
}
@property(copy) NSString *surface;
- (BOOL)active;
@end
@implementation RNBoxTrace
- (BOOL)bound { return YES; }
// ACTIVE
@end

static void discardTicket(RNBoxTrace *s) { s->ticket = nil; s->armedRoot = nil; }
// FUNCTIONS

@interface Sample : NSObject
@property(strong) NSURLRequest *request, *originalRequest, *currentRequest;
@property(strong) NSURLResponse *response;
@property(strong) NSArray *transactionMetrics;
@property(strong) NSDateInterval *taskInterval;
@property(strong) NSString *networkProtocolName;
@property NSUInteger redirectCount;
@property NSURLSessionTaskMetricsResourceFetchType resourceFetchType;
@property BOOL isReusedConnection;
@property(strong) NSDate *domainLookupStartDate, *domainLookupEndDate, *connectStartDate, *connectEndDate;
@property(strong) NSDate *secureConnectionStartDate, *secureConnectionEndDate;
@property(strong) NSDate *requestStartDate, *requestEndDate, *responseStartDate, *responseEndDate;
@property int64_t countOfRequestBodyBytesSent, countOfResponseBodyBytesReceived, countOfResponseBodyBytesAfterDecoding;
@property int64_t countOfRequestHeaderBytesSent, countOfResponseHeaderBytesReceived;
@end
@implementation Sample
@end

static NSURLRequest *request(NSString *path) {
  return [NSURLRequest requestWithURL:[NSURL URLWithString:[@"https://example.org" stringByAppendingString:path]]];
}
static NSDate *date(double seconds) { return [NSDate dateWithTimeIntervalSinceReferenceDate:seconds]; }

static Sample *sample(NSString *path, NSInteger status) {
  Sample *t = [Sample new];
  t.originalRequest = t.currentRequest = t.request = request(path);
  t.response = [[NSHTTPURLResponse alloc] initWithURL:t.request.URL statusCode:status HTTPVersion:nil headerFields:nil];
  t.taskInterval = [[NSDateInterval alloc] initWithStartDate:date(0) duration:1];
  t.connectStartDate = date(0);
  t.connectEndDate = date(.1);
  t.secureConnectionStartDate = date(.05);
  t.requestStartDate = t.requestEndDate = date(.1);
  t.responseStartDate = date(.4);
  t.responseEndDate = date(.7);
  t.networkProtocolName = @"h2";
  return t;
}

int main() {
  @autoreleasepool {
    assert(traceInput(@"{\"op\":\"close\"}"));
    assert(!traceInput(@"{\"op\":\"open\",\"op\":\"close\"}"));
    assert(!traceInput(@"{\"value\":{\"a\":1,\"a\":2}}"));
    assert(!traceInput(@"{\"a\":[[1]]}"));
    assert(!traceNumber(@YES) && !traceNumber(@0) && traceNumber(@0,0) && !traceNumber(@9007199254740992LL));
    NSDictionary *side = @{@"pointers":@[@"/ok"], @"headers":@[@"content-type"]};
    NSDictionary *closed = @{@"pointers":@[], @"headers":@[]};
    NSDictionary *rule = @{@"origin":@"https://example.org", @"methods":@[@"GET"], @"path":@"/tasks/:id",
                           @"extensions":@[@"transport"], @"request":side, @"response":side};
    profile = @{@"policy":@{@"networkInspector":@{@"routes":@[rule, @{}]}}};
    assert(!allowedHop(rule, request(@"/tasks/..")));
    assert(!allowedHop(rule, request(@"/tasks/%2F")));
    assert(!allowedHop(rule, request(@".other/tasks/1")));
    assert(allowedHop(rule, request(@"/tasks/101?x=1")));

    RNBoxTrace *s = [RNBoxTrace new];
    s->key = @{@"epoch":NSUUID.UUID.UUIDString, @"captureId":NSUUID.UUID.UUIDString, @"generation":@1};
    s->until = 5000; s->lease = 3000;
    s->attempts = [NSMutableDictionary new]; s->seen = [NSMutableSet new];
    s->correlation = YES; s->nonces = [NSMutableSet new]; s.surface = @"root";
    NSMutableDictionary *v = [s->key mutableCopy];
    v[@"remainingMs"] = @20; v[@"nonce"] = NSUUID.UUID.UUIDString;
    assert(armPress(s,v) && !armPress(s,v) && ticketLive(s,v));
    assert(consumePress(s, json(v)) == v && !consumePress(s, json(v)));
    nowMs += 20;
    assert(!ticketLive(s,v));
    NSMutableDictionary *next = [v mutableCopy];
    next[@"nonce"] = NSUUID.UUID.UUIDString;
    assert(armPress(s,next) && !ticketLive(s,v));
    nowMs += 20;
    assert(!consumePress(s, json(next)));
    next = [next mutableCopy];
    next[@"nonce"] = NSUUID.UUID.UUIDString;
    assert(armPress(s,next));
    s.surface = @"other";
    assert(!ticketLive(s,next));
    v = [s->key mutableCopy];
    v[@"attempt"] = @1; v[@"remainingMs"] = @25; v[@"routeIndex"] = @1;
    assert(!attemptCommand(s,@"open",v));
    v[@"routeIndex"] = @0;
    assert(attemptCommand(s,@"open",v) && !attemptCommand(s,@"open",v));
    NSMutableDictionary *confirm = [s->key mutableCopy];
    confirm[@"attempt"] = @1; confirm[@"rid"] = @0;
    assert(attemptCommand(s,@"confirm",confirm));
    assert(!attemptCommand(s,@"confirm",confirm) && !s->attempts.count);
    for (int i = 2; i <= 34; ++i) {
      v[@"attempt"] = @(i);
      assert((attemptCommand(s,@"open",v) != nil) == (i <= 33));
    }
    nowMs += 25;
    expireAttempts(s);
    assert(!s->attempts.count && [drainAttempts(s) isEqual:@"[]"]);
    nowMs = 3000;
    assert(![s active]);

    Sample *task = sample(@"/tasks/1",200);
    Sample *tx = sample(@"/tasks/1",200);
    task.transactionMetrics = @[tx];
    auto project = [&](NSDictionary *r, double elapsed = 1000) {
      return projectMetrics((NSURLSessionTaskMetrics *)task, (NSURLSessionTask *)task, r, elapsed);
    };
    NSMutableDictionary *results = [NSMutableDictionary new];
    results[@"zero"] = project(rule);
    results[@"jump"] = project(rule,50);
    NSMutableDictionary *narrow = [rule mutableCopy];
    narrow[@"request"] = closed;
    results[@"requestClosed"] = project(narrow);
    narrow[@"response"] = closed;
    results[@"closed"] = project(narrow);
    tx.secureConnectionEndDate = date(.15);
    tx.responseStartDate = date(.01);
    tx.countOfRequestBodyBytesSent = -1;
    results[@"reversed"] = project(rule);
    tx.responseEndDate = nil;
    tx.responseStartDate = nil;
    results[@"broken"] = project(rule);
    tx.isReusedConnection = YES;
    results[@"reuse"] = project(rule);
    tx.resourceFetchType = NSURLSessionTaskMetricsResourceFetchTypeLocalCache;
    results[@"cache"] = project(rule);
    Sample *last = sample(@"/tasks/1",200);
    last.secureConnectionEndDate = date(.09);
    task.transactionMetrics = @[tx,last];
    results[@"unprovenRetry"] = project(rule);
    task.redirectCount = 1;
    results[@"missingHop"] = project(rule);
    task.transactionMetrics = @[sample(@"/tasks/2",307),last];
    results[@"redirect"] = project(rule);
    task.transactionMetrics = @[sample(@"/other",307),last];
    results[@"forbidden"] = project(rule);
    task.redirectCount = 0;
    task.transactionMetrics = @[last,last,last,last,last,last,last,last];
    results[@"bounded"] = project(rule);
    task.transactionMetrics = [task.transactionMetrics arrayByAddingObject:last];
    results[@"overflow"] = project(rule);
    puts([json(results) UTF8String]);
  }
}
