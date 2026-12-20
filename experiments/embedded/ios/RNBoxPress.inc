// RN owns JS values through the runtime's long-lived object collection.
// The UI and watchdog threads hold only a weak reference to that wrapper.
namespace rnbjs = facebook::jsi;
using TraceCallback = facebook::react::CallbackWrapper;

// dispatchEvent can return without queuing anything. A positive receipt
// requires the original factory to actually run on the selected JS runtime.
static void finishReceipt(RNBoxTrace *s, BOOL confirmed) {
  RCTPromiseResolveBlock resolve = s->receipt;
  s->receipt = nil;
  if (resolve) dispatch_async(dispatch_get_main_queue(), ^{
    resolve(signals(@"unknown", confirmed ? @"yes" : @"unknown"));
  });
}

static void discardTicket(RNBoxTrace *s) {
  finishReceipt(s, NO);
  s->ticket = nil;
  s->armedRoot = nil;
}

static void clearPress(RNBoxTrace *s) {
  discardTicket(s);
  s->nonces = nil;
  auto weak = s->callback;
  s->callback.reset();
  if (weak.expired()) return;
  if (NSThread.currentThread == s->thread) {
    if (auto cb = weak.lock()) cb->destroy();
  } else if (auto invoker = [s->bridge.callInvoker callInvoker]) {
    invoker->invokeAsync([weak](rnbjs::Runtime &rt) {
      if (auto cb = weak.lock(); cb && &cb->runtime() == &rt) cb->destroy();
    });
  }
}

static BOOL bindPress(RNBoxTrace *s) {
  // A saved installer becomes inert when the synchronous rendezvous ends.
  struct Install {
    bool called = false, invalid = false;
    std::optional<rnbjs::Function> fn;
  };
  auto slot = std::make_shared<Install>();
  std::weak_ptr<Install> weak = slot;
  try {
    auto &rt = *s->runtime;
    auto api = rt.global().getPropertyAsObject(rt, "__RNBoxDevTools");
    auto bind = api.getPropertyAsFunction(rt, "bindTrace");
    auto install = rnbjs::Function::createFromHostFunction(rt, rnbjs::PropNameID::forAscii(rt, "install"), 1,
      [weak](rnbjs::Runtime &js, const rnbjs::Value &, const rnbjs::Value *args, size_t count) {
        if (auto p = weak.lock()) {
          if (p->called || count != 1 || !args[0].isObject() || !args[0].asObject(js).isFunction(js))
            p->invalid = true;
          else p->fn.emplace(args[0].asObject(js).asFunction(js));
          p->called = true;
        }
        return rnbjs::Value::undefined();
      });
    auto accepted = bind.callWithThis(rt, api, install);
    if (!accepted.isBool() || !accepted.getBool() || !slot->fn || slot->invalid) return NO;
    auto invoker = [s->bridge.callInvoker callInvoker];
    if (!invoker) return NO;
    s->callback = TraceCallback::createWeak(std::move(*slot->fn), rt, invoker);
    return !s->callback.expired();
  } catch (...) { return NO; }
}

static BOOL armPress(RNBoxTrace *s, NSDictionary *v) {
  NSString *root = s.surface;
  NSString *nonce = v[@"nonce"];
  if (!root || v.count != 5 || !traceUUID(nonce) || !traceNumber(v[@"remainingMs"], 1, 120000) ||
      [nonce isEqual:s->key[@"captureId"]] || [nonce isEqual:s->key[@"epoch"]] ||
      s->callback.expired() || s->nonces.count >= 4096 || [s->nonces containsObject:nonce]) return NO;
  discardTicket(s);
  [s->nonces addObject:nonce];
  s->armedRoot = root;
  s->ticketUntil = MIN(s->until, traceNow() + [v[@"remainingMs"] doubleValue]);
  s->ticket = v;
  s->consumed = s->materialized = s->registered = NO;
  return YES;
}

static BOOL ticketLive(RNBoxTrace *s, NSDictionary *ticket) {
  return [s active] && s->correlation && s->ticket == ticket && ticket && traceNow() < s->ticketUntil &&
         [s->armedRoot isEqual:s.surface] && !s->callback.expired();
}

static NSDictionary *consumePress(RNBoxTrace *s, NSString *text) {
  NSDictionary *value = traceInput(text);
  @synchronized (s) {
    if (!s || !ticketLive(s, s->ticket) || s->consumed ||
        !traceNumber(value[@"remainingMs"], 1, 120000) || !sameTrace(s->key, value) ||
        ![s->ticket isEqual:value]) return nil;
    s->consumed = YES;
    return s->ticket;
  }
}

static BOOL dispatchTicket(RNBoxTrace *s, NSDictionary *proof, NSString *root,
                           const facebook::react::EventEmitter &emitter, NSInteger tag,
                           RCTPromiseResolveBlock resolve) {
  {
    std::lock_guard lock(facebook::react::EventEmitter::DispatchMutex());
    auto target = emitter.getEventTarget();
    if (!target || target->getTag() != tag) return NO;
  }
  __weak RNBoxTrace *weak = s;
  __weak NSDictionary *reservation = proof;
  @synchronized (s) {
    if (!s || !ticketLive(s, proof) || !s->consumed || ![root isEqual:s->armedRoot]) return NO;
  }
  auto base = facebook::react::EventEmitter::defaultPayloadFactory();
  auto factory = [weak, reservation, base = std::move(base)](rnbjs::Runtime &rt) {
    auto payload = base(rt);
    try {
      RNBoxTrace *state = weak;
      NSDictionary *ticket = reservation;
      std::shared_ptr<TraceCallback> cb;
      @synchronized (state) {
        if (!state || !ticketLive(state, ticket) || state->runtime != &rt ||
            NSThread.currentThread != state->thread || !state->consumed || state->materialized) return payload;
        state->materialized = YES;
        cb = state->callback.lock();
      }
      if (cb && &cb->runtime() == &rt && payload.isObject() &&
          payload.asObject(rt).getPropertyNames(rt).size(rt) == 0) {
        cb->callback().call(rt, payload, rnbjs::String::createFromUtf8(rt, [ticket[@"nonce"] UTF8String]));
        @synchronized (state) {
          if (ticketLive(state, ticket)) {
            state->registered = YES;
            finishReceipt(state, YES);
          }
        }
      }
    } catch (...) { /* Fabric always receives the original value. */ }
    return payload;
  };
  emitter.dispatchEvent("click", factory, facebook::react::RawEvent::Category::Discrete);
  @synchronized (s) {
    if (!ticketLive(s, reservation)) {
      resolve(signals(@"unknown", @"unknown"));
    } else {
      s->receipt = resolve;
      if (s->registered) finishReceipt(s, YES);
    }
  }
  return YES;
}
