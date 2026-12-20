#import <Foundation/Foundation.h>

NSURLRequest *RBConnectionRequest(NSString *link);
NSDictionary *RBHello(NSString *run);
FOUNDATION_EXPORT NSURLSession *RBLocalSession(void);

@interface RBCommand : NSObject
@property(nonatomic, readonly) NSDictionary *request;
@property(nonatomic, readonly) NSURL *bundleURL;
@property(nonatomic, readonly) NSString *component;
@property(nonatomic, readonly) NSTimeInterval deadline;
+ (instancetype)parse:(NSString *)message receivedAt:(NSTimeInterval)received;
- (NSMutableDictionary *)success;
- (NSDictionary *)reject:(NSString *)code reason:(NSString *)reason;
- (NSDictionary *)fail:(NSString *)code reason:(NSString *)reason outcome:(NSString *)outcome;
@end
