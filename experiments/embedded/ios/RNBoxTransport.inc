#import <React/RCTNetworking.h>
#import <React/RCTHTTPRequestHandler.h>
#import <React/RCTDataRequestHandler.h>
#import <React/RCTFileRequestHandler.h>

// A permit never owns a task, session, request, delegate or metrics object.
@interface RNBoxAttempt : NSObject {
@public
  NSDictionary *rule;
  NSNumber *rid;
  double deadline;
}
@end
@implementation RNBoxAttempt
@end

@interface RNBoxPair : NSObject {
@public
  __weak RCTNetworkTask *owner;
  __weak NSURLSessionTask *task;
  // Only the original permit objects can qualify, even after RN clears the token.
  NSMutableDictionary<NSNumber *, RNBoxAttempt *> *eligible;
  NSNumber *witness;
  NSData *section;
  double started, deadline;
  BOOL finishing, completed;
}
@end
@implementation RNBoxPair
@end

static BOOL traceHTTPAvailable() {
  return ![RCTHTTPRequestHandler instancesRespondToSelector:@selector(URLSession:task:didFinishCollectingMetrics:)];
}

static BOOL transportBound(RNBoxTrace *s) {
  RCTNetworking *net = s->network;
  return s->handler && net && net.moduleRegistry == s->registry && traceHTTPAvailable();
}

// Reserve the ABI 1 envelope (two UUIDs, three safe integers, keys and punctuation).
static NSUInteger pairBytes(NSData *section) { return section ? section.length + 256 : 0; }

static void forgetPair(RNBoxTrace *s, RNBoxPair *pair) {
  if (!pair || ![s->pairs containsObject:pair]) return;
  s->queued -= pairBytes(pair->section);
  [s->pairs removeObjectIdenticalTo:pair];
  pair->eligible = nil;
  pair->section = nil;
  pair->witness = nil;
}

static void forgetAttempt(RNBoxTrace *s, NSNumber *number) {
  if (!s->attempts[number]) return;
  [s->attempts removeObjectForKey:number];
  for (RNBoxPair *pair in [s->pairs copy]) {
    [pair->eligible removeObjectForKey:number];
    if (!pair->eligible.count) forgetPair(s, pair);
  }
}

static void expireAttempts(RNBoxTrace *s) {
  double now = traceNow();
  for (NSNumber *number in s->attempts.allKeys) {
    RNBoxAttempt *p = s->attempts[number];
    if (now >= p->deadline) forgetAttempt(s, number);
  }
  for (RNBoxPair *pair in [s->pairs copy]) {
    if (now >= pair->deadline || (!pair->finishing && !pair->completed && (!pair->task || !pair->owner)))
      forgetPair(s, pair);
  }
}

// Called on both arrival paths. A confirmed ID excludes every other permit.
// A seen ID without its original permit is never eligible for another match.
static BOOL narrowPair(RNBoxTrace *s, RNBoxPair *pair, NSNumber *rid) {
  BOOL seen = [s->seen containsObject:rid];
  for (NSNumber *n in pair->eligible.allKeys) {
    RNBoxAttempt *p = pair->eligible[n];
    if (s->attempts[n] != p || ((seen || p->rid) && ![p->rid isEqual:rid]))
      [pair->eligible removeObjectForKey:n];
  }
  if (pair->eligible.count && (!seen || pair->eligible.count == 1)) return YES;
  forgetPair(s, pair);
  return NO;
}

static void rejectProof(RNBoxTrace *s, RNBoxAttempt *claimant, NSNumber *rid) {
  if (s->seen.count < 4096) [s->seen addObject:rid];
  for (NSNumber *n in s->attempts.allKeys) {
    RNBoxAttempt *p = s->attempts[n];
    if (p == claimant || [p->rid isEqual:rid]) forgetAttempt(s, n);
  }
  for (RNBoxPair *pair in [s->pairs copy])
    if ([pair->witness isEqual:rid]) forgetPair(s, pair);
}

