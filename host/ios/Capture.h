#import <UIKit/UIKit.h>
#import "Sessions.h"

FOUNDATION_EXPORT BOOL RBCanYield(UIWindow *window, UIWindow *base);

@interface RBWindowCapture : NSObject
- (instancetype)initWithWindow:(UIWindow *)window base:(UIWindow *)base runtime:(id<RBSessionRuntime>)runtime;
- (void)start:(RBCommand *)command target:(UIView *)target validate:(BOOL (^)(void))validate reply:(RBCaptureReply)reply;
- (BOOL)isCurrent;
- (void)cancel;
@end
