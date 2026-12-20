#import <Foundation/Foundation.h>

// One instance per runtime. The registry alone owns reset and retirement.
// Operations return the argument list for the AsyncStorage 2.2 callback.
@interface RBStorage : NSObject
- (RBStorage *)snapshot;
- (BOOL)retireForSnapshot:(RBStorage *)candidate;
- (void)close;

- (NSArray *)multiGet:(NSArray *)keys;
- (NSArray *)multiSet:(NSArray *)pairs;
- (NSArray *)multiMerge:(NSArray *)pairs;
- (NSArray *)multiRemove:(NSArray *)keys;
- (NSArray *)getAllKeys;
- (NSArray *)clear;
@end
