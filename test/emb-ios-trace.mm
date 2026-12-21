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
// FIELDS
  NSMutableSet *nonces;
  BOOL transport; dispatch_source_t timer;
  NSDictionary *key, *ticket;
  NSString *armedRoot;
  BOOL consumed, materialized, registered, correlation;
  double until, lease, ticketUntil;
  struct { bool expired() const { return false; } } callback;
}
@property(copy) NSString *surface;
- (BOOL)active;
- (void)close;
- (void)setup;
- (void)invalidate;
@end
@implementation RNBoxTrace
- (BOOL)bound { return YES; }
// ACTIVE
#define RNBOX_TRANSPORT 1
// CLOSE
- (void)setup {
  BOOL http = YES;
// SETUP
}
- (void)invalidate { [self close]; }
@end

static void discardTicket(RNBoxTrace *s) { s->ticket = nil; s->armedRoot = nil; }
@class RCTNetworkTask;
// FUNCTIONS

static void (^duringProjection)();
@interface Sample : NSObject
@property(strong) RCTNetworkTask *owner;
@property(strong) NSURLRequest *request, *originalRequest, *currentRequest;
@property(strong) NSURLResponse *response;
@property(nonatomic,strong) NSArray *transactionMetrics;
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
@synthesize transactionMetrics = _transactionMetrics;
- (NSArray *)transactionMetrics {
  if (duringProjection) duringProjection();
  return _transactionMetrics;
}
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

// Simulate RN's stock handler, token lifetime and callback order. The subclass,
// projection, permit commands and settlement logic come from the shipped sources.
@protocol RCTURLRequestDelegate <NSObject>
@end
enum { RCTNetworkTaskInProgress = 1 };
@class Sample;
@interface RCTNetworkTask : NSObject <RCTURLRequestDelegate>
@property(strong) NSNumber *requestID;
@property(strong) NSURLRequest *request;
@property(weak) id requestToken;
@property int status;
@end
@implementation RCTNetworkTask
@end

static void (^duringCompletion)();
static unsigned sends, completions, cancellations;

@interface RCTHTTPRequestHandler : NSObject
@end
@implementation RCTHTTPRequestHandler
- (NSURLSessionDataTask *)sendRequest:(NSURLRequest *)r withDelegate:(id<RCTURLRequestDelegate>)delegate {
  ++sends;
  Sample *t = sample(r.URL.path,200);
  t.owner = (RCTNetworkTask *)delegate;
  t.owner.requestToken = t;
  t.owner.status = RCTNetworkTaskInProgress;
  t.transactionMetrics = @[sample(r.URL.path,200)];
  return (NSURLSessionDataTask *)t;
}
- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task didCompleteWithError:(NSError *)error {
  ++completions;
  Sample *t = (Sample *)task;
  t.owner.requestToken = nil;
  t.owner.status = 2;
  t.owner = nil;
  if (duringCompletion) duringCompletion();
}
- (void)cancelRequest:(NSURLSessionDataTask *)task { ++cancellations; }
- (void)invalidate {}
@end

@interface FakeSession : NSObject
@property(weak) id delegate;
@end
@implementation FakeSession
@end
static BOOL transportBound(RNBoxTrace *s) { return s->handler != nil; }
// HANDLER

