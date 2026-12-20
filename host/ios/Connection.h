#import "Sessions.h"

@interface RBConnection : NSObject
- (instancetype)initWithMake:(RBMakeRuntime)make;
- (void)open:(NSString *)link;
- (void)close;
@end
