#import <Foundation/Foundation.h>

typedef void (^RBDevToolsReply)(NSDictionary *result, NSString *errorCode);

// One instance per Hermes runtime. All methods, including close, run on main.
@interface RBDevTools : NSObject
@property(nonatomic, readonly) BOOL available;
- (instancetype)initWithSend:(void (^)(NSString *json))send;
- (void)ready;
- (void)request:(NSDictionary *)options deadline:(NSTimeInterval)deadline reply:(RBDevToolsReply)reply;
- (void)receive:(NSString *)json;
// A failed JS runtime is still registered, so finish its pending commands.
// A retired runtime has no recipient. Drop its callbacks and timers.
- (void)fail;
- (void)close;
@end
