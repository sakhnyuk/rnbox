// Use only the authority of the native bundle URL. Never pass a user-supplied
// path, credentials, DNS name or query to the development server.
static NSURL *metroEndpoint(NSURL *bundle) {
  NSString *raw = bundle.absoluteString;
  if (![raw hasPrefix:@"http://"]) return nil;
  NSString *authority = [[raw substringFromIndex:7] componentsSeparatedByCharactersInSet:
      [NSCharacterSet characterSetWithCharactersInString:@"/?#"]].firstObject;
  if (!matches(authority,@"(?:localhost|127[.]0[.]0[.]1|\\[::1\\]):[1-9][0-9]{0,4}") ||
      !bundle.port || bundle.port.integerValue > 65535 || bundle.user || bundle.password) return nil;
  NSString *host = [authority hasPrefix:@"["] ? @"[::1]" : @"127.0.0.1";
  return [NSURL URLWithString:[NSString stringWithFormat:@"http://%@:%@/__rnbox/v7",host,bundle.port]];
}

typedef void (^RNBoxCompletion)(NSInteger, NSDictionary *, double);
@interface RNBoxPost : NSObject
@property(nonatomic, copy) RNBoxCompletion completion;
@property(nonatomic) NSMutableData *bytes;
@property(nonatomic) NSInteger status;
@property(nonatomic) double receivedAt;
@end
@implementation RNBoxPost
@end

// The serial delegate queue timestamps response headers even when UIKit is
// stalled. Only the post lookup table crosses queues. Runtime callbacks and
// session lifecycle stay on main, and the delegate owns each response buffer.
@interface RNBoxChannel : NSObject <NSURLSessionDataDelegate>
@property(nonatomic, readonly) NSURL *endpoint;
- (instancetype)initWithBundle:(NSURL *)bundle;
- (void)post:(NSDictionary *)frame completion:(RNBoxCompletion)completion;
- (void)stop;
@end
@implementation RNBoxChannel {
  NSURLSession *_session;
  NSMutableDictionary<NSNumber *,RNBoxPost *> *_posts;
}
- (instancetype)initWithBundle:(NSURL *)bundle {
  if ((self = [super init])) {
    _endpoint = metroEndpoint(bundle);
    if (!_endpoint) return nil;
    NSURLSessionConfiguration *config = NSURLSessionConfiguration.ephemeralSessionConfiguration;
    config.URLCache = nil;
    config.URLCredentialStorage = nil;
    config.HTTPCookieStorage = nil;
    config.HTTPShouldSetCookies = NO;
    config.requestCachePolicy = NSURLRequestReloadIgnoringLocalCacheData;
    config.connectionProxyDictionary = @{@"HTTPEnable":@NO,@"HTTPSEnable":@NO,@"SOCKSEnable":@NO,
        @"ProxyAutoConfigEnable":@NO,@"ProxyAutoDiscoveryEnable":@NO,@"ExceptionsList":@[@"127.0.0.1",@"::1"]};
    config.protocolClasses = @[];
    config.timeoutIntervalForResource = 16;
    _posts = [NSMutableDictionary new];
    NSOperationQueue *queue = [NSOperationQueue new];
    queue.maxConcurrentOperationCount = 1;
    queue.qualityOfService = NSQualityOfServiceUserInitiated;
    _session = [NSURLSession sessionWithConfiguration:config delegate:self delegateQueue:queue];
  }
  return self;
}
- (void)stop {
  @synchronized (_posts) { [_posts removeAllObjects]; }
  [_session invalidateAndCancel];
  _session = nil;
}
- (void)post:(NSDictionary *)frame completion:(RNBoxCompletion)completion {
  NSData *body = encode(frame);
  if (!_session || !body.length || body.length > frameLimit) return completion(0,nil,0);
  @synchronized (_posts) {
    if (_posts.count >= 4) return completion(0,nil,0);
  }
  NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:_endpoint];
  request.HTTPMethod = @"POST";
  request.HTTPBody = body;
  request.timeoutInterval = [frame[@"type"] isEqual:@"poll"] ? 15 : 5;
  [request setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
  [request setValue:@"identity" forHTTPHeaderField:@"Accept-Encoding"];
  [request setValue:@"7" forHTTPHeaderField:@"X-RNBox-Native"];
  [request setValue:@(body.length).stringValue forHTTPHeaderField:@"Content-Length"];
  NSURLSessionDataTask *task = [_session dataTaskWithRequest:request];
  RNBoxPost *post = [RNBoxPost new];
  post.bytes = [NSMutableData new];
  post.completion = completion;
  @synchronized (_posts) { _posts[@(task.taskIdentifier)] = post; }
  [task resume];
}
- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task
    willPerformHTTPRedirection:(NSHTTPURLResponse *)response newRequest:(NSURLRequest *)request
    completionHandler:(void (^)(NSURLRequest *))completion {
  completion(nil);
}
- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task
    didReceiveChallenge:(NSURLAuthenticationChallenge *)challenge
    completionHandler:(void (^)(NSURLSessionAuthChallengeDisposition,NSURLCredential *))completion {
  completion(NSURLSessionAuthChallengeCancelAuthenticationChallenge,nil);
}
- (void)URLSession:(NSURLSession *)session dataTask:(NSURLSessionDataTask *)task
    didReceiveResponse:(NSURLResponse *)response completionHandler:(void (^)(NSURLSessionResponseDisposition))completion {
  double receivedAt = nowMs();
  RNBoxPost *post;
  @synchronized (_posts) { post = _posts[@(task.taskIdentifier)]; }
  NSHTTPURLResponse *http = (id)response;
  if (!post || ![http isKindOfClass:NSHTTPURLResponse.class] || ![http.URL isEqual:_endpoint] ||
      http.expectedContentLength > (int64_t)frameLimit || [http valueForHTTPHeaderField:@"Content-Encoding"] ||
      (http.statusCode == 200 && ![http.MIMEType isEqual:@"application/json"])) return completion(NSURLSessionResponseCancel);
  post.receivedAt = receivedAt;
  post.status = http.statusCode;
  __weak NSURLSessionTask *weak = task;
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW,5*NSEC_PER_SEC),dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0),^{ [weak cancel]; });
  completion(NSURLSessionResponseAllow);
}
- (void)URLSession:(NSURLSession *)session dataTask:(NSURLSessionDataTask *)task didReceiveData:(NSData *)data {
  RNBoxPost *post;
  @synchronized (_posts) { post = _posts[@(task.taskIdentifier)]; }
  if (!post || !post.bytes || data.length > frameLimit - post.bytes.length) {
    post.bytes = nil;
    return [task cancel];
  }
  [post.bytes appendData:data];
}
- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task didCompleteWithError:(NSError *)error {
  RNBoxPost *post;
  @synchronized (_posts) {
    post = _posts[@(task.taskIdentifier)];
    if (!post) return;
    [_posts removeObjectForKey:@(task.taskIdentifier)];
  }
  NSInteger status = error || !post.bytes ? 0 : post.status;
  NSDictionary *frame = status == 200 ? decode(post.bytes) : nil;
  if ((status == 200 && !frame) || (status == 204 && post.bytes.length)) status = 400;
  dispatch_async(dispatch_get_main_queue(),^{
    if (self->_session == session) post.completion(status,frame,post.receivedAt);
  });
}
@end
