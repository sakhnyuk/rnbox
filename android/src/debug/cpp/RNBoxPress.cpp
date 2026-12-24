#include <react/fabric/EventEmitterWrapper.h>
#include <react/renderer/core/DynamicEventPayload.h>
#include <react/timing/primitives.h>
#include <chrono>
#include <optional>

namespace {
using namespace facebook;
using namespace facebook::react;

constexpr jsi::UUID key(0x3d0ec2cc, 0xb8ba, 0x4c66, 0x8645, 0xbb6c5f369ac1);
struct Binding {
  std::string epoch;
  std::optional<jsi::Function> callback;
  bool installing = true;
  bool invalid = false;
};
std::shared_ptr<Binding> binding(jsi::Runtime& rt) {
  return std::static_pointer_cast<Binding>(rt.getRuntimeData(key));
}

// Only the runtime owns JS values. A queued Fabric payload holds a Java
// eligibility check with weak references to the scope and no JS pointer.
struct Ticket {
  jni::global_ref<jobject> check;
  jmethodID consume;
  std::string epoch;
  std::string nonce;
};

class PressPayload final : public DynamicEventPayload {
  std::shared_ptr<Ticket> ticket_;
 public:
  explicit PressPayload(std::shared_ptr<Ticket> ticket)
      : DynamicEventPayload(folly::dynamic::object()), ticket_(std::move(ticket)) {}
  void setData(folly::dynamic&& data) { payload_ = std::move(data); }
  jsi::Value asJSIValue(jsi::Runtime& rt) const override {
    auto value = DynamicEventPayload::asJSIValue(rt);
    try {
      auto b = binding(rt);
      if (b && !b->invalid && b->callback && b->epoch == ticket_->epoch && value.isObject()) {
        auto env = jni::Environment::current();
        auto accepted = env->CallBooleanMethod(ticket_->check.get(), ticket_->consume);
        if (env->ExceptionCheck()) env->ExceptionClear();
        else if (accepted) b->callback->call(rt, value, jsi::String::createFromUtf8(rt, ticket_->nonce));
      }
    } catch (...) {}
    return value;
  }
};
} // namespace

extern "C" JNIEXPORT jint JNICALL Java_dev_rnbox_embedded_RNBoxPress_abi(JNIEnv*, jclass) {
  return 1;
}

extern "C" JNIEXPORT jboolean JNICALL Java_dev_rnbox_embedded_RNBoxPress_binding(
    JNIEnv*, jclass, jlong address, jstring epoch, jboolean install) {
  using namespace facebook;
  if (!address) return JNI_FALSE;
  try {
    auto& rt = *reinterpret_cast<jsi::Runtime*>(address);
    auto id = jni::wrap_alias(epoch)->toStdString();
    auto old = binding(rt);
    if (!install) {
      if (old && old->epoch == id) rt.setRuntimeData(key, nullptr);
      return JNI_TRUE;
    }
    if (old) return JNI_FALSE;
    auto b = std::make_shared<Binding>();
    b->epoch = std::move(id);
    auto installer = jsi::Function::createFromHostFunction(
        rt, jsi::PropNameID::forAscii(rt, "install"), 1,
        [weak = std::weak_ptr<Binding>(b)](jsi::Runtime& runtime, const jsi::Value&,
                                         const jsi::Value* args, size_t count) {
          if (auto state = weak.lock()) {
            if (!state->installing || state->callback || count != 1 || !args[0].isObject())
              state->invalid = true;
            else state->callback.emplace(args[0].asObject(runtime).asFunction(runtime));
          }
          return jsi::Value::undefined();
        });
    auto api = rt.global().getPropertyAsObject(rt, "__RNBoxDevTools");
    auto result = api.getPropertyAsFunction(rt, "bindTrace").call(rt, std::move(installer));
    b->installing = false;
    if (!result.isBool() || !result.getBool() || !b->callback || b->invalid) return JNI_FALSE;
    rt.setRuntimeData(key, b);
    return JNI_TRUE;
  } catch (...) { return JNI_FALSE; }
}

extern "C" JNIEXPORT jint JNICALL Java_dev_rnbox_embedded_RNBoxPress_emit(
    JNIEnv* env, jclass, jobject wrapper, jobject map, jint category, jlong millis,
    jobject check, jstring epoch, jstring nonce) {
  using namespace facebook;
  using namespace facebook::react;
  if (!wrapper || !map || !check) return 0;
  bool transferred = false;
  try {
    auto* emitter = jni::wrap_alias(reinterpret_cast<EventEmitterWrapper::javaobject>(wrapper))->cthis();
    auto* nativeMap = jni::wrap_alias(reinterpret_cast<NativeMap::javaobject>(map))->cthis();
    if (!emitter || !emitter->eventEmitter || !nativeMap || nativeMap->isConsumed) return JNI_FALSE;
    auto consume = env->GetMethodID(env->GetObjectClass(check), "consume", "()Z");
    if (!consume) { env->ExceptionClear(); return JNI_FALSE; }
    auto ticket = std::make_shared<Ticket>(Ticket{jni::make_global(jni::wrap_alias(check)), consume,
        jni::wrap_alias(epoch)->toStdString(), jni::wrap_alias(nonce)->toStdString()});
    auto timestamp = HighResTimeStamp::fromChronoSteadyClockTimePoint(
        std::chrono::steady_clock::time_point(std::chrono::milliseconds(millis)));
    // Finish optional allocations before consuming the original map.
    auto marked = std::make_shared<PressPayload>(std::move(ticket));
    transferred = true;
    auto data = nativeMap->consume();
    const bool eligible = data.isObject() && data.empty();
    SharedEventPayload payload;
    if (eligible) {
      marked->setData(std::move(data));
      payload = std::move(marked);
    } else {
      payload = DynamicEventPayload::create(std::move(data));
    }
    emitter->eventEmitter->dispatchEvent("topClick", std::move(payload),
        static_cast<RawEvent::Category>(category), timestamp);
    return eligible ? 2 : 1;
  } catch (...) {
    if (!transferred) {
      if (env->ExceptionCheck()) env->ExceptionClear();
      return JNI_FALSE;
    }
    if (!env->ExceptionCheck())
      env->ThrowNew(env->FindClass("java/lang/RuntimeException"), "Event dispatch failed");
    return JNI_TRUE;
  }
}
