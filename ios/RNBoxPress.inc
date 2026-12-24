#include <optional>
#include <atomic>

namespace rnbjs = facebook::jsi;

// No JSI value escapes the Fabric factory. A retained install function becomes
// inert when bindTrace returns. A receipt alone does not imply handler delivery.
@interface RNBoxReceipt : NSObject {
  std::atomic<bool> _live;
}
- (void)invalidate;
@end
@implementation RNBoxReceipt
- (void)invalidate { _live = false; }
- (BOOL)dispatch:(const facebook::react::EventEmitter &)emitter tag:(NSInteger)tag
          ticket:(NSDictionary *)ticket deadline:(double)deadline finish:(void (^)(BOOL))finish {
  {
    std::lock_guard lock(facebook::react::EventEmitter::DispatchMutex());
    auto target = emitter.getEventTarget();
    if (!target || target->getTag() != tag) return NO;
  }
  _live = true;
  auto base = facebook::react::EventEmitter::defaultPayloadFactory();
  auto factory = [self, base = std::move(base), ticket, deadline, finish](rnbjs::Runtime &rt) {
    auto payload = base(rt);
    if (!self->_live.exchange(false) || nowMs() >= deadline) return payload;
    BOOL confirmed = NO;
    try {
      struct Install {
        rnbjs::Runtime *runtime;
        bool called = false, invalid = false;
        std::optional<rnbjs::Function> fn;
      };
      auto slot = std::make_shared<Install>();
      slot->runtime = &rt;
      std::weak_ptr<Install> weak = slot;
      auto api = rt.global().getPropertyAsObject(rt,"__RNBoxDevTools");
      auto bind = api.getPropertyAsFunction(rt,"bindTrace");
      auto install = rnbjs::Function::createFromHostFunction(rt,rnbjs::PropNameID::forAscii(rt,"install"),1,
        [weak](rnbjs::Runtime &js,const rnbjs::Value &,const rnbjs::Value *args,size_t count) {
          if (auto p = weak.lock()) {
            if (p->called || p->runtime != &js || count != 1 || !args[0].isObject() || !args[0].asObject(js).isFunction(js))
              p->invalid = true;
            else p->fn.emplace(args[0].asObject(js).asFunction(js));
            p->called = true;
          }
          return rnbjs::Value::undefined();
        });
      auto ok = bind.callWithThis(rt,api,install);
      if (ok.isBool() && ok.getBool() && slot->fn && !slot->invalid && nowMs() < deadline &&
          payload.isObject() && !payload.asObject(rt).getPropertyNames(rt).size(rt)) {
        auto fn = std::move(*slot->fn);
        slot.reset();
        fn.call(rt,payload,rnbjs::String::createFromUtf8(rt,[ticket[@"nonce"] UTF8String]));
        confirmed = YES;
      }
    } catch (...) { /* Preserve the original Fabric event. */ }
    dispatch_async(dispatch_get_main_queue(),^{ finish(confirmed); });
    return payload;
  };
  if (nowMs() >= deadline) return NO;
  emitter.dispatchEvent("click",factory,facebook::react::RawEvent::Category::Discrete);
  return YES;
}
@end
