// Exercise the production per-instance adaptation and attempt lifecycle against
// minimal RN stand-ins. The fake HTTP handler does not open a socket.
#import <objc/runtime.h>
#include "../ios/RNBoxWire.inc"
#define check(...) do { if (!(__VA_ARGS__)) exit(__LINE__); } while (0)
#define plainClass(name) @interface name : NSObject @end @implementation name @end
plainClass(RCTDataRequestHandler)
plainClass(RCTFileRequestHandler)
plainClass(RCTBlobManager)
plainClass(RCTModuleRegistry)
@protocol RCTURLRequestDelegate <NSObject> @end
static const int RCTNetworkTaskInProgress = 1;
@interface RCTNetworkTask : NSObject <RCTURLRequestDelegate>
@property(nonatomic) id requestToken;
@property(nonatomic) NSInteger status;
@property(nonatomic) NSNumber *requestID;
@property(nonatomic) NSURLRequest *request;
@end
@implementation RCTNetworkTask @end

static NSUInteger sends, cancels, completions, invalidations;
@interface RCTHTTPRequestHandler : NSObject
@property(nonatomic) id session;
@end
@implementation RCTHTTPRequestHandler
- (NSURLSessionDataTask *)sendRequest:(NSURLRequest *)request withDelegate:(id<RCTURLRequestDelegate>)delegate {
  ++sends;
  return (id)[NSObject new];
}
- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task didCompleteWithError:(NSError *)error {
  ++completions;
}
- (void)cancelRequest:(NSURLSessionDataTask *)task { ++cancels; }
- (void)invalidate { ++invalidations; }
@end
@interface CustomHandler : RCTHTTPRequestHandler @end
@implementation CustomHandler @end
@interface RCTNetworking : NSObject
@property(nonatomic) RCTModuleRegistry *moduleRegistry;
@property(nonatomic) NSArray *prioritizedHandlers;
@end
@implementation RCTNetworking @end

#include "../ios/RNBoxExtensions.inc"

static NSArray *handlers(id http) {
  return @[http,[RCTDataRequestHandler new],[RCTFileRequestHandler new],[RCTBlobManager new]];
}
static RNBoxMetrics *scope() {
  auto s = [RNBoxMetrics new];
  s.deliver = ^(NSDictionary *value) { exit(200); };
  return s;
}
int main() {
  @autoreleasepool {
    auto net = [RCTNetworking new];
    auto registry = net.moduleRegistry = [RCTModuleRegistry new];
    auto custom = [CustomHandler new];
    net.prioritizedHandlers = handlers(custom);
    check(![scope() install:net registry:registry] && object_getClass(custom) == CustomHandler.class);
    auto warm = [RCTHTTPRequestHandler new];
    warm.session = [NSObject new];
    net.prioritizedHandlers = handlers(warm);
    check(![scope() install:net registry:registry] && object_getClass(warm) == RCTHTTPRequestHandler.class);
    auto http = [RCTHTTPRequestHandler new];
    net.prioritizedHandlers = [handlers(http) arrayByAddingObject:custom];
    check(![scope() install:net registry:registry] && object_getClass(http) == RCTHTTPRequestHandler.class);
    net.prioritizedHandlers = handlers(http);
    auto s = scope();
    check(![s install:net registry:[RCTModuleRegistry new]]);
    check([s install:net registry:registry] && [s available] && object_getClass(http) == RNBoxHTTP.class);
    check(![scope() install:net registry:registry]);
    NSString *trace = uuid();
    NSDictionary *data = @{@"traceId":trace};
    auto call = ^BOOL(NSString *op, NSNumber *attempt, NSDictionary *extra) {
      NSMutableDictionary *body = [data mutableCopy];
      body[@"attempt"] = attempt;
      [body addEntriesFromDictionary:extra];
      return [s call:@{@"type":op,@"scope":@{},@"data":body} trace:trace end:nowMs()+5000];
    };
    auto permit = @{@"remainingMs":@5000};
    check(call(@"open",@1,permit) && !call(@"open",@1,permit));
    check(!call(@"open",@2,@{@"unexpected":@1,@"remainingMs":@5000}));
    check(call(@"open",@2,permit));
    check(call(@"confirm",@1,@{@"rid":@0}) && !call(@"confirm",@2,@{@"rid":@0}));
    check(!s->attempts.count);
    check(call(@"open",@3,permit) && call(@"revoke",@3,@{}));
    auto request = [NSURLRequest requestWithURL:[NSURL URLWithString:@"https://example.org/users/17"]];
    auto owner = [RCTNetworkTask new];
    // A request which already started must never acquire a later permit.
    id early = [http sendRequest:request withDelegate:owner];
    check(call(@"open",@4,permit) && call(@"confirm",@4,@{@"rid":@4}));
    check(!pairForTask(s,early) && call(@"revoke",@4,@{}));
    dispatch_queue_t httpQueue = dispatch_queue_create("http",DISPATCH_QUEUE_SERIAL);
    dispatch_queue_t bridgeQueue = dispatch_queue_create("bridge",DISPATCH_QUEUE_SERIAL);
    dispatch_group_t group = dispatch_group_create();
    for (NSUInteger i = 5; i <= 260; ++i) {
      @autoreleasepool {
        __block id current;
        dispatch_group_async(group,httpQueue,^{ current = [http sendRequest:request withDelegate:owner]; });
        dispatch_group_async(group,bridgeQueue,^{ check(call(@"open",@(i),permit)); });
        check(!dispatch_group_wait(group,dispatch_time(DISPATCH_TIME_NOW,NSEC_PER_SEC)));
        check(current && s->pairs.count <= 1);
        RNBoxPair *pair = pairForTask(s,current);
        if (pair) check(pair->owner == owner && pair->eligible[@(i)] == s->attempts[@(i)]);
        check(call(@"revoke",@(i),@{}) && !s->pairs.count);
      }
    }
    check(call(@"open",@261,permit));
    id task = [http sendRequest:request withDelegate:owner];
    check(task && sends == 258 && s->pairs.count == 1);
    [s invalidate];
    check(!s->pairs.count && !s->attempts.count && !s.deliver && ![s available] && ![(RNBoxHTTP *)http scope]);
    [http URLSession:nil task:task didCompleteWithError:nil];
    id normal = [http sendRequest:request withDelegate:owner];
    [http cancelRequest:normal];
    [http URLSession:nil task:normal didCompleteWithError:nil];
    check(sends == 259 && cancels == 1 && completions == 2);
    auto another = scope();
    check([another install:net registry:registry] && object_getClass(http) == RNBoxHTTP.class);
    [http invalidate];
    check(invalidations == 1 && ![another available] && ![(RNBoxHTTP *)http scope]);
  }
}
