#import <Foundation/Foundation.h>

static const NSUInteger frameLimit = 1048576;
static const NSUInteger inspectorLimit = 262144;
static double nowMs() { return clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) / 1e6; }
static NSString *uuid() { return NSUUID.UUID.UUIDString.lowercaseString; }

static BOOL dict(id x) { return [x isKindOfClass:NSDictionary.class]; }
static BOOL str(id x) { return [x isKindOfClass:NSString.class]; }
static BOOL boolean(id x) { return x && CFGetTypeID((__bridge CFTypeRef)x) == CFBooleanGetTypeID(); }
static BOOL integer(id x, double low = 1, double high = 9007199254740991.) {
  if (![x isKindOfClass:NSNumber.class] || boolean(x)) return NO;
  double n = [x doubleValue];
  return n >= low && n <= high && floor(n) == n;
}
static BOOL shape(id x, NSString *required, NSString *optional = @"") {
  if (!dict(x)) return NO;
  NSMutableSet *keys = [NSMutableSet setWithArray:[x allKeys]];
  for (NSString *key in [required componentsSeparatedByString:@" "]) {
    if (!key.length) continue;
    if (![keys containsObject:key]) return NO;
    [keys removeObject:key];
  }
  if (optional.length) [keys minusSet:[NSSet setWithArray:[optional componentsSeparatedByString:@" "]]];
  return !keys.count;
}
static BOOL matches(id value, NSString *pattern) {
  return str(value) && [[NSPredicate predicateWithFormat:@"SELF MATCHES %@", pattern] evaluateWithObject:value];
}
static BOOL validID(id x) {
  return str(x) && [x length] == 36 && [[NSUUID alloc] initWithUUIDString:x] &&
      matches(x, @"(?i)[a-f0-9-]{14}[1-8][a-f0-9-]{4}[89ab][a-f0-9-]{16}");
}
static NSData *encode(id value) {
  if (!value || ![NSJSONSerialization isValidJSONObject:value]) return nil;
  return [NSJSONSerialization dataWithJSONObject:value options:NSJSONWritingWithoutEscapingSlashes error:nil];
}
static NSDictionary *decode(NSData *data, NSUInteger limit = frameLimit) {
  if (!data.length || data.length > limit || ![[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding]) return nil;
  id result = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
  return dict(result) ? result : nil;
}
static NSDictionary *object(NSString *s) {
  return str(s) && s.length <= frameLimit ? decode([s dataUsingEncoding:NSUTF8StringEncoding]) : nil;
}
static BOOL uniqueList(id xs, NSUInteger max = 64) {
  return [xs isKindOfClass:NSArray.class] && [xs count] <= max && [NSSet setWithArray:xs].count == [xs count];
}
static BOOL subset(NSArray *xs, NSArray *allowed) {
  for (id x in xs) if (![allowed containsObject:x]) return NO;
  return YES;
}
static BOOL protectedInput(NSString *key) {
  if (!key.length) return NO;
  NSString *words = [key stringByReplacingOccurrencesOfString:@"([a-z0-9])([A-Z])" withString:@"$1 $2"
      options:NSRegularExpressionSearch range:NSMakeRange(0,key.length)];
  return [words rangeOfString:@"(?i)(?:^|[^a-z0-9])(?:password|passcode|passphrase|pin|otp|one[ _-]?time[ _-]?code|token|secret|api[ _-]?key|credit[ _-]?card)(?:$|[^a-z0-9])"
      options:NSRegularExpressionSearch].location != NSNotFound;
}
static NSString *safeText(NSString *text) {
  return [text rangeOfString:@"(?i)\\b(?:bearer|basic)\\s+\\S+|(?:password|passcode|passphrase|\\bpin|\\botp|token|secret|credentials?|cookie|\\bauth|authorization|signature|session(?:id)?|api[_-]?key)[\"']?\\s*[:=]|\\beyJ[\\w-]+\\.[\\w-]+\\.|://[^/\\s]+@"
      options:NSRegularExpressionSearch].location == NSNotFound ? text : @"[redacted]";
}

static BOOL connected(NSDictionary *frame, NSString *project, NSString *runtime) {
  NSDictionary *b = frame[@"binding"];
  return shape(frame,@"type version binding") && [frame[@"type"] isEqual:@"connected"] &&
    integer(frame[@"version"],7,7) && shape(b,@"projectId runtime targetId connectionId") &&
    [b[@"projectId"] isEqual:project] && [b[@"runtime"] isEqual:runtime] &&
    validID(b[@"targetId"]) && validID(b[@"connectionId"]);
}

static BOOL validRef(NSDictionary *ref, NSString *runtime) {
  return shape(ref,@"root element testID runtime",@"tag") && [runtime isEqual:ref[@"runtime"]] &&
    validID(ref[@"root"]) && validID(ref[@"element"]) && str(ref[@"testID"]) &&
    [ref[@"testID"] length] <= 256 && [[ref[@"testID"] stringByTrimmingCharactersInSet:
      NSCharacterSet.whitespaceAndNewlineCharacterSet] length] &&
    (!ref[@"tag"] || integer(ref[@"tag"],1,INT_MAX));
}

static BOOL validTicket(NSDictionary *ticket, NSDictionary *q) {
  if (!shape(ticket,@"actionId nonce traceId remainingMs") ||
      !integer(ticket[@"remainingMs"],1,[q[@"timeoutMs"] doubleValue])) return NO;
  NSMutableSet *keys = [NSMutableSet setWithObject:q[@"id"]];
  for (NSString *key in @[@"nonce",@"actionId",@"traceId"]) {
    if (!validID(ticket[key]) || [keys containsObject:ticket[key]]) return NO;
    [keys addObject:ticket[key]];
  }
  return YES;
}

static BOOL sameScope(NSDictionary *current, NSDictionary *incoming) {
  return dict(incoming) && [current isEqual:incoming];
}

static BOOL validProbe(NSDictionary *probe) {
  if (!shape(probe,@"type scope capabilities missing unavailable",@"networkInspector bundleRevision networkSources") ||
      ![probe[@"type"] isEqual:@"ready"] || (probe[@"bundleRevision"] && !validID(probe[@"bundleRevision"]))) return NO;
  NSMutableArray *expected = [@[@"owners",@"react",@"profile",@"network",@"logs",@"errors"] mutableCopy];
  for (NSString *part in @[@"capabilities",@"missing",@"unavailable"]) {
    if (!uniqueList(probe[part],9) || !subset(probe[part],expected)) return NO;
    [expected removeObjectsInArray:probe[part]];
  }
  if (expected.count) return NO;
  BOOL network = [probe[@"capabilities"] containsObject:@"network"];
  NSDictionary *sources = probe[@"networkSources"], *info = probe[@"networkInspector"];
  NSArray *states = @[@"ready",@"unavailable",@"missing"];
  if (network != (sources != nil) || (network && (!shape(sources,@"xhr fetch") ||
      !subset(sources.allValues,states) || ![sources.allValues containsObject:@"ready"]))) return NO;
  if (!info) return YES;
  if (!network || !shape(info,@"fields",@"extensions") || !uniqueList(info[@"fields"],5) || ![info[@"fields"] count] ||
      !subset(info[@"fields"],@[@"request",@"response",@"headers",@"initiator",@"timing"])) return NO;
  NSDictionary *extensions = info[@"extensions"];
  if (extensions && !shape(extensions,@"",@"correlation transport")) return NO;
  for (NSString *name in @[@"correlation",@"transport"]) {
    NSDictionary *e = extensions[name];
    if (!e) continue;
    if (!dict(e) || !boolean(e[@"ready"])) return NO;
    if (![e[@"ready"] boolValue]) {
      if (!shape(e,@"ready reason") || ![@[@"notObserved",@"notApplicable",@"reused",@"cache",@"unsupported",
          @"ambiguous",@"clockInvalid",@"dropped",@"cancelled",@"timeout",@"contextLost",@"missingHandler",
          @"conflict",@"stale",@"interrupted",@"disabled",@"unavailable"] containsObject:e[@"reason"]]) return NO;
      continue;
    }
    if (!shape(e,@"ready sources measures") || !uniqueList(e[@"sources"],16) || ![e[@"sources"] count] ||
        !uniqueList(e[@"measures"],16) || ![e[@"measures"] count]) return NO;
    if (![sources[@"xhr"] isEqual:@"ready"]) return NO;
    NSArray *origin = e[@"sources"], *measures = e[@"measures"];
    if ([name isEqual:@"transport"]) {
      if (![origin isEqual:@[@"urlSession"]] ||
          !subset(measures,@[@"dns",@"connect",@"tls",@"send",@"waitForResponse",@"response",@"requestBody",
              @"responseBody",@"responseDecoded",@"requestHeaders",@"responseHeaders"])) return NO;
      continue;
    }
    BOOL react = [probe[@"capabilities"] containsObject:@"react"];
    if (!subset(origin,@[@"fabric",@"xhr",@"react"]) || ![origin containsObject:@"xhr"] ||
        !subset(measures,@[@"press",@"handler",@"send",@"loadend",@"dispatch",@"commit"]) ||
        ![measures containsObject:@"send"] || ([origin containsObject:@"react"] && !react) ||
        (([measures containsObject:@"dispatch"] || [measures containsObject:@"commit"]) && ![origin containsObject:@"react"]) ||
        ([measures containsObject:@"handler"] && ![origin containsObject:@"fabric"]) ||
        ([measures containsObject:@"press"] && (!react ||
            ![measures containsObject:@"handler"]))) return NO;
  }
  return YES;
}

static BOOL validInspector(NSDictionary *q) {
  if (!dict(q) || ![q[@"op"] isEqual:@"networkInspector"]) return NO;
  NSString *action = q[@"action"];
  if ([action isEqual:@"start"]) return shape(q,@"op action extensions",@"durationMs") &&
    (!q[@"durationMs"] || integer(q[@"durationMs"],1,300000)) && uniqueList(q[@"extensions"],2) &&
    [q[@"extensions"] count] && subset(q[@"extensions"],@[@"transport",@"correlation"]);
  if ([action isEqual:@"clear"]) return shape(q,@"op action");
  if ([action isEqual:@"stop"]) return shape(q,@"op action",@"traceId") && (!q[@"traceId"] || validID(q[@"traceId"]));
  if ([action isEqual:@"list"]) return shape(q,@"op action after mode limit",@"through generation") &&
    [@[@"snapshot",@"changes",@"head"] containsObject:q[@"mode"]] && integer(q[@"limit"],1,25) &&
    integer(q[@"after"],0) && (!q[@"through"] || integer(q[@"through"],[q[@"after"] doubleValue])) &&
    (q[@"generation"] ? integer(q[@"generation"]) : ![q[@"after"] doubleValue]) &&
    (![q[@"mode"] isEqual:@"head"] || (!q[@"through"] && ![q[@"after"] doubleValue]));
  if (![action isEqual:@"get"] || !shape(q,@"op generation action rowId selection") ||
      !integer(q[@"generation"]) || !integer(q[@"rowId"])) return NO;
  NSDictionary *selection = q[@"selection"];
  return shape(selection,@"",@"include") && (!selection[@"include"] ||
    (uniqueList(selection[@"include"],7) && [selection[@"include"] count] &&
     subset(selection[@"include"],@[@"request",@"response",@"headers",@"initiator",@"timing",@"transport",@"correlation"])));
}
