#import <Foundation/Foundation.h>

// The first scene chooses the mode for the entire process, including reconnects.
@interface RBLaunch : NSObject
- (instancetype)initWithArguments:(NSArray<NSString *> *)arguments directory:(NSString *)directory;
@property(nonatomic, readonly) BOOL automated;
- (BOOL)claim;
- (NSString *)takeLink;
@end
