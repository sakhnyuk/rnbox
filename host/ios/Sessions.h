#import "Protocol.h"
#import "DevTools.h"
#import "Storage.h"

// Only the public fields go on the wire. Retain identity until the next snapshot
// to distinguish replacement views with identical labels and tags.
@interface RBNode : NSObject
@property(nonatomic, copy) NSDictionary *fields;
@property(nonatomic, strong) id view;
@property(nonatomic) NSInteger tag;
// Identity in this runtime's Fabric registry. An inner UIKit text field has
// a different tag (usually zero) from its React TextInput.
@property(nonatomic) NSInteger fabricTag;
@property(nonatomic, strong) id fabricView;
@property(nonatomic) NSUInteger depth;
@property(nonatomic, copy) NSString *operation;
- (BOOL)matches:(RBNode *)other;
@end

// The registry, runtime operations and completions are confined to the main queue.
typedef void (^RBCaptureReply)(NSDictionary *result, NSString *reason);
@protocol RBSessionRuntime <NSObject>
@property(nonatomic, readonly) RBDevTools *devTools;
@property(nonatomic, copy) void (^diagnostic)(NSDictionary *);
- (void)start:(void (^)(NSString *error))complete;
- (void)show:(BOOL)visible;
- (NSArray<RBNode *> *)nodes;
- (void)press:(id)view;
- (NSString *)fill:(id)view text:(NSString *)text;
- (NSNumber *)mountedRevision;
- (BOOL)canYieldWindow;
- (void)capture:(RBCommand *)command target:(id)view validate:(BOOL (^)(void))validate reply:(RBCaptureReply)reply;
- (BOOL)captureIsCurrent;
- (void)cancelCapture;
- (void)stop;
@optional
- (void)setHmrTraceID:(NSString *)identifier;
- (void)closeDiagnostics;
@end

typedef id<RBSessionRuntime> (^RBMakeRuntime)(NSURL *url, NSString *component, RBStorage *storage);

@interface RBSessions : NSObject
- (instancetype)initWithRun:(NSString *)run
                       make:(RBMakeRuntime)make
                      reply:(void (^)(NSDictionary *))reply;
@property(nonatomic, copy) BOOL (^canSendDiagnostic)(NSDictionary *signal);
- (void)resumeDiagnostics;
- (void)accept:(RBCommand *)command;
- (void)close;
@end
