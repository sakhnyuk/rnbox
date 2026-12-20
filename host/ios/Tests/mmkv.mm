#import <Foundation/Foundation.h>
#include "MMKVValueChangedListenerRegistry.hpp"
#include <cassert>
#include <memory>

using Registry = margelo::nitro::mmkv::MMKVValueChangedListenerRegistry;

// Only one native subscriber, on one thread. No JS runtime or Nitro dispatcher.
static void checkListener(const std::string &id, const std::string &sameID) {
  int calls = 0;
  auto owner = std::make_shared<int>(1);
  std::weak_ptr<int> retained = owner;
  auto token = Registry::addListener(id, [owner, &calls](const std::string &key) {
    assert(key == "key");
    calls += *owner;
  });
  owner.reset();
  assert(!retained.expired());
  Registry::notifyOnValueChanged(sameID, "key");
  assert(calls == 1);
  Registry::removeListener(id, token);
  assert(retained.expired());
  Registry::notifyOnValueChanged(id, "key");
  assert(calls == 1);
}

int main(int argc, const char **argv) {
  @autoreleasepool {
    assert(argc == 3);
    std::string root = argv[1];
    std::string custom = root + "/custom";
    MMKV::initializeMMKV(root + "/base", MMKVLogNone);
    auto *standard = MMKV::defaultMMKV();
    assert(standard && standard == MMKV::mmkvWithID(DEFAULT_MMAP_ID, MMKVConfig{}));
    auto *other = MMKV::mmkvWithID("probe", MMKVConfig{.rootPath = &custom});
    assert(other);
    bool writing = std::string(argv[2]) == "write";
    if (writing) {
      assert(other->set(3, "key"));
      assert(MMKV::checkExist("probe", &custom) && !MMKV::checkExist("probe"));
    }
    auto *a = MMKV::mmkvWithID("probe", MMKVConfig{});
    auto *b = MMKV::mmkvWithID("probe", MMKVConfig{});
    assert(a && a == b && a != other && a != standard);
    assert(a->mmapID() == other->mmapID());
    if (writing) {
      assert(!a->containsKey("key") && standard->set(4, "key"));
      assert(a->set(1, "key") && b->getInt32("key") == 1);
      assert(b->set(2, "key") && a->getInt32("key") == 2);
      assert(other->getInt32("key") == 3 && standard->getInt32("key") == 4);
      checkListener(a->mmapID(), other->mmapID());
    } else {
      assert(a->getInt32("key") == 2 && other->getInt32("key") == 3 && standard->getInt32("key") == 4);
      assert(b->removeValueForKey("key"));
      assert(!a->containsKey("key") && other->getInt32("key") == 3);
    }
    MMKV::onExit();
  }
}
