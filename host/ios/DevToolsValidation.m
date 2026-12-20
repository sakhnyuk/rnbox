#import "DevToolsValidation.h"

// Validate the fixed result type for the call that native actually sent.
// The server performs its own schema check, but the host must not forward
// arbitrary extra data (especially request URLs, bodies or headers).
static BOOL shape(NSDictionary *d, NSString *keys) {
  if (![d isKindOfClass:NSDictionary.class]) return NO;
  NSArray *allowed = [keys componentsSeparatedByString:@" "];
  for (NSString *key in d) if (![allowed containsObject:key]) return NO;
  return YES;
}

static BOOL list(NSArray *items, NSUInteger limit, BOOL (*test)(NSDictionary *)) {
  if (![items isKindOfClass:NSArray.class] || items.count > limit) return NO;
  for (NSDictionary *item in items) if (!test(item)) return NO;
  return YES;
}

static BOOL flag(id n) { return n == (__bridge id)kCFBooleanTrue || n == (__bridge id)kCFBooleanFalse; }
static BOOL ms(id n) { return [n isKindOfClass:NSNumber.class] && !flag(n) && isfinite([n doubleValue]) && [n doubleValue] >= 0; }
static BOOL count(id n) { return ms(n) && [n doubleValue] <= 9007199254740991LL && [n isEqual:@([n longLongValue])]; }
static BOOL positive(id n) { return count(n) && [n longLongValue] > 0; }
static BOOL tag(id n) { return positive(n) && [n longLongValue] <= INT_MAX; }
static BOOL scalar(NSString *s) { return [s isKindOfClass:NSString.class] && s.length <= 256; }
static BOOL name(NSString *s) { return scalar(s) && [s stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet].length; }
static BOOL reason(NSDictionary *d) { return !d[@"reason"] || name(d[@"reason"]); }

static BOOL location(NSDictionary *source) {
  if (!source) return YES;
  if (!shape(source, @"file line column") || !positive(source[@"line"]) || !positive(source[@"column"])) return NO;
  NSString *file = source[@"file"];
  return [file isKindOfClass:NSString.class] && file.length && file.length <= 512 &&
      ![file hasPrefix:@"/"] && ![file.pathComponents containsObject:@".."] &&
      [file rangeOfCharacterFromSet:[NSCharacterSet characterSetWithCharactersInString:@"\\?#:"]].location == NSNotFound;
}

static BOOL component(NSDictionary *d) {
  return shape(d, @"name source") && name(d[@"name"]) && location(d[@"source"]);
}

static BOOL owners(NSDictionary *d, NSArray *tags) {
  if (!shape(d, @"commitSeq owners route omitted reason") || !count(d[@"commitSeq"]) || !count(d[@"omitted"]) ||
      !reason(d) || ![d[@"owners"] isKindOfClass:NSArray.class]) return NO;
  NSDictionary *route = d[@"route"];
  if (route && (!shape(route, @"source name reason") || !reason(route) ||
      ![@[@"native", @"fabric", @"react"] containsObject:route[@"source"]] ||
      !(route[@"name"] ? name(route[@"name"]) : name(route[@"reason"])))) return NO;
  NSMutableSet *expected = [NSMutableSet setWithArray:tags];
  for (NSDictionary *owner in d[@"owners"]) {
    if (!shape(owner, @"tag components reason") || !tag(owner[@"tag"]) || ![expected containsObject:owner[@"tag"]] ||
        !list(owner[@"components"], 32, component) || !reason(owner)) return NO;
    [expected removeObject:owner[@"tag"]];
  }
  return YES;
}

static BOOL field(NSDictionary *d) {
  return shape(d, @"name value") && name(d[@"name"]) && scalar(d[@"value"]);
}

static BOOL change(NSDictionary *d) {
  return shape(d, @"name before after") && name(d[@"name"]) && scalar(d[@"before"]) && scalar(d[@"after"]);
}

static BOOL detail(NSDictionary *d) {
  if (!shape(d, @"id parentId name source fabricTag props styles hooks context changes baseline reason") ||
      !positive(d[@"id"]) || !name(d[@"name"]) || !location(d[@"source"]) || !reason(d) ||
      (d[@"parentId"] && !positive(d[@"parentId"])) || (d[@"fabricTag"] && !tag(d[@"fabricTag"])) ||
      (d[@"baseline"] && !flag(d[@"baseline"])) || (d[@"changes"] && !list(d[@"changes"], 64, change))) return NO;
  for (NSString *key in @[@"props", @"styles", @"hooks", @"context"]) if (d[key] && !list(d[key], 64, field)) return NO;
  return YES;
}

static BOOL summary(NSDictionary *d) {
  return shape(d, @"seq ms durationMs") && count(d[@"seq"]) && ms(d[@"ms"]) && (!d[@"durationMs"] || ms(d[@"durationMs"]));
}

static BOOL top(NSDictionary *d) {
  return shape(d, @"name source renders inclusiveMs selfMs") && name(d[@"name"]) && location(d[@"source"]) &&
      count(d[@"renders"]) && ms(d[@"inclusiveMs"]) && ms(d[@"selfMs"]);
}

