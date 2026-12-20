#import "Storage.h"

static BOOL validKey(id key) {
  return [key isKindOfClass:NSString.class] && [key length] > 0;
}

static NSDictionary *failure(NSString *message) {
  return @{@"message": message};
}

static NSDictionary *object(NSString *json) {
  NSData *bytes = [json dataUsingEncoding:NSUTF8StringEncoding];
  id value = bytes ? [NSJSONSerialization JSONObjectWithData:bytes options:0 error:nil] : nil;
  return [value isKindOfClass:NSDictionary.class] ? value : nil;
}

static NSDictionary *merge(NSDictionary *old, NSDictionary *patch) {
  NSMutableDictionary *result = [old mutableCopy];
  for (NSString *key in patch) {
    id a = old[key], b = patch[key];
    result[key] = [a isKindOfClass:NSDictionary.class] && [b isKindOfClass:NSDictionary.class] ? merge(a, b) : b;
  }
  return result;
}

@implementation RBStorage {
  NSMutableDictionary<NSString *, NSString *> *_values;
  NSObject *_version;
  NSObject *_baseVersion;
}

- (instancetype)init {
  if ((self = [super init])) {
    _values = [NSMutableDictionary new];
    _version = [NSObject new];
  }
  return self;
}

- (RBStorage *)snapshot {
  @synchronized (self) {
    if (!_values) return nil;
    RBStorage *candidate = [RBStorage new];
    candidate->_values = [_values mutableCopy];
    candidate->_baseVersion = _version;
    return candidate;
  }
}

// The comparison and revocation share the same critical section as writes.
// A queued write either wins before the comparison or finds a closed store.
- (BOOL)retireForSnapshot:(RBStorage *)candidate {
  @synchronized (self) {
    if (!candidate || !_values || _version != candidate->_baseVersion) return NO;
    _values = nil;
    return YES;
  }
}

- (void)close {
  @synchronized (self) {
    _values = nil;
  }
}

- (NSArray *)multiGet:(NSArray *)keys {
  @synchronized (self) {
    if (!_values) return @[@[failure(@"Session closed")], NSNull.null];
    if (![keys isKindOfClass:NSArray.class]) return @[@[failure(@"Expected keys")], NSNull.null];
    NSMutableArray *pairs = [NSMutableArray new];
    for (id key in keys) {
      if (!validKey(key)) return @[@[failure(@"Invalid key")], NSNull.null];
      [pairs addObject:@[key, _values[key] ?: NSNull.null]];
    }
    return @[NSNull.null, pairs];
  }
}

- (NSArray *)write:(NSArray *)pairs merging:(BOOL)merging {
  @synchronized (self) {
    if (!_values) return @[@[failure(@"Session closed")]];
    if (![pairs isKindOfClass:NSArray.class]) return @[@[failure(@"Expected pairs")]];
    // Stage the batch, including repeated keys, before committing any change.
    NSMutableDictionary *updates = [NSMutableDictionary new];
    for (NSArray *pair in pairs) {
      if (![pair isKindOfClass:NSArray.class] || pair.count != 2 ||
          !validKey(pair[0]) || ![pair[1] isKindOfClass:NSString.class]) {
        return @[@[failure(@"Expected a nonempty string key and a string value")]];
      }
      NSString *key = pair[0], *value = pair[1];
      if (merging) {
        NSString *stored = updates[key] ?: _values[key];
        // AsyncStorage 2.2 stores the first string verbatim, even for merge.
        if (stored) {
          NSDictionary *old = object(stored);
          NSDictionary *patch = object(value);
          if (!old || !patch) return @[@[failure(@"Expected JSON objects for merge")]];
          NSData *data = [NSJSONSerialization dataWithJSONObject:merge(old, patch) options:0 error:nil];
          if (!data) return @[@[failure(@"Cannot encode merged object")]];
          value = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
        }
      }
      updates[key] = [value copy];
    }
    [_values addEntriesFromDictionary:updates];
    if (updates.count) _version = [NSObject new];
    return @[NSNull.null];
  }
}

- (NSArray *)multiSet:(NSArray *)pairs { return [self write:pairs merging:NO]; }
- (NSArray *)multiMerge:(NSArray *)pairs { return [self write:pairs merging:YES]; }

- (NSArray *)multiRemove:(NSArray *)keys {
  @synchronized (self) {
    if (!_values) return @[@[failure(@"Session closed")]];
    if (![keys isKindOfClass:NSArray.class]) return @[@[failure(@"Expected keys")]];
    for (id key in keys) if (!validKey(key)) return @[@[failure(@"Invalid key")]];
    [_values removeObjectsForKeys:keys];
    if (keys.count) _version = [NSObject new];
    return @[NSNull.null];
  }
}

- (NSArray *)getAllKeys {
  @synchronized (self) {
    if (!_values) return @[failure(@"Session closed"), NSNull.null];
    return @[NSNull.null, _values.allKeys];
  }
}

- (NSArray *)clear {
  @synchronized (self) {
    if (!_values) return @[failure(@"Session closed")];
    [_values removeAllObjects];
    _version = [NSObject new];
    return @[NSNull.null];
  }
}

@end