static void fastVectors() {
  RNBoxTrace *s = [RNBoxTrace new];
  RNBoxHTTP *http = [RNBoxHTTP new];
  FakeSession *session = [FakeSession new];
  session.delegate = http;
  http.scope = s;
  s->handler = http;
  auto reset = [&] {
    [s close];
    nowMs = 1000;
    s->key = @{@"epoch":NSUUID.UUID.UUIDString, @"captureId":NSUUID.UUID.UUIDString, @"generation":@1};
    s->transport = YES;
    s->until = s->lease = 10000;
    [s setup];
  };
  auto scoped = [s](NSDictionary *fields) {
    NSMutableDictionary *command = [s->key mutableCopy];
    [command addEntriesFromDictionary:fields];
    return command;
  };
  auto open = [s, scoped](int n) {
    assert(attemptCommand(s, @"open", scoped(@{@"attempt":@(n), @"routeIndex":@0, @"remainingMs":@8000})));
  };
  auto confirm = [s, scoped](int n, int rid) {
    return attemptCommand(s, @"confirm", scoped(@{@"attempt":@(n), @"rid":@(rid)})) != nil;
  };
  auto revoke = [s, scoped](int n) { assert(attemptCommand(s, @"revoke", scoped(@{@"attempt":@(n)}))); };
  auto send = [http](int rid) {
    RCTNetworkTask *owner = [RCTNetworkTask new];
    owner.requestID = @(rid);
    owner.request = request(@"/tasks/1");
    return (Sample *)[http sendRequest:owner.request withDelegate:owner];
  };
  auto metrics = [http, session](Sample *task, int size) {
    auto hook = duringProjection;
    duringProjection = nil;
    [(Sample *)task.transactionMetrics.firstObject setCountOfResponseBodyBytesReceived:size];
    duringProjection = hook;
    nowMs = MAX(nowMs, 2000.);
    [http URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task
           didFinishCollectingMetrics:(NSURLSessionTaskMetrics *)task];
  };
  auto finish = [http, session](Sample *task, NSError *error = nil) {
    [http URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task didCompleteWithError:error];
  };
  auto cancel = [http](Sample *task) { [http cancelRequest:(NSURLSessionDataTask *)task]; };
  auto drain = [s] {
    NSData *bytes = [drainAttempts(s,32) dataUsingEncoding:NSUTF8StringEncoding];
    assert(bytes && bytes.length <= 262144);
    return (NSArray *)[NSJSONSerialization JSONObjectWithData:bytes options:0 error:nil];
  };
  auto expect = [drain](int n, int rid, int size) {
    NSArray *rows = drain();
    assert(rows.count == 1);
    NSDictionary *row = rows[0];
    assert([row[@"attempt"] isEqual:@(n)] && [row[@"rid"] isEqual:@(rid)]);
    NSArray *metrics = row[@"section"][@"transactions"][0][@"metrics"];
    NSNumber *bytes = nil;
    for (NSDictionary *m in metrics) if ([m[@"name"] isEqual:@"responseBody"]) bytes = m[@"bytes"];
    assert([bytes isEqual:@(size)] && drain().count == 0);
  };
  for (int order = 0; order < 5; ++order) {
    reset();
    open(1);
    @autoreleasepool {
      Sample *task = send(0);
      if (order == 0) assert(confirm(1,0));
      if (order == 1) duringProjection = ^{ assert(confirm(1,0)); };
      metrics(task,41);
      duringProjection = nil;
      if (order == 2) assert(confirm(1,0));
      assert(!drain().count);
      duringCompletion = ^{
        if (order == 3) assert(confirm(1,0));
        assert(!drain().count);
      };
      finish(task);
      duringCompletion = nil;
    }
    if (order == 4) {
      assert(!drain().count);
      assert(confirm(1,0));
    }
    expect(1,0,41);
    assert(!s->queued && !s->pairs.count && !s->attempts.count);
  }
  assert(sends == 5 && completions == 5 && cancellations == 0);

  auto empty = [s, drain] {
    assert(!drain().count && !s->pairs.count && !s->queued);
  };
  // Sharing a match must preserve every candidate. A distinct matching
  // route still makes the request ambiguous, even with identical fields.
  reset();
  for (int i = 1; i <= 32; ++i) open(i);
  Sample *shared = send(99);
  assert(s->pairs.count == 1 && ((RNBoxPair *)s->pairs.firstObject)->eligible.count == 32);
  metrics(shared,32); finish(shared);
  assert(confirm(32,99)); expect(32,99,32);
  reset(); open(1);
  NSDictionary *savedProfile = profile;
  NSDictionary *original = profile[@"policy"][@"networkInspector"][@"routes"][0];
  profile = @{@"policy":@{@"networkInspector":@{@"routes":@[original, [original mutableCopy]]}}};
  assert(attemptCommand(s, @"open", scoped(@{@"attempt":@2, @"routeIndex":@1, @"remainingMs":@8000})));
  Sample *ambiguous = send(100);
  assert(!s->pairs.count);
  metrics(ambiguous,1); finish(ambiguous); empty();
  profile = savedProfile;
  // All three tasks share a rule. The foreign task never receives a grant.
  reset(); open(1); open(2);
  Sample *a = send(11), *b = send(22), *foreign = send(33);
  metrics(a,1); metrics(foreign,3); metrics(b,2);
  finish(b); finish(a); finish(foreign);
  assert(s->pairs.count == 3 && !drain().count);
  assert(confirm(2,22)); expect(2,22,2);
  assert(confirm(1,11)); expect(1,11,1);
  empty();

  // No joining by ID alone, including while another eligible permit survives.
  reset(); open(1); open(2);
  a = send(7); open(3); revoke(1);
  metrics(a,1); finish(a);
  assert(confirm(3,7)); empty();
  reset(); open(1); a = send(7);
  assert(confirm(1,8)); metrics(a,1); finish(a); empty();
  reset(); open(1); a = send(7);
  metrics(a,1); finish(a); assert(confirm(1,8)); empty();
  reset(); open(1); a = send(7);
  metrics(a,1); finish(a); revoke(1); open(2);
  assert(confirm(2,7)); empty();

  // Two matching pairs must disqualify each other in either arrival order.
  for (int early = 0; early <= 1; ++early) {
    reset(); open(1);
    a = send(7); b = send(7);
    if (early) assert(confirm(1,7));
    metrics(a,1); finish(a); metrics(b,2); finish(b);
    assert(!confirm(1,7)); empty();
  }
  reset(); open(1);
  a = send(7); b = send(7);
  metrics(a,1); finish(a);
  NSUInteger otherBytes = 262144 - s->queued;
  s->queued += otherBytes;
  metrics(b,2); finish(b);
  assert(s->queued == otherBytes && !confirm(1,7));
  s->queued -= otherBytes;
  empty();
  reset(); open(1); open(2);
  a = send(7); b = send(8);
  metrics(a,1); finish(a); metrics(b,2); finish(b);
  assert(confirm(1,7) && confirm(2,8));
  assert(!confirm(1,8) && !s->attempts.count); empty();
  reset(); open(1); a = send(7);
  metrics(a,1); finish(a);
  assert(confirm(1,7) && !confirm(1,7)); empty();

  reset(); open(1); open(2); a = send(7);
  metrics(a,1); finish(a);
  assert(confirm(1,7) && !confirm(2,7) && !s->attempts.count); empty();
  reset(); open(1); open(2); a = send(7);
  metrics(a,1); finish(a); revoke(2);
  assert(confirm(1,7) && !confirm(2,7) && !s->attempts.count); empty();

  // Revocation and cancellation can enter while projection is outside the lock
  // or while stock completion is consuming its delegate and clearing the token.
  for (int phase = 0; phase < 4; ++phase) {
    reset(); open(1); Sample *task = send(7);
    auto interrupt = ^{ if (phase % 2) revoke(1); else cancel(task); };
    if (phase < 2) duringProjection = interrupt;
    metrics(task,1);
    duringProjection = nil;
    if (phase >= 2) duringCompletion = interrupt;
    finish(task);
    duringCompletion = nil;
    if (!(phase % 2)) assert(confirm(1,7));
    empty();
  }
  assert(cancellations == 2);
  reset(); open(1); a = send(7);
  metrics(a,1); finish(a); cancel(a); assert(confirm(1,7)); empty();
  reset(); open(1); a = send(7);
  metrics(a,1); finish(a,[NSError errorWithDomain:@"error" code:1 userInfo:nil]);
  assert(confirm(1,7)); empty();
  reset(); open(1); a = send(7);
  metrics(a,1); a.owner.requestToken = nil; finish(a); assert(confirm(1,7)); empty();
  reset(); open(1); a = send(7);
  metrics(a,1); a.owner.requestID = @8; finish(a); assert(confirm(1,7)); empty();
  reset(); open(1); a = send(7);
  a.currentRequest = request(@"/other");
  metrics(a,1); finish(a); assert(confirm(1,7));
  NSDictionary *denied = drain().firstObject[@"section"];
  assert(([denied isEqual:@{@"state":@"denied", @"reason":@"policy", @"dropped":@0}]));
  empty();

  reset(); open(1); a = send(7);
  metrics(a,1); finish(a); nowMs += 2000;
  assert(confirm(1,7)); empty();
  reset(); open(1); a = send(7); assert(confirm(1,7));
  metrics(a,1); finish(a); nowMs += 3000; empty();
  reset(); open(1); a = send(7); metrics(a,1);
  [s close]; assert(!s->attempts && !s->pairs && !s->queued);
  reset(); open(1); finish(a); assert(confirm(1,7)); empty();

  reset(); open(1);
  __weak Sample *orphan;
  __weak RCTNetworkTask *owner;
  @autoreleasepool {
    Sample *task = send(7);
    orphan = task; owner = task.owner;
    metrics(task,1);
    assert(s->queued);
  }
  assert(!orphan && !owner); empty();

  // A live detached slot counts against both caps. Refuse excess without eviction.
  reset(); open(1); a = send(7); b = send(8);
  metrics(a,1); finish(a);
  NSUInteger reserved = s->queued;
  s->queued = 262144;
  metrics(b,2); finish(b);
  assert(s->queued == 262144 && s->pairs.count == 1);
  s->queued = reserved;
  assert(confirm(1,7)); expect(1,7,1); empty();

  reset();
  NSMutableArray *batch = [NSMutableArray new];
  for (int i = 1; i <= 32; ++i) { open(i); [batch addObject:send(i)]; }
  for (int i = 1; i <= 32; ++i) {
    metrics(batch[i-1],i); finish(batch[i-1]);
  }
  [batch removeAllObjects];
  a = send(33); metrics(a,33); finish(a);
  assert(s->pairs.count == 32 && s->queued <= 262144 && !drain().count);
  for (int i = 32; i >= 1; --i) assert(confirm(i,i));
  NSData *part = [drainAttempts(s,8) dataUsingEncoding:NSUTF8StringEncoding];
  NSArray *firstBatch = [NSJSONSerialization JSONObjectWithData:part options:0 error:nil];
  assert(firstBatch.count == 8 && s->attempts.count == 24);
  NSArray *rest = drain();
  assert(rest.count == 24 && !s->attempts.count);
  NSArray *all = [firstBatch arrayByAddingObjectsFromArray:rest];
  assert([NSSet setWithArray:[all valueForKey:@"attempt"]].count == 32);
  empty();
  assert(sends == completions + 1); // The orphan was deliberately collected without completion.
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
    assert(!s->attempts.count && [drainAttempts(s,32) isEqual:@"[]"]);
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
    fastVectors();
    puts([json(results) UTF8String]);
  }
}
