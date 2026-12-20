#import "RNBoxBuild.h"

#if RNBOX_ASYNC_STORAGE
#import "Storage.h"
#import <rnasyncstorage/rnasyncstorage.h>

@interface RBStorageModule : NSObject <NativeAsyncStorageModuleSpec>
- (instancetype)initWithStorage:(RBStorage *)storage;
@end
#endif