static BOOL profile(NSDictionary *d) {
  return shape(d, @"source active timing commits inclusiveMs scanMs dropped omitted reason top") &&
      [d[@"source"] isEqual:@"react"] && flag(d[@"active"]) && flag(d[@"timing"]) && count(d[@"commits"]) &&
      (!d[@"inclusiveMs"] || ms(d[@"inclusiveMs"])) && ms(d[@"scanMs"]) && count(d[@"dropped"]) && count(d[@"omitted"]) &&
      reason(d) && list(d[@"top"], 10, top) &&
      ([d[@"timing"] boolValue] || (!d[@"inclusiveMs"] && ![d[@"top"] count] && d[@"reason"]));
}

static BOOL commonEvent(NSDictionary *d) {
  return ms(d[@"ms"]) && location(d[@"source"]) && (!d[@"durationMs"] || ms(d[@"durationMs"])) &&
      (!d[@"actionId"] || name(d[@"actionId"])) && (!d[@"status"] || (count(d[@"status"]) && [d[@"status"] longLongValue] <= 599)) &&
      (!d[@"method"] || [@[@"GET",@"HEAD",@"POST",@"PUT",@"DELETE",@"PATCH",@"OPTIONS",@"OTHER"] containsObject:d[@"method"]]) &&
      (!d[@"state"] || [@[@"pending",@"done",@"error",@"abort",@"timeout"] containsObject:d[@"state"]]);
}

static BOOL xhr(NSDictionary *d) {
  return shape(d, @"id method state status ms durationMs source actionId") && positive(d[@"id"]) &&
      d[@"method"] && d[@"state"] && commonEvent(d);
}

static BOOL phase(NSDictionary *d) {
  return shape(d, @"id name source phase changes") && positive(d[@"id"]) && name(d[@"name"]) && location(d[@"source"]) &&
      [@[@"mount",@"update",@"unmount"] containsObject:d[@"phase"]] && (!d[@"changes"] || list(d[@"changes"], 64, change));
}

static BOOL event(NSDictionary *d) {
  return shape(d, @"seq ms type actionId kind tag source requestId method status state commitSeq durationMs omitted components") &&
      commonEvent(d) && count(d[@"seq"]) &&
      [@[@"action",@"handler",@"dispatch",@"request",@"response",@"commit"] containsObject:d[@"type"]] &&
      (!d[@"kind"] || [@[@"press",@"fill",@"back"] containsObject:d[@"kind"]]) && (!d[@"tag"] || tag(d[@"tag"])) &&
      (!d[@"requestId"] || positive(d[@"requestId"])) && (!d[@"commitSeq"] || count(d[@"commitSeq"])) &&
      (!d[@"omitted"] || count(d[@"omitted"])) && (!d[@"components"] || list(d[@"components"], 40, phase));
}

BOOL RBValidDevToolsReply(NSDictionary *response, NSDictionary *options) {
  if (!flag(response[@"ok"])) return NO;
  if (![response[@"ok"] boolValue]) {
    return response.count == 4 && name(response[@"reason"]) && [@[@"UNSUPPORTED", @"NOT_FOUND", @"AMBIGUOUS",
        @"STALE_REF", @"SESSION_BUSY", @"TIMEOUT", @"HOST_ERROR"] containsObject:response[@"code"]];
  }
  NSDictionary *d = response[@"result"];
  if (response.count != 3 || ![d isKindOfClass:NSDictionary.class] || !reason(d)) return NO;
  NSString *op = options[@"op"];
  if ([op isEqual:@"owners"]) return owners(d, options[@"tags"]);
  if ([op isEqual:@"beginAction"]) return shape(d, @"armed reason") && flag(d[@"armed"]);
  if ([op isEqual:@"endAction"]) return shape(d, @"handlerDelivered source reason") && [d[@"source"] isEqual:@"react"] &&
      [@[@"yes", @"no", @"unknown"] containsObject:d[@"handlerDelivered"]];
  if ([op isEqual:@"profile"]) return profile(d);
  if ([op isEqual:@"react"]) return shape(d, @"source commitSeq omitted reason components commits") &&
      [d[@"source"] isEqual:@"react"] && count(d[@"commitSeq"]) && count(d[@"omitted"]) &&
      list(d[@"components"], 512, detail) && (!d[@"commits"] || list(d[@"commits"], 100, summary));
  if ([op isEqual:@"network"]) return shape(d, @"source dropped pendingRequests reason requests") &&
      [d[@"source"] isEqual:@"xhr"] && count(d[@"dropped"]) && count(d[@"pendingRequests"]) && list(d[@"requests"], 100, xhr);
  if ([op isEqual:@"trace"]) return shape(d, @"source recordingId events profile pendingRequests pendingHandlers dropped omitted reason") &&
      [d[@"source"] isEqual:@"react"] && [d[@"recordingId"] isEqual:options[@"recordingId"]] && profile(d[@"profile"]) &&
      count(d[@"pendingRequests"]) && count(d[@"pendingHandlers"]) && count(d[@"dropped"]) && count(d[@"omitted"]) &&
      list(d[@"events"], 200, event);
  return NO;
}
