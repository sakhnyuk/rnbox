#import "InjectedProbe.h"
#import <React/RCTBridgeModule.h>

// App state for this launch only. The promise and initialisation run on main.
static BOOL launched;

void RelayDidFinishLaunching(void) {
  launched = YES;
}

@interface InjectedProbe : NSObject <RCTBridgeModule>
@end

@implementation InjectedProbe
RCT_EXPORT_MODULE(InjectedProbe)

+ (BOOL)requiresMainQueueSetup { return NO; }
- (dispatch_queue_t)methodQueue { return dispatch_get_main_queue(); }

RCT_EXPORT_METHOD(echo:(NSString *)value
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
  if (!launched) {
    reject(@"E_NOT_INITIALIZED", @"Relay did not finish launching", nil);
    return;
  }
  resolve([@"relay:" stringByAppendingString:value]);
}
@end
