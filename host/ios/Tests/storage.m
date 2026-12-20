#import "../Storage.h"
#include <assert.h>

static id readKey(RBStorage *store, NSString *key) {
  NSArray *result = [store multiGet:@[key]];
  assert(result[0] == NSNull.null);
  return result[1][0][1];
}

static NSDictionary *jsonValue(RBStorage *store, NSString *key) {
  NSData *data = [readKey(store, key) dataUsingEncoding:NSUTF8StringEncoding];
  return [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
}

void checkStorage(void) {
  RBStorage *store = [RBStorage new];
  NSString *large = [@"Текст" stringByPaddingToLength:12000 withString:@"x" startingAtIndex:0];
  NSArray *pairs = @[@[@"a", @"old"], @[@"b", large], @[@"a", @""]];
  assert([store multiSet:pairs][0] == NSNull.null);
  NSArray *expected = @[@[@"a", @""], @[@"none", NSNull.null], @[@"b", large], @[@"a", @""]];
  assert(([[store multiGet:@[@"a", @"none", @"b", @"a"]][1] isEqual:expected]));
  assert(([[NSSet setWithArray:store.getAllKeys[1]] isEqual:[NSSet setWithArray:@[@"a", @"b"]]]));
  assert(([store multiRemove:@[@"a", @"a", @"none"]][0] == NSNull.null));
  assert(readKey(store, @"a") == NSNull.null && [readKey(store, @"b") isEqual:large]);

  for (id bad in @[@[], @[@"key"], @[@"", @"v"], @[@1, @"v"], @[@"key", NSNull.null], NSNull.null]) {
    NSArray *batch = @[@[@"b", @"overwrite"], bad];
    assert([store multiSet:batch][0] != NSNull.null && [readKey(store, @"b") isEqual:large]);
  }
  assert(([store multiRemove:@[@"b", NSNull.null]][0] != NSNull.null));
  assert([readKey(store, @"b") isEqual:large]);
  assert([store multiGet:@[@42]][0] != NSNull.null);
  assert(([store multiMerge:@[@[@"b", @"{}"]]][0] != NSNull.null));
  assert(([store multiMerge:@[@[@"key", @"[]"]]][0] == NSNull.null));
  assert([readKey(store, @"key") isEqual:@"[]"]);
  assert(([store multiMerge:@[@[@"key", @"{"]]][0] != NSNull.null));
  assert([readKey(store, @"key") isEqual:@"[]"]);
  assert(([store multiMerge:@[@[@"raw", @"{"]]][0] == NSNull.null));
  assert([readKey(store, @"raw") isEqual:@"{"]);
  RBStorage *empty = [RBStorage new];
  assert(![empty retireForSnapshot:nil]);
  assert(![empty retireForSnapshot:[RBStorage new].snapshot]);
  [empty close];
  assert(!empty.snapshot);
  pairs = @[@[@"obj", @"{\"deep\":{\"a\":1,\"b\":[1,2]}}"],
            @[@"obj", @"{\"deep\":{\"b\":[3],\"c\":null}}"]];
  assert([store multiMerge:pairs][0] == NSNull.null);
  NSDictionary *merged = @{@"deep": @{@"a": @1, @"b": @[@3], @"c": NSNull.null}};
  assert([jsonValue(store, @"obj") isEqual:merged]);

  dispatch_apply(64, dispatch_get_global_queue(QOS_CLASS_DEFAULT, 0), ^(size_t i) {
    NSString *value = @(i).stringValue;
    NSString *patch = [NSString stringWithFormat:@"{\"%@\":true}", value];
    assert(([store multiMerge:@[@[@"parallel", patch]]][0] == NSNull.null));
    assert(([store multiSet:@[@[@"left", value], @[@"right", value]]][0] == NSNull.null));
    NSArray *rows = [store multiGet:@[@"left", @"right"]][1];
    assert([rows[0][1] isEqual:rows[1][1]]);
  });
  assert(jsonValue(store, @"parallel").count == 64);

  // No interleaving can acknowledge a write to the old store and also
  // allow the stale snapshot to become the new generation.
  RBStorage *old = [RBStorage new];
  RBStorage *candidate = old.snapshot;
  __block BOOL committed = NO, wrote = NO;
  dispatch_apply(2, dispatch_get_global_queue(QOS_CLASS_DEFAULT, 0), ^(size_t i) {
    if (i) committed = [old retireForSnapshot:candidate];
    else wrote = [old multiSet:pairs][0] == NSNull.null;
  });
  assert(committed != wrote);
  if (wrote) assert(([jsonValue(old, @"obj") isEqual:@{@"deep": @{@"b": @[@3], @"c": NSNull.null}}]));

  assert(store.clear[0] == NSNull.null && [store.getAllKeys[1] count] == 0);
  [store close];
  assert(store.clear[0] != NSNull.null && store.getAllKeys[0] != NSNull.null);
  assert([store multiGet:@[]][0] != NSNull.null && [store multiSet:pairs][0] != NSNull.null);
  assert([store multiRemove:@[]][0] != NSNull.null && [store multiMerge:pairs][0] != NSNull.null);
}
