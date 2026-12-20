#import <Foundation/Foundation.h>

FOUNDATION_EXPORT BOOL RBValidDiagnosticID(NSString *identifier);
FOUNDATION_EXPORT NSDictionary *RBJSSignal(NSData *bytes);
FOUNDATION_EXPORT NSDictionary *RBDeferSignal(NSDictionary *pending, NSDictionary *signal);

// One queue per runtime. Admission happens on the JS thread, delivery on main.
@interface RBDiagnostics : NSObject
- (instancetype)initWithSend:(void (^)(NSDictionary *signal))send;
- (void)receive:(NSData *)bytes;
- (void)drain;
- (void)close;
@end
