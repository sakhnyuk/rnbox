#import "DevTools.h"
#import "Diagnostics.h"
#import <ReactCommon/RCTTurboModule.h>

@interface RBDevToolsModule : NSObject <RCTBridgeModule, RCTTurboModule>
- (instancetype)initWithChannel:(RBDevTools *)channel diagnostics:(RBDiagnostics *)diagnostics;
- (void)ready;
- (void)reply:(NSString *)json;
@end
