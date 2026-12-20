#import "StorageModule.h"

#if RNBOX_ASYNC_STORAGE
// RNCAsyncStorage's init migrates shared files before a delegate can be
// installed. Implement its generated interface without initializing it.
@implementation RBStorageModule {
  RBStorage *_storage;
  dispatch_queue_t _queue;
}

+ (NSString *)moduleName { return @"RNCAsyncStorage"; }
+ (BOOL)requiresMainQueueSetup { return NO; }

- (instancetype)initWithStorage:(RBStorage *)storage {
  if ((self = [super init])) {
    _storage = storage;
    _queue = dispatch_queue_create("local.rnbox.storage", DISPATCH_QUEUE_SERIAL);
  }
  return self;
}

- (dispatch_queue_t)methodQueue { return _queue; }

- (void)multiGet:(NSArray *)keys callback:(RCTResponseSenderBlock)callback {
  callback([_storage multiGet:keys]);
}
- (void)multiSet:(NSArray *)pairs callback:(RCTResponseSenderBlock)callback {
  callback([_storage multiSet:pairs]);
}
- (void)multiMerge:(NSArray *)pairs callback:(RCTResponseSenderBlock)callback {
  callback([_storage multiMerge:pairs]);
}
- (void)multiRemove:(NSArray *)keys callback:(RCTResponseSenderBlock)callback {
  callback([_storage multiRemove:keys]);
}
- (void)getAllKeys:(RCTResponseSenderBlock)callback {
  callback([_storage getAllKeys]);
}
- (void)clear:(RCTResponseSenderBlock)callback {
  callback([_storage clear]);
}

- (std::shared_ptr<facebook::react::TurboModule>)getTurboModule:
    (const facebook::react::ObjCTurboModule::InitParams &)params {
  return std::make_shared<facebook::react::NativeAsyncStorageModuleSpecJSI>(params);
}

@end
#endif
