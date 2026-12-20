#import "DevToolsModule.h"

namespace {
using namespace facebook;
using namespace facebook::react;

// Equivalent to void methods in a codegen spec. The app being
// inspected does not need to include this module in its own codegen.
class Bridge final : public ObjCTurboModule {
 public:
  Bridge(const InitParams &params, RBDiagnostics *diagnostics) : ObjCTurboModule(params), diagnostics_(diagnostics) {
    // Check length before conversion and admission before dispatching to main.
    // This method is independent of ready/reply, including during early load.
    methodMap_["diagnostic"] = {1, [](jsi::Runtime &rt, TurboModule &module, const jsi::Value *args, size_t count) {
      if (count != 1 || !args[0].isString()) return jsi::Value::undefined();
      auto value = args[0].getString(rt);
      if (value.length(rt) > 4096) return jsi::Value::undefined();
      auto bytes = value.utf8(rt);
      if (bytes.size() <= 4096) {
        [static_cast<Bridge &>(module).diagnostics_ receive:[NSData dataWithBytes:bytes.data() length:bytes.size()]];
      }
      return jsi::Value::undefined();
    }};
    methodMap_["ready"] = {0, [](jsi::Runtime &rt, TurboModule &module, const jsi::Value *args, size_t count) {
      return static_cast<Bridge &>(module).invokeObjCMethod(rt, VoidKind, "ready", @selector(ready), args, count);
    }};
    methodMap_["reply"] = {1, [](jsi::Runtime &rt, TurboModule &module, const jsi::Value *args, size_t count) {
      if (count != 1 || !args[0].isString()) return jsi::Value::undefined();
      return static_cast<Bridge &>(module).invokeObjCMethod(rt, VoidKind, "reply", @selector(reply:), args, count);
    }};
  }

 private:
  RBDiagnostics *diagnostics_;
};
}

@implementation RBDevToolsModule {
  RBDevTools *_channel;
  RBDiagnostics *_diagnostics;
}
// RN decorates modules from the same instance with the same weak JS invoker.
@synthesize callableJSModules = _callableJSModules;

+ (NSString *)moduleName { return @"RNBoxDevToolsBridge"; }
+ (BOOL)requiresMainQueueSetup { return NO; }
- (dispatch_queue_t)methodQueue { return dispatch_get_main_queue(); }

- (instancetype)initWithChannel:(RBDevTools *)channel diagnostics:(RBDiagnostics *)diagnostics {
  if ((self = [super init])) {
    _channel = channel;
    _diagnostics = diagnostics;
  }
  return self;
}

- (void)ready { [_channel ready]; }
- (void)reply:(NSString *)json { [_channel receive:json]; }

- (std::shared_ptr<facebook::react::TurboModule>)getTurboModule:
    (const facebook::react::ObjCTurboModule::InitParams &)params {
  return std::make_shared<Bridge>(params, _diagnostics);
}
@end
