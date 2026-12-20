#import "../Relay/InjectedProbe.h"
#import <UIKit/UIKit.h>

@interface RelayInjection : NSObject
+ (nullable instancetype)connectToWindow:(UIWindow * _Nonnull)window NS_SWIFT_NAME(connect(to:));
- (void)close;
@end