static NSString *attemptCommand(RNBoxTrace *s, NSString *op, NSDictionary *v) {
  NSNumber *number = v[@"attempt"];
  if (!traceNumber(number)) return nil;
  expireAttempts(s);
  RNBoxAttempt *p = s->attempts[number];
  if ([op isEqual:@"open"]) {
    NSArray *routes = RNBoxConnection()[@"policy"][@"networkInspector"][@"routes"];
    if (v.count != 6 || !traceNumber(v[@"routeIndex"], 0, 31) || !traceNumber(v[@"remainingMs"], 1, 300000) ||
        [v[@"routeIndex"] unsignedIntegerValue] >= routes.count || s->attempts.count >= 32 ||
        number.unsignedLongLongValue <= s->last) return nil;
    NSDictionary *rule = routes[[v[@"routeIndex"] unsignedIntegerValue]];
    if (![rule[@"extensions"] containsObject:@"transport"]) return nil;
    s->last = number.unsignedLongLongValue;
    p = [RNBoxAttempt new];
    p->rule = rule;
    p->deadline = MIN(s->until, traceNow() + [v[@"remainingMs"] doubleValue]);
    s->attempts[number] = p;
    return @"true";
  }
  if ([op isEqual:@"revoke"] && v.count == 4 && p) {
    forgetAttempt(s, number);
    return @"true";
  }
  if (![op isEqual:@"confirm"] || v.count != 5 || !traceNumber(v[@"rid"], 0)) return nil;
  NSNumber *rid = v[@"rid"];
  if ([s->seen containsObject:rid] || (p && (p->rid || s->seen.count >= 4096))) {
    rejectProof(s, p, rid);
    return nil;
  }
  if (!p) return nil;
  [s->seen addObject:rid];
  p->rid = rid;
  for (RNBoxPair *pair in [s->pairs copy])
    if (pair->witness) narrowPair(s, pair, pair->witness);
  return @"true";
}

static NSString *drainAttempts(RNBoxTrace *s, NSUInteger limit) {
  expireAttempts(s);
  NSMutableData *out = [NSMutableData dataWithBytes:"[" length:1];
  for (RNBoxPair *pair in [s->pairs copy]) {
    if (!pair->completed || pair->eligible.count != 1) continue;
    NSNumber *n = pair->eligible.allKeys.firstObject;
    RNBoxAttempt *p = pair->eligible[n];
    if (s->attempts[n] != p || ![p->rid isEqual:pair->witness]) continue;
    NSMutableDictionary *value = [s->key mutableCopy];
    value[@"attempt"] = n;
    value[@"rid"] = p->rid;
    NSData *envelope = [NSJSONSerialization dataWithJSONObject:value options:0 error:nil];
    if (envelope.length > 1) {
      if (out.length > 1) [out appendBytes:"," length:1];
      [out appendBytes:envelope.bytes length:envelope.length - 1];
      [out appendBytes:",\"section\":" length:11];
      [out appendData:pair->section];
      [out appendBytes:"}" length:1];
      limit--;
    }
    forgetAttempt(s, n);
    if (!limit) break;
  }
  [out appendBytes:"]" length:1];
  if (![s active] || out.length > 262144) return nil;
  return [[NSString alloc] initWithData:out encoding:NSUTF8StringEncoding];
}

// Compare raw segments before any percent decoding. Unknown spelling is denied.
static BOOL allowedHop(NSDictionary *rule, NSURLRequest *request) {
  NSString *url = request.URL.absoluteString;
  if (!url || url.length > 8192 || ![rule[@"methods"] containsObject:request.HTTPMethod]) return NO;
  NSUInteger query = url.length;
  for (NSUInteger i = 0; i < url.length; ++i) {
    unichar c = [url characterAtIndex:i];
    if (c == '?' && query == url.length) query = i;
    if (c <= 32 || c == 127 || c == '#' || c == '\\' || (i > query && c == ';')) return NO;
  }
  NSString *address = [url substringToIndex:query];
  NSString *origin = rule[@"origin"];
  if (![address hasPrefix:origin]) return NO;
  NSString *path = [address substringFromIndex:origin.length];
  if (!path.length) path = @"/";
  if (path.length > 512 || ![path hasPrefix:@"/"]) return NO;
  if ([path isEqual:@"/"]) return [rule[@"path"] isEqual:path];
  NSArray *parts = [path componentsSeparatedByString:@"/"];
  NSArray *expected = [rule[@"path"] componentsSeparatedByString:@"/"];
  if (parts.count != expected.count) return NO;
  for (NSUInteger i = 1; i < parts.count; ++i) {
    NSString *part = parts[i];
    if (!part.length || part.length > 128 || [part isEqual:@"."] || [part isEqual:@".."] ||
        (![expected[i] hasPrefix:@":"] && ![expected[i] isEqual:part])) return NO;
    for (NSUInteger j = 0; j < part.length; ++j) {
      unichar c = [part characterAtIndex:j];
      if (c > 127 || !(isalnum(c) || c == '.' || c == '-' || c == '_' || c == '~')) return NO;
    }
  }
  return YES;
}

