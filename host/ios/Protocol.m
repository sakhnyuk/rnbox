#import "Protocol.h"
#import "RNBoxBuild.h"

static NSTextCheckingResult *match(NSString *pattern, NSString *string) {
  if (![string isKindOfClass:NSString.class]) return nil;
  NSRegularExpression *regex = [NSRegularExpression regularExpressionWithPattern:pattern options:0 error:nil];
  return [regex firstMatchInString:string options:0 range:NSMakeRange(0, string.length)];
}

NSURLRequest *RBConnectionRequest(NSString *link) {
  NSTextCheckingResult *parts = match(@"\\Arnbox://connect[?]port=([0-9]{1,5})&token=([0-9a-f]{64})\\z", link);
  if (!parts) return nil;
  NSInteger port = [link substringWithRange:[parts rangeAtIndex:1]].integerValue;
  if (port < 1 || port > 65535) return nil;
  NSString *address = [NSString stringWithFormat:@"ws://127.0.0.1:%ld/host", (long)port];
  NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:[NSURL URLWithString:address]];
  NSString *token = [link substringWithRange:[parts rangeAtIndex:2]];
  [request setValue:[@"Bearer " stringByAppendingString:token] forHTTPHeaderField:@"Authorization"];
  // Keep hello v1 strict. Only this connection advertises the compiled adapters.
  NSString *resources = [NSString stringWithFormat:
      @"1;asyncStorage=%@;mmkv=%@;files=shared;cookies=shared;network=shared",
      RNBOX_ASYNC_STORAGE ? @"isolated" : @"unsupported", RNBOX_MMKV ? @"shared" : @"unsupported"];
  [request setValue:resources forHTTPHeaderField:@"X-RNBox-Resources"];
  return request;
}

// Neither Metro nor the WebSocket handshake may redirect to a different endpoint.
@interface RBNoRedirect : NSObject <NSURLSessionTaskDelegate>
@end

@implementation RBNoRedirect
- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task
    willPerformHTTPRedirection:(NSHTTPURLResponse *)response newRequest:(NSURLRequest *)request
    completionHandler:(void (^)(NSURLRequest *))completion {
  completion(nil);
}
@end

NSURLSession *RBLocalSession(void) {
  NSURLSessionConfiguration *config = NSURLSessionConfiguration.ephemeralSessionConfiguration;
  config.connectionProxyDictionary = @{};
  config.URLCache = nil;
  config.HTTPCookieStorage = nil;
  config.URLCredentialStorage = nil;
  return [NSURLSession sessionWithConfiguration:config delegate:[RBNoRedirect new] delegateQueue:nil];
}

NSDictionary *RBHello(NSString *run) {
  NSArray *shared = @[@"cookies", @"network", @"files"];
  if (RNBOX_MMKV) shared = [shared arrayByAddingObject:@"mmkv"];
  NSMutableDictionary *hello = [@{@"version": @1, @"hostRunId": run, @"platform": @"ios",
           @"capabilities": @[@"create", @"inspect", @"show", @"hide", @"reset", @"destroy", @"press", @"fill",
                              @"react", @"profile", @"network", @"trace", @"screenshot", @"frame", @"cancelCapture", @"diagnostics"],
           @"sharedResources": shared} mutableCopy];
  NSString *key = [NSBundle.mainBundle objectForInfoDictionaryKey:@"RNBoxBuildKey"];
  if (key.length) hello[@"buildKey"] = key;
  return hello;
}

static BOOL validID(id value) {
  return [value isKindOfClass:NSString.class] &&
      [value rangeOfCharacterFromSet:NSCharacterSet.whitespaceAndNewlineCharacterSet.invertedSet].location != NSNotFound;
}

static BOOL positive(id value, long long limit) {
  if (![value isKindOfClass:NSNumber.class] || CFGetTypeID((__bridge CFTypeRef)value) == CFBooleanGetTypeID()) return NO;
  return [value longLongValue] > 0 && [value longLongValue] <= limit && [value isEqual:@([value longLongValue])];
}

static BOOL boundedID(NSString *value) { return validID(value) && value.length <= 256; }

static BOOL validRef(NSDictionary *ref) {
  return [ref isKindOfClass:NSDictionary.class] && ref.count == 5 &&
      validID(ref[@"hostRunId"]) && validID(ref[@"sessionId"]) && validID(ref[@"elementId"]) &&
      positive(ref[@"generation"], 9007199254740991LL) && positive(ref[@"revision"], 9007199254740991LL);
}

@implementation RBCommand

