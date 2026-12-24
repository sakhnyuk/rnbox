@class RNBoxHTTP, RNBoxAttempt, RNBoxPair;

@interface RNBoxMetrics : NSObject {
@public
  __weak RCTModuleRegistry *registry;
  __weak RCTNetworking *network;
  __weak RNBoxHTTP *handler;
  __weak NSURLSession *session;
  NSMutableDictionary<NSNumber *, RNBoxAttempt *> *attempts;
  NSMutableArray<RNBoxPair *> *pairs;
  NSMutableSet *seen;
  NSUInteger queued;
  unsigned long long last;
  NSDictionary *key;
  double until;
  BOOL transport;
}
@property(nonatomic,copy) void (^deliver)(NSDictionary *);
- (BOOL)available;
- (BOOL)active;
- (void)invalidate;
- (void)drain;
@end
// A permit never owns a task, session, request, delegate or metrics object.
@interface RNBoxAttempt : NSObject {
@public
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

static BOOL transportBound(RNBoxMetrics *s) {
  RCTNetworking *net = s->network;
  return object_getClass(s->handler) == NSClassFromString(@"RNBoxHTTP") && net && net.moduleRegistry == s->registry && traceHTTPAvailable();
}

// Reserve the attempt envelope (one UUID, two safe integers, keys and punctuation).
static NSUInteger pairBytes(NSData *section) { return section ? section.length + 256 : 0; }

static void forgetPair(RNBoxMetrics *s, RNBoxPair *pair) {
  if (!pair || ![s->pairs containsObject:pair]) return;
  s->queued -= pairBytes(pair->section);
  [s->pairs removeObjectIdenticalTo:pair];
  pair->eligible = nil;
  pair->section = nil;
  pair->witness = nil;
}

static void forgetAttempt(RNBoxMetrics *s, NSNumber *number) {
  if (!s->attempts[number]) return;
  [s->attempts removeObjectForKey:number];
  for (RNBoxPair *pair in [s->pairs copy]) {
    [pair->eligible removeObjectForKey:number];
    if (!pair->eligible.count) forgetPair(s, pair);
  }
}

static void expireAttempts(RNBoxMetrics *s) {
  double now = nowMs();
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
static BOOL narrowPair(RNBoxMetrics *s, RNBoxPair *pair, NSNumber *rid) {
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

static void rejectProof(RNBoxMetrics *s, RNBoxAttempt *claimant, NSNumber *rid) {
  if (s->seen.count < 4096) [s->seen addObject:rid];
  for (NSNumber *n in s->attempts.allKeys) {
    RNBoxAttempt *p = s->attempts[n];
    if (p == claimant || [p->rid isEqual:rid]) forgetAttempt(s, n);
  }
  for (RNBoxPair *pair in [s->pairs copy])
    if ([pair->witness isEqual:rid]) forgetPair(s, pair);
}

static BOOL attemptCommand(RNBoxMetrics *s, NSString *op, NSDictionary *v) {
  NSNumber *number = v[@"attempt"];
  if (!integer(number)) return NO;
  expireAttempts(s);
  RNBoxAttempt *p = s->attempts[number];
  if ([op isEqual:@"open"]) {
    if (v.count != 3 || !integer(v[@"remainingMs"],1,300000) || s->attempts.count >= 32 ||
        number.unsignedLongLongValue <= s->last) return NO;
    s->last = number.unsignedLongLongValue;
    p = [RNBoxAttempt new];
    p->deadline = MIN(s->until, nowMs() + [v[@"remainingMs"] doubleValue]);
    s->attempts[number] = p;
    return YES;
  }
  if ([op isEqual:@"revoke"] && v.count == 2 && p) {
    forgetAttempt(s, number);
    return YES;
  }
  if (![op isEqual:@"confirm"] || v.count != 3 || !integer(v[@"rid"], 0)) return NO;
  NSNumber *rid = v[@"rid"];
  if ([s->seen containsObject:rid] || (p && (p->rid || s->seen.count >= 4096))) {
    rejectProof(s, p, rid);
    return NO;
  }
  if (!p) return NO;
  [s->seen addObject:rid];
  p->rid = rid;
  for (RNBoxPair *pair in [s->pairs copy])
    if (pair->witness) narrowPair(s, pair, pair->witness);
  return YES;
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
                                    double elapsed) {
  NSArray<NSURLSessionTaskTransactionMetrics *> *transactions = metrics.transactionMetrics;
  NSDictionary *ambiguous = @{@"state":@"unavailable", @"reason":@"ambiguous", @"dropped":@0};
  if (transactions.count > 8) return @{@"state":@"unavailable", @"reason":@"dropped", @"dropped":@(transactions.count)};
  if (!transactions.count || ![task.originalRequest.URL isEqual:transactions.firstObject.request.URL] ||
      ![task.currentRequest.URL isEqual:transactions.lastObject.request.URL] ||
      ![task.response.URL isEqual:transactions.lastObject.request.URL]) return ambiguous;
  NSUInteger redirects = 0;
  NSURLSessionTaskTransactionMetrics *previous = nil;
  for (NSURLSessionTaskTransactionMetrics *tx in transactions) {
    if (!tx.request.URL || (tx.response && ![tx.response.URL isEqual:tx.request.URL])) return ambiguous;
    if (previous) {
      if (redirectResponse(previous.response)) ++redirects;
      else if (![previous.request.URL isEqual:tx.request.URL]) return ambiguous;
    }
    previous = tx;
  }
  if (redirects != metrics.redirectCount) return ambiguous;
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
      [spans addObject:sizeMetric(@"requestBody", @"countOfRequestBodyBytesSent", tx.countOfRequestBodyBytesSent)];
      [spans addObject:sizeMetric(@"requestHeaders", @"countOfRequestHeaderBytesSent", tx.countOfRequestHeaderBytesSent)];
      [spans addObject:sizeMetric(@"responseBody", @"countOfResponseBodyBytesReceived", tx.countOfResponseBodyBytesReceived)];
      [spans addObject:sizeMetric(@"responseDecoded", @"countOfResponseBodyBytesAfterDecoding", tx.countOfResponseBodyBytesAfterDecoding)];
      [spans addObject:sizeMetric(@"responseHeaders", @"countOfResponseHeaderBytesReceived", tx.countOfResponseHeaderBytesReceived)];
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
- (RNBoxMetrics *)scope;
@end

static BOOL paired(RNBoxMetrics *s, RNBoxHTTP *handler, NSURLSession *session, NSURLSessionTask *task,
                   RCTNetworkTask *owner) {
  return [s active] && s->transport && transportBound(s) && s->handler == handler &&
      session.delegate == (id)handler && (!s->session || s->session == session) &&
      owner && owner.requestToken == task && owner.status == RCTNetworkTaskInProgress;
}

static RNBoxPair *pairForTask(RNBoxMetrics *s, NSURLSessionTask *task) {
  if (s && task) for (RNBoxPair *pair in s->pairs) if (pair->task == task) return pair;
  return nil;
}

static char metricsKey;
@implementation RNBoxHTTP
- (RNBoxMetrics *)scope { return objc_getAssociatedObject(self,&metricsKey); }
- (NSURLSessionDataTask *)sendRequest:(NSURLRequest *)request withDelegate:(id<RCTURLRequestDelegate>)delegate {
  RNBoxMetrics *s = self.scope;
  NSDictionary *scope = nil;
  RNBoxPair *pair = nil;
  @synchronized (s) {
    if (s && s->transport && s->attempts.count && [s active] && s->handler == self &&
        [delegate isMemberOfClass:RCTNetworkTask.class]) {
      expireAttempts(s);
      // Snapshot only attempts opened before this exact stock send.
      scope = s->key;
      pair = [RNBoxPair new];
      pair->eligible = [s->attempts mutableCopy];
      pair->started = nowMs();
      pair->deadline = s->until;
      pair->owner = (RCTNetworkTask *)delegate;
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
  RNBoxMetrics *s = self.scope;
  if (!s) return;
  @try {
    RNBoxPair *pair;
    NSNumber *rid;
    RCTNetworkTask *owner;
    @synchronized (s) {
      expireAttempts(s);
      pair = pairForTask(s, task);
      if (!pair) return;
      owner = pair->owner;
      if (pair->section || !paired(s, self, session, task, owner) || !integer(owner.requestID, 0)) {
        forgetPair(s, pair);
        return;
      }
      s->session = session;
      rid = owner.requestID;
      if (!narrowPair(s, pair, rid)) return;
      RNBoxAttempt *candidate = pair->eligible.allValues.firstObject;
      if (!candidate->rid) pair->deadline = MIN(pair->deadline, nowMs() + 2000);
    }
    NSDictionary *section = [owner.request.URL isEqual:task.originalRequest.URL]
        ? projectMetrics(metrics, task, nowMs() - pair->started)
        : @{@"state":@"unavailable", @"reason":@"ambiguous", @"dropped":@0};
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
  RNBoxMetrics *s = self.scope;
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
        pair->deadline = MIN(pair->deadline, nowMs() + 3000);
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
      [s drain];
    }
  }
}

- (void)cancelRequest:(NSURLSessionDataTask *)task {
  RNBoxMetrics *s = self.scope;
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

@interface RCTNetworking (RNBoxStockHandlers)
- (NSArray *)prioritizedHandlers;
@end

@implementation RNBoxMetrics
- (BOOL)available { @synchronized (self) { return transport && transportBound(self); } }
- (BOOL)active { return transport && key && nowMs() < until && transportBound(self); }
- (void)clear {
  @synchronized (self) {
    key = nil;
    attempts = nil;
    pairs = nil;
    seen = nil;
    queued = last = 0;
    until = 0;
  }
}
- (void)invalidate {
  @synchronized (self) {
    [self clear];
    transport = NO;
    self.deliver = nil;
    if (objc_getAssociatedObject(handler,&metricsKey) == self)
      objc_setAssociatedObject(handler,&metricsKey,nil,OBJC_ASSOCIATION_RETAIN);
    handler = nil;
  }
}
// Run on Networking's serial method queue. A session may cache delegate
// selectors at creation. Never replace its delegate or revert a live class.
- (BOOL)install:(RCTNetworking *)net registry:(RCTModuleRegistry *)modules {
  if (!modules || object_getClass(net) != RCTNetworking.class || net.moduleRegistry != modules ||
      ![net respondsToSelector:@selector(prioritizedHandlers)] || !traceHTTPAvailable() ||
      class_getInstanceSize(RNBoxHTTP.class) != class_getInstanceSize(RCTHTTPRequestHandler.class)) return NO;
  NSArray *handlers = [net prioritizedHandlers];
  if (handlers.count != 4 || object_getClass(handlers[1]) != NSClassFromString(@"RCTDataRequestHandler") ||
      object_getClass(handlers[2]) != NSClassFromString(@"RCTFileRequestHandler") ||
      object_getClass(handlers[3]) != NSClassFromString(@"RCTBlobManager")) return NO;
  id http = handlers[0];
  @synchronized (self) {
    if (!self.deliver || objc_getAssociatedObject(http,&metricsKey)) return NO;
    if (object_getClass(http) == RCTHTTPRequestHandler.class) {
      Ivar previous = class_getInstanceVariable(RCTHTTPRequestHandler.class,"_session");
      if (!previous || ivar_getTypeEncoding(previous)[0] != '@' || object_getIvar(http,previous)) return NO;
      object_setClass(http,RNBoxHTTP.class);
    } else if (object_getClass(http) != RNBoxHTTP.class) return NO;
    handler = http;
    registry = modules;
    network = net;
    transport = YES;
    objc_setAssociatedObject(http,&metricsKey,self,OBJC_ASSOCIATION_RETAIN);
    return YES;
  }
}
- (BOOL)call:(NSDictionary *)frame trace:(NSString *)trace end:(double)end {
  NSDictionary *data = frame[@"data"];
  NSString *op = frame[@"type"];
  if (!shape(frame,@"type scope data") || !shape(data,@"traceId attempt",
      [op isEqual:@"open"] ? @"remainingMs" : [op isEqual:@"confirm"] ? @"rid" : @"") ||
      !validID(trace) || ![trace isEqual:data[@"traceId"]]) return NO;
  @synchronized (self) {
    if (!transport || !transportBound(self) || end <= nowMs()) return NO;
    if (!key && [op isEqual:@"open"]) {
      key = @{@"traceId":trace};
      attempts = [NSMutableDictionary new];
      pairs = [NSMutableArray new];
      seen = [NSMutableSet new];
      until = end;
    }
    if (![self active] || ![key[@"traceId"] isEqual:trace] || !attemptCommand(self,op,data)) return NO;
    [self drain];
    return YES;
  }
}
- (void)drain {
  expireAttempts(self);
  for (RNBoxPair *pair in [pairs copy]) {
    if (!pair->completed || pair->eligible.count != 1) continue;
    NSNumber *n = pair->eligible.allKeys.firstObject;
    RNBoxAttempt *permit = pair->eligible[n];
    if (attempts[n] != permit || ![permit->rid isEqual:pair->witness]) continue;
    NSDictionary *bound = key;
    NSMutableDictionary *data = [bound mutableCopy];
    data[@"attempt"] = n;
    data[@"rid"] = permit->rid;
    data[@"section"] = decode(pair->section);
    forgetAttempt(self,n);
    dispatch_async(dispatch_get_main_queue(),^{
      @synchronized (self) {
        if (self->key == bound && [self active] && self.deliver) self.deliver(data);
      }
    });
  }
}
@end