static NSArray *traceMeasures() {
  return @[@"dns",@"connect",@"tls",@"send",@"waitForResponse",@"response",
           @"requestBody",@"requestHeaders",@"responseBody",@"responseDecoded",@"responseHeaders"];
}

static NSDictionary *missing(NSString *name, NSString *reason) {
  return @{@"name":name, @"source":@"urlSession", @"state":@"unavailable", @"reason":reason};
}

static NSDictionary *interval(NSDateInterval *clock, NSString *name, NSString *from, NSDate *a, NSString *to, NSDate *b) {
  if (!a || !b) return missing(name, @"notObserved");
  double start = [a timeIntervalSinceDate:clock.startDate] * 1000;
  double end = [b timeIntervalSinceDate:clock.startDate] * 1000;
  if (!isfinite(start) || !isfinite(end) || start < 0 || end < start || end > clock.duration * 1000 + 1)
    return missing(name, @"clockInvalid");
  return @{@"name":name, @"source":@"urlSession", @"state":@"ready", @"unit":@"ms",
           @"quality":[name isEqual:@"waitForResponse"] ? @"proxy" : @"measured",
           @"clock":@"transactionDates", @"from":from, @"to":to, @"startMs":@(start), @"endMs":@(end)};
}

static NSDictionary *sizeMetric(NSString *name, NSString *counter, int64_t bytes) {
  if (bytes < 0 || bytes > 9007199254740991LL) return missing(name, @"notObserved");
  return @{@"name":name, @"source":@"urlSession", @"state":@"ready", @"quality":@"measured",
           @"unit":@"bytes", @"counter":counter, @"bytes":@(bytes)};
}

static BOOL redirectResponse(NSURLResponse *response) {
  if (![response isKindOfClass:NSHTTPURLResponse.class]) return NO;
  switch (((NSHTTPURLResponse *)response).statusCode) {
    case 301: case 302: case 303: case 307: case 308: return YES;
    default: return NO;
  }
}

