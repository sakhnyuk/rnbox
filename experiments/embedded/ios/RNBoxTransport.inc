#import <React/RCTNetworking.h>
#import <React/RCTHTTPRequestHandler.h>
#import <React/RCTDataRequestHandler.h>
#import <React/RCTFileRequestHandler.h>

// A permit never owns a task, session, request, delegate or metrics object.
@interface RNBoxAttempt : NSObject {
@public
  NSDictionary *rule;
  NSNumber *rid;
  NSData *result;
  double deadline;
  BOOL completed;
}
@end
@implementation RNBoxAttempt
@end

@interface RNBoxPair : NSObject {
@public
  __weak RCTNetworkTask *owner;
  __weak RNBoxAttempt *matched;
  uint64_t ceiling;
  double started;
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

static void forgetAttempt(RNBoxTrace *s, NSNumber *number) {
  RNBoxAttempt *p = s->attempts[number];
  if (!p) return;
  s->queued -= p->result.length;
  [s->attempts removeObjectForKey:number];
  if (!s->attempts.count) [s->pairs removeAllObjects];
}

static void expireAttempts(RNBoxTrace *s) {
  double now = traceNow();
  for (NSNumber *number in s->attempts.allKeys) {
    RNBoxAttempt *p = s->attempts[number];
    if (now >= p->deadline) forgetAttempt(s, number);
  }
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
  if (!p) return nil;
  if ([op isEqual:@"revoke"] && v.count == 4) {
    forgetAttempt(s, number);
    return @"true";
  }
  if (![op isEqual:@"confirm"] || v.count != 5 || !traceNumber(v[@"rid"], 0)) return nil;
  NSNumber *rid = v[@"rid"];
  if (p->rid || [s->seen containsObject:rid] || s->seen.count >= 4096) {
    for (NSNumber *n in s->attempts.allKeys) {
      RNBoxAttempt *other = s->attempts[n];
      if (other == p || [other->rid isEqual:rid]) forgetAttempt(s, n);
    }
    return nil;
  }
  [s->seen addObject:rid];
  p->rid = rid;
  return @"true";
}

static NSString *drainAttempts(RNBoxTrace *s) {
  expireAttempts(s);
  NSMutableData *out = [NSMutableData dataWithBytes:"[" length:1];
  for (NSNumber *n in s->attempts.allKeys) {
    RNBoxAttempt *p = s->attempts[n];
    if (!p->completed || !p->result) continue;
    if (out.length > 1) [out appendBytes:"," length:1];
    [out appendData:p->result];
    forgetAttempt(s, n);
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

@implementation RNBoxHTTP
- (NSURLSessionDataTask *)sendRequest:(NSURLRequest *)request withDelegate:(id<RCTURLRequestDelegate>)delegate {
  RNBoxTrace *s = self.scope;
  NSDictionary *scope = nil;
  uint64_t ceiling = 0;
  double start = 0;
  @synchronized (s) {
    if (s && s->transport && s->attempts.count && [s active] && s->handler == self &&
        [delegate isMemberOfClass:RCTNetworkTask.class]) {
      for (RNBoxAttempt *pending in s->attempts.allValues) {
        if (traceNow() < pending->deadline && !pending->completed && allowedHop(pending->rule, request)) {
          scope = s->key;
          ceiling = s->last;
          start = traceNow();
          break;
        }
      }
    }
  }
  NSURLSessionDataTask *task = [super sendRequest:request withDelegate:delegate];
  if (scope && task) {
    @synchronized (s) {
      if (s->key == scope && [s active] && s->attempts.count && s->pairs.count < 32) {
        RNBoxPair *pair = [RNBoxPair new];
        pair->owner = (RCTNetworkTask *)delegate;
        pair->ceiling = ceiling;
        pair->started = start;
        [s->pairs setObject:pair forKey:task];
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
    RNBoxAttempt *p = nil;
    RNBoxPair *pair;
    NSNumber *number;
    NSDictionary *scope;
    @synchronized (s) {
      pair = [s->pairs objectForKey:task];
      if (!pair) return;
      RCTNetworkTask *owner = pair->owner;
      if (!paired(s, self, session, task, owner)) return;
      s->session = session;
      for (NSNumber *n in s->attempts) {
        RNBoxAttempt *candidate = s->attempts[n];
        if (n.unsignedLongLongValue <= pair->ceiling && [candidate->rid isEqual:owner.requestID]) {
          if (p || candidate->result || candidate->completed || traceNow() >= candidate->deadline) return;
          p = candidate;
          number = n;
        }
      }
      if (!p) return;
      pair->matched = p;
      scope = s->key;
    }
    NSDictionary *section = allowedHop(p->rule, pair->owner.request)
        ? projectMetrics(metrics, task, p->rule, traceNow() - pair->started)
        : @{@"state":@"denied", @"reason":@"policy", @"dropped":@0};
    NSMutableDictionary *value = [scope mutableCopy];
    [value addEntriesFromDictionary:@{@"attempt":number, @"rid":p->rid, @"section":section}];
    NSData *data = [NSJSONSerialization dataWithJSONObject:value options:0 error:nil];
    @synchronized (s) {
      if (!data || s->key != scope || s->attempts[number] != p || traceNow() >= p->deadline ||
          [s->pairs objectForKey:task] != pair || !paired(s, self, session, task, pair->owner) ||
          s->queued + data.length + 33 > 262144) return;
      p->result = data;
      s->queued += data.length;
    }
  } @catch (NSException *) { [s invalidate]; }
}

- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task didCompleteWithError:(NSError *)error {
  RNBoxTrace *s = self.scope;
  RNBoxAttempt *p = nil;
  @synchronized (s) {
    RNBoxPair *pair = s ? [s->pairs objectForKey:task] : nil;
    if (pair) {
      [s->pairs removeObjectForKey:task];
      if (paired(s, self, session, task, pair->owner)) {
        p = pair->matched;
        if (p) p->deadline = MIN(p->deadline, traceNow() + 3000);
      }
    }
  }
  [super URLSession:session task:task didCompleteWithError:error];
  if (p) {
    @synchronized (s) {
      p->completed = !error && [s active] && traceNow() < p->deadline;
    }
  }
}

- (void)cancelRequest:(NSURLSessionDataTask *)task {
  RNBoxTrace *s = self.scope;
  @synchronized (s) {
    if (s) [s->pairs removeObjectForKey:task];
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
