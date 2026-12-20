#import <UIKit/UIKit.h>

NS_ASSUME_NONNULL_BEGIN
@interface RBHost : NSObject
+ (BOOL)ownsLaunch NS_SWIFT_NAME(ownsLaunch());
+ (nullable instancetype)attachToScene:(UIWindowScene *)scene NS_SWIFT_NAME(attach(to:));
@property(nonatomic, readonly) UIWindow *window;
- (void)open:(NSString *)link;
- (void)close;
@end
NS_ASSUME_NONNULL_END
