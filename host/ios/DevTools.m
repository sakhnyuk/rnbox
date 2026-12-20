#import "DevTools.h"
#import "DevToolsValidation.h"

@interface RBCall : NSObject
@property(nonatomic, copy) NSDictionary *options;
@property(nonatomic) NSTimeInterval deadline;
@property(nonatomic, copy) RBDevToolsReply reply;
@property(nonatomic, strong) dispatch_source_t timer;
@end
@implementation RBCall
- (void)dealloc { if (_timer) dispatch_source_cancel(_timer); }
@end

@implementation RBDevTools {
  void (^_send)(NSString *);
  NSMutableDictionary<NSString *, RBCall *> *_calls;
}

- (instancetype)initWithSend:(void (^)(NSString *))send {
  if ((self = [super init])) {
    _send = [send copy];
    _calls = [NSMutableDictionary new];
  }
  return self;
}

- (void)ready { _available = _send != nil; }

- (void)request:(NSDictionary *)options deadline:(NSTimeInterval)deadline reply:(RBDevToolsReply)reply {
  if (!_available) return reply(nil, @"UNSUPPORTED");
  if (_calls.count >= 32) return reply(nil, @"SESSION_BUSY");
  NSString *key = NSUUID.UUID.UUIDString;
  NSMutableDictionary *request = [options mutableCopy];
  request[@"id"] = key;
  NSTimeInterval remaining = deadline - NSProcessInfo.processInfo.systemUptime;
  if (remaining < 0.001) return reply(nil, @"TIMEOUT");
  request[@"timeoutMs"] = @((long long)(remaining * 1000));
  NSData *data = [NSJSONSerialization dataWithJSONObject:request options:0 error:nil];
  if (!data) return reply(nil, @"HOST_ERROR");

  RBCall *call = [RBCall new];
  call.options = options;
  call.deadline = deadline;
  call.reply = reply;
  _calls[key] = call;
  __weak RBDevTools *channel = self;
  __weak RBCall *pending = call;
  call.timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
  dispatch_source_set_timer(call.timer, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(remaining * NSEC_PER_SEC)),
                            DISPATCH_TIME_FOREVER, 0);
  dispatch_source_set_event_handler(call.timer, ^{
    RBDevTools *active = channel;
    RBCall *target = pending;
    if (!active || !target || active->_calls[key] != target) return;
    [active->_calls removeObjectForKey:key];
    target.reply(nil, @"TIMEOUT");
  });
  dispatch_resume(call.timer);
  _send([[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding]);
}

- (void)receive:(NSString *)json {
  if (!_calls.count || ![json isKindOfClass:NSString.class] || json.length > 256 * 1024) return;
  NSData *bytes = [json dataUsingEncoding:NSUTF8StringEncoding];
  if (!bytes || bytes.length > 256 * 1024) return;
  NSDictionary *response = [NSJSONSerialization JSONObjectWithData:bytes options:0 error:nil];
  if (![response isKindOfClass:NSDictionary.class] || ![response[@"id"] isKindOfClass:NSString.class]) return;
  RBCall *call = _calls[response[@"id"]];
  if (!call) return;
  [_calls removeObjectForKey:response[@"id"]];
  if (call.deadline <= NSProcessInfo.processInfo.systemUptime) return call.reply(nil, @"TIMEOUT");
  if (!RBValidDevToolsReply(response, call.options)) return call.reply(nil, @"HOST_ERROR");
  // Never relay arbitrary exception messages from JS.
  call.reply(response[@"result"], response[@"code"]);
}

- (void)fail {
  NSArray<RBCall *> *pending = _calls.allValues;
  [self close];
  for (RBCall *call in pending) call.reply(nil, @"HOST_ERROR");
}

- (void)close {
  _available = NO;
  _send = nil;
  [_calls removeAllObjects];
}
@end
