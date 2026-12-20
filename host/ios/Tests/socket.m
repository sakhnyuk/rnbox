#import "../Connection.h"
#include <assert.h>

static int stops;
static RBConnection *connection;
static NSString *connectURL;

@interface SocketRuntime : NSObject <RBSessionRuntime>
@property(nonatomic, strong) RBStorage *storage;
@property(nonatomic, strong) RBDevTools *devTools;
@property(nonatomic, copy) void (^diagnostic)(NSDictionary *);
@end

@implementation SocketRuntime
- (void)start:(void (^)(NSString *))complete { complete(nil); }
- (void)show:(BOOL)visible {}
- (NSArray *)nodes {
  // Replace the connection with another receive already pending on the old socket.
  dispatch_async(dispatch_get_main_queue(), ^{ [connection open:connectURL]; });
  return @[];
}
- (void)press:(id)view { abort(); }
- (NSString *)fill:(id)view text:(NSString *)text { abort(); }
- (NSNumber *)mountedRevision { return @1; }
- (BOOL)canYieldWindow { return YES; }
- (void)capture:(RBCommand *)command target:(id)view validate:(BOOL (^)(void))validate reply:(RBCaptureReply)reply { abort(); }
- (BOOL)captureIsCurrent { return YES; }
- (void)cancelCapture {}
- (void)stop {
  assert(self.storage.clear[0] != NSNull.null);
  if (++stops == 2) dispatch_async(dispatch_get_main_queue(), ^{ exit(0); });
}
@end

int main(int argc, const char **argv) {
  @autoreleasepool {
    NSString *token = [@"" stringByPaddingToLength:64 withString:@"a" startingAtIndex:0];
    connectURL = [NSString stringWithFormat:@"rnbox://connect?port=%s&token=%@", argv[1], token];
    connection = [[RBConnection alloc] initWithMake:^id<RBSessionRuntime>(NSURL *url, NSString *component, RBStorage *storage) {
      // Reconnecting creates the same session ID in a fresh host run.
      assert([storage multiGet:@[@"key"]][1][0][1] == NSNull.null);
      assert(([storage multiSet:@[@[@"key", @"value"]]][0] == NSNull.null));
      SocketRuntime *runtime = [SocketRuntime new];
      runtime.storage = storage;
      return runtime;
    }];
    [connection open:connectURL];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 8 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{ exit(1); });
    dispatch_main();
  }
}