static NSDictionary *projectMetrics(NSURLSessionTaskMetrics *metrics, NSURLSessionTask *task,
                                    NSDictionary *rule, double elapsed) {
  NSArray<NSURLSessionTaskTransactionMetrics *> *transactions = metrics.transactionMetrics;
  NSDictionary *denied = @{@"state":@"denied", @"reason":@"policy", @"dropped":@0};
  if (!transactions.count || transactions.count > 8 || !allowedHop(rule, task.originalRequest) ||
      !allowedHop(rule, task.currentRequest)) return denied;
  NSUInteger redirects = 0;
  for (NSURLSessionTaskTransactionMetrics *tx in transactions) {
    if (!allowedHop(rule, tx.request) || (tx.response && ![tx.response.URL isEqual:tx.request.URL])) return denied;
    if (tx != transactions.lastObject && redirectResponse(tx.response)) ++redirects;
  }
  if (redirects != metrics.redirectCount || ![task.response.URL isEqual:transactions.lastObject.request.URL]) return denied;
  NSDateInterval *clock = metrics.taskInterval;
  if (!clock || !isfinite(elapsed) || !isfinite(clock.duration) || clock.duration < 0 || clock.duration * 1000 > elapsed + 1)
    return @{@"state":@"unavailable", @"reason":@"clockInvalid", @"dropped":@0};

  NSMutableArray *connections = [NSMutableArray new], *exchanges = [NSMutableArray new];
  unsigned marks = 0, dropped = 0;
  BOOL redirect = NO;
  for (NSURLSessionTaskTransactionMetrics *tx in transactions) {
    BOOL cached = tx.resourceFetchType == NSURLSessionTaskMetricsResourceFetchTypeLocalCache;
    BOOL reused = tx.isReusedConnection;
    NSMutableArray *spans = [NSMutableArray new];
    NSArray *links = @[];
    if (!cached && !reused && (tx.domainLookupStartDate || tx.connectStartDate || tx.secureConnectionStartDate)) {
      NSMutableArray *phases = [NSMutableArray new];
      [phases addObject:interval(clock, @"dns", @"domainLookupStartDate", tx.domainLookupStartDate,
                                @"domainLookupEndDate", tx.domainLookupEndDate)];
      NSDictionary *connect = interval(clock, @"connect", @"connectStartDate", tx.connectStartDate,
                                       @"connectEndDate", tx.connectEndDate);
      [phases addObject:connect];
      NSDictionary *tls = interval(clock, @"tls", @"secureConnectionStartDate", tx.secureConnectionStartDate,
                                   @"secureConnectionEndDate", tx.secureConnectionEndDate);
      if (tls[@"startMs"] && (!connect[@"startMs"] || [tls[@"startMs"] compare:connect[@"startMs"]] == NSOrderedAscending ||
          [tls[@"endMs"] compare:connect[@"endMs"]] == NSOrderedDescending)) tls = missing(@"tls", @"clockInvalid");
      if ([tx.request.URL.scheme isEqual:@"http"]) tls = missing(@"tls", @"notApplicable");
      [phases addObject:tls];
      NSNumber *ordinal = @(connections.count + 1);
      links = @[ordinal];
      [connections addObject:@{@"ordinal":ordinal, @"outcome":connect[@"endMs"] ? @"connected" : @"unknown", @"metrics":phases}];
      for (NSDictionary *m in phases) marks += m[@"unit"] ? 2 : 1;
    }
    if (cached) {
      for (NSString *name in @[@"send",@"waitForResponse",@"response"]) [spans addObject:missing(name, @"cache")];
    } else {
      [spans addObject:interval(clock, @"send", @"requestStartDate", tx.requestStartDate, @"requestEndDate", tx.requestEndDate)];
      [spans addObject:interval(clock, @"waitForResponse", @"requestEndDate", tx.requestEndDate,
                               @"responseStartDate", tx.responseStartDate)];
      [spans addObject:interval(clock, @"response", @"responseStartDate", tx.responseStartDate,
                               @"responseEndDate", tx.responseEndDate)];
      if (tx.requestEndDate && tx.responseStartDate && [tx.requestEndDate compare:tx.responseStartDate] == NSOrderedDescending)
        spans[0] = missing(@"send", @"clockInvalid");
      if ([rule[@"request"][@"pointers"] count]) {
        [spans addObject:sizeMetric(@"requestBody", @"countOfRequestBodyBytesSent", tx.countOfRequestBodyBytesSent)];
        if ([rule[@"request"][@"headers"] count])
          [spans addObject:sizeMetric(@"requestHeaders", @"countOfRequestHeaderBytesSent", tx.countOfRequestHeaderBytesSent)];
      }
      if ([rule[@"response"][@"pointers"] count]) {
        [spans addObject:sizeMetric(@"responseBody", @"countOfResponseBodyBytesReceived", tx.countOfResponseBodyBytesReceived)];
        [spans addObject:sizeMetric(@"responseDecoded", @"countOfResponseBodyBytesAfterDecoding", tx.countOfResponseBodyBytesAfterDecoding)];
        if ([rule[@"response"][@"headers"] count])
          [spans addObject:sizeMetric(@"responseHeaders", @"countOfResponseHeaderBytesReceived", tx.countOfResponseHeaderBytesReceived)];
      }
    }
    for (NSDictionary *m in spans) marks += [m[@"unit"] isEqual:@"ms"] ? 2 : 1;
    if (marks > 64) {
      if (links.count) [connections removeLastObject];
      dropped = (unsigned)(transactions.count - exchanges.count);
      break;
    }
    NSString *proto = tx.networkProtocolName;
    NSString *kind = exchanges.count == 0 ? @"initial" : redirect ? @"redirect" : @"unknown";
    NSString *protocolName = [proto isEqual:@"h2"] ? @"http2" : [proto isEqual:@"h3"] ? @"http3" :
        ([proto isEqual:@"http/1.1"] || [proto isEqual:@"http/1.0"]) ? @"http1" : @"unknown";
    [exchanges addObject:@{@"ordinal":@(exchanges.count + 1), @"kind":kind,
      @"basis":exchanges.count ? kind : @"firstExchange", @"outcome":tx.responseEndDate ? @"completed" : @"unknown",
      @"protocol":protocolName, @"reuse":cached ? @"unknown" : reused ? @"reused" : links.count ? @"new" : @"unknown",
      @"cache":cached ? @"hit" : @"unknown", @"connectionOrdinals":links, @"metrics":spans}];
    redirect = redirectResponse(tx.response);
  }
  NSMutableDictionary *section = [@{@"state":dropped ? @"partial" : @"ready", @"dropped":@(dropped),
      @"connections":connections, @"transactions":exchanges} mutableCopy];
  if (dropped) section[@"reason"] = @"dropped";
  return section;
}