+ (instancetype)parse:(NSString *)message receivedAt:(NSTimeInterval)received {
  NSData *bytes = [message dataUsingEncoding:NSUTF8StringEncoding];
  if (!bytes) return nil;
  NSDictionary *frame = [NSJSONSerialization JSONObjectWithData:bytes options:0 error:nil];
  if (![frame isKindOfClass:NSDictionary.class]) return nil;
  NSDictionary *r = frame[@"request"];
  if (![r isKindOfClass:NSDictionary.class] || !positive(r[@"version"], 1) ||
      !validID(r[@"hostRunId"]) || !validID(r[@"requestId"]) || !validID(r[@"sessionId"]) ||
      !positive(r[@"generation"], 9007199254740991LL) || !positive(r[@"timeoutMs"], INT_MAX)) return nil;
  NSString *op = r[@"op"];
  if ([op isEqual:@"create"]) {
    if (r.count != 9 || !validID(r[@"name"]) || !validID(r[@"project"])) return nil;
  } else if ([op isEqual:@"press"] || [op isEqual:@"fill"]) {
    BOOL fill = [op isEqual:@"fill"];
    if (!validRef(r[@"ref"]) || r.count != (fill ? 9 : 8) || (fill && ![r[@"text"] isKindOfClass:NSString.class])) return nil;
  } else if ([op isEqual:@"screenshot"]) {
    NSDictionary *ref = r[@"ref"];
    if (!positive(r[@"revision"], 9007199254740991LL) || r.count != 8 + !!ref) return nil;
    if (ref) {
      if (!validRef(ref)) return nil;
      for (NSString *key in @[@"hostRunId", @"sessionId", @"generation", @"revision"])
        if (![r[key] isEqual:ref[key]]) return nil;
    }
  } else if ([op isEqual:@"cancelCapture"]) {
    if (r.count != 8 || !validID(r[@"captureId"]) || [r[@"captureId"] isEqual:r[@"requestId"]]) return nil;
  } else if ([op isEqual:@"hide"]) {
    if (r.count != 7 && !(r.count == 8 && r[@"temporary"] == (__bridge id)kCFBooleanTrue)) return nil;
  } else if ([op isEqual:@"inspect"]) {
    if (r.count != 7 && !(r.count == 8 && r[@"react"] == (__bridge id)kCFBooleanTrue)) return nil;
  } else if ([op isEqual:@"react"]) {
    if ((r[@"ref"] && !validRef(r[@"ref"])) || (r[@"component"] && !boundedID(r[@"component"])) ||
        r.count != 7 + !!r[@"ref"] + !!r[@"component"]) return nil;
  } else if ([op isEqual:@"profile"] || [op isEqual:@"trace"]) {
    if (![@[@"start", @"read", @"stop"] containsObject:r[@"mode"]]) return nil;
    if ([op isEqual:@"trace"]) {
      if (r.count != 10 || !boundedID(r[@"recordingId"]) || !boundedID(r[@"actionId"])) return nil;
    } else if (r.count != 8) return nil;
  } else if ([op isEqual:@"network"]) {
    if (r.count != 8 || ![@[@"read", @"clear"] containsObject:r[@"mode"]]) return nil;
  } else if (![@[@"reset", @"destroy", @"show", @"frame", @"back"] containsObject:op] || r.count != 7) {
    return nil;
  }
  RBCommand *command = [RBCommand new];
  command->_request = r;
  command->_deadline = received + [r[@"timeoutMs"] doubleValue] / 1000.0;
  if ([op isEqual:@"create"] || [op isEqual:@"reset"]) {
    NSDictionary *runtime = frame[@"runtime"];
    if (frame.count != 2 || ![runtime isKindOfClass:NSDictionary.class] || runtime.count != 2 ||
        !validID(runtime[@"componentName"])) return command;
    NSString *url = runtime[@"bundleUrl"];
    NSTextCheckingResult *parts = match(
        @"\\Ahttp://127[.]0[.]0[.]1:([1-9][0-9]{0,4})/index[.]bundle[?]platform=ios&dev=true&minify=false&lazy=false\\z", url);
    if (!parts || [url substringWithRange:[parts rangeAtIndex:1]].integerValue > 65535) return command;
    command->_bundleURL = [NSURL URLWithString:url];
    command->_component = runtime[@"componentName"];
  } else if (frame.count != 1) {
    return nil;
  }
  return command;
}

- (NSMutableDictionary *)envelope {
  return [[_request dictionaryWithValuesForKeys:@[@"version", @"hostRunId", @"requestId",
                                                  @"sessionId", @"generation", @"op"]] mutableCopy];
}

- (NSMutableDictionary *)success {
  NSMutableDictionary *reply = self.envelope;
  reply[@"ok"] = @YES;
  if ([_request[@"op"] isEqual:@"reset"]) reply[@"nextGeneration"] = @([_request[@"generation"] longLongValue] + 1);
  return reply;
}

- (NSDictionary *)reject:(NSString *)code reason:(NSString *)reason {
  return [self fail:code reason:reason outcome:@"rejected"];
}

- (NSDictionary *)fail:(NSString *)code reason:(NSString *)reason outcome:(NSString *)outcome {
  NSMutableDictionary *reply = self.envelope;
  reply[@"ok"] = @NO;
  reply[@"error"] = @{@"code": code, @"reason": reason, @"outcome": outcome};
  return reply;
}

@end