// The selector is implemented by the stock class but absent from its header.
@interface RCTHTTPRequestHandler (RNBoxDeclaredCompletion)
- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task didCompleteWithError:(NSError *)error;
@end

@interface RNBoxHTTP : RCTHTTPRequestHandler
@property(nonatomic, weak) RNBoxTrace *scope;
@end

static BOOL paired(RNBoxTrace *s, RNBoxHTTP *handler, NSURLSession *session, NSURLSessionTask *task,
                   RCTNetworkTask *owner) {
  return [s active] && s->transport && transportBound(s) && s->handler == handler &&
      session.delegate == (id)handler && (!s->session || s->session == session) &&
      owner && owner.requestToken == task && owner.status == RCTNetworkTaskInProgress;
}

static RNBoxPair *pairForTask(RNBoxTrace *s, NSURLSessionTask *task) {
  if (s && task) for (RNBoxPair *pair in s->pairs) if (pair->task == task) return pair;
  return nil;
}

@implementation RNBoxHTTP
- (NSURLSessionDataTask *)sendRequest:(NSURLRequest *)request withDelegate:(id<RCTURLRequestDelegate>)delegate {
  RNBoxTrace *s = self.scope;
  NSDictionary *scope = nil;
  RNBoxPair *pair = nil;
  @synchronized (s) {
    if (s && s->transport && s->attempts.count && [s active] && s->handler == self &&
        [delegate isMemberOfClass:RCTNetworkTask.class]) {
      expireAttempts(s);
      NSDictionary *rule = nil;
      for (NSNumber *n in s->attempts) {
        RNBoxAttempt *pending = s->attempts[n];
        // This exact rule already matched this request under the same lock.
        // A different matching rule still makes ownership ambiguous.
        if (pending->rule != rule && !allowedHop(pending->rule, request)) continue;
        if (rule && rule != pending->rule) { pair = nil; break; }
        if (!pair) {
          scope = s->key;
          rule = pending->rule;
          pair = [RNBoxPair new];
          pair->eligible = [NSMutableDictionary new];
          pair->started = traceNow();
          pair->deadline = s->until;
          pair->owner = (RCTNetworkTask *)delegate;
        }
        pair->eligible[n] = pending;
      }
    }
  }
  NSURLSessionDataTask *task = [super sendRequest:request withDelegate:delegate];
  if (pair && task) {
    @synchronized (s) {
      if (s->key == scope && [s active] && s->pairs.count < 32) {
        for (NSNumber *n in pair->eligible.allKeys)
          if (s->attempts[n] != pair->eligible[n]) [pair->eligible removeObjectForKey:n];
        pair->task = task;
        if (pair->eligible.count) [s->pairs addObject:pair];
      }
    }
  }
  return task;
}

- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task
    didFinishCollectingMetrics:(NSURLSessionTaskMetrics *)metrics {
  RNBoxTrace *s = self.scope;
  if (!s) return;
  @try {
    RNBoxPair *pair;
    NSNumber *rid;
    NSDictionary *rule;
    RCTNetworkTask *owner;
    @synchronized (s) {
      expireAttempts(s);
      pair = pairForTask(s, task);
      if (!pair) return;
      owner = pair->owner;
      if (pair->section || !paired(s, self, session, task, owner) || !traceNumber(owner.requestID, 0)) {
        forgetPair(s, pair);
        return;
      }
      s->session = session;
      rid = owner.requestID;
      if (!narrowPair(s, pair, rid)) return;
      RNBoxAttempt *candidate = pair->eligible.allValues.firstObject;
      rule = candidate->rule;
      if (!candidate->rid) pair->deadline = MIN(pair->deadline, traceNow() + 2000);
    }
    NSDictionary *section = allowedHop(rule, owner.request)
        ? projectMetrics(metrics, task, rule, traceNow() - pair->started)
        : @{@"state":@"denied", @"reason":@"policy", @"dropped":@0};
    NSData *data = [NSJSONSerialization dataWithJSONObject:section options:0 error:nil];
    @synchronized (s) {
      expireAttempts(s);
      if (pairForTask(s, task) != pair) return;
      if (pair->section || !paired(s, self, session, task, owner) || ![rid isEqual:owner.requestID]) {
        forgetPair(s, pair);
        return;
      }
      if (!narrowPair(s, pair, rid)) return;
      // Ambiguity invalidates both proofs even if the new section would not fit.
      for (RNBoxPair *other in s->pairs) {
        if ([other->witness isEqual:rid]) {
          forgetPair(s, pair);
          rejectProof(s, nil, rid);
          return;
        }
      }
      if (!data || s->queued + pairBytes(data) > 262144) {
        forgetPair(s, pair);
        return;
      }
      pair->witness = rid;
      pair->section = data;
      s->queued += pairBytes(data);
    }
  } @catch (NSException *) { [s invalidate]; }
}

- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task didCompleteWithError:(NSError *)error {
  RNBoxTrace *s = self.scope;
  RNBoxPair *pair = nil;
  @synchronized (s) {
    if (s) expireAttempts(s);
    pair = pairForTask(s, task);
    if (pair) {
      RCTNetworkTask *owner = pair->owner;
      if (error || !pair->section || pair->finishing || pair->completed ||
          !paired(s, self, session, task, owner) || ![pair->witness isEqual:owner.requestID]) {
        forgetPair(s, pair);
        pair = nil;
      } else {
        // Stock completion clears the token and may race confirm, revoke or drain.
        pair->finishing = YES;
        pair->deadline = MIN(pair->deadline, traceNow() + 3000);
      }
    }
  }
  [super URLSession:session task:task didCompleteWithError:error];
  if (pair) {
    @synchronized (s) {
      expireAttempts(s);
      if (![s->pairs containsObject:pair]) return;
      if (![s active] || !transportBound(s) || s->handler != self || s->session != session) {
        forgetPair(s, pair);
        return;
      }
      pair->finishing = NO;
      pair->completed = YES;
    }
  }
}

- (void)cancelRequest:(NSURLSessionDataTask *)task {
  RNBoxTrace *s = self.scope;
  @synchronized (s) {
    if (s) forgetPair(s, pairForTask(s, task));
  }
  [super cancelRequest:task];
}

- (void)invalidate {
  [self.scope invalidate];
  [super invalidate];
}
@end

@interface RNBoxTraceFactory ()
@property(atomic, weak) RCTNetworking *traceNetwork;
@end

static id<RCTTurboModule> traceNetworking(RNBoxTraceFactory *factory) {
  __block __weak RCTNetworking *module;
  RCTNetworking *network = [[RCTNetworking alloc] initWithHandlersProvider:
      ^NSArray<id<RCTURLRequestHandler>> *(RCTModuleRegistry *registry) {
    id<RNBoxTraceBridge> bridge = [registry moduleForName:"RNBoxDevToolsBridge" lazilyLoadIfNecessary:NO];
    RNBoxTrace *s = [bridge respondsToSelector:@selector(trace)] ? bridge.trace : nil;
    RCTHTTPRequestHandler *http = nil;
    @synchronized (s) {
      if (s && [s bound] && !s->network && module && module.moduleRegistry == registry &&
          s->registry == registry && traceHTTPAvailable()) {
        RNBoxHTTP *handler = [RNBoxHTTP new];
        handler.scope = s;
        s->network = module;
        s->handler = handler;
        http = handler;
      }
    }
    return @[http ?: [RCTHTTPRequestHandler new], [RCTDataRequestHandler new],
             [RCTFileRequestHandler new], [registry moduleForName:"BlobModule"]];
  }];
  factory.traceNetwork = network;
  module = network;
  return (id<RCTTurboModule>)network;
}
