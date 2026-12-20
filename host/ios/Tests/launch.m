#import "../Launch.h"
#import <assert.h>

void checkLaunch(void) {
  NSString *dir = NSTemporaryDirectory();
  NSString *name = [NSString stringWithFormat:@"rnbox-%@.once", NSUUID.UUID.UUIDString];
  NSString *path = [dir stringByAppendingPathComponent:name];
  NSString *url = [@"rnbox://connect?port=8712&token=" stringByAppendingString:
      [@"" stringByPaddingToLength:64 withString:@"b" startingAtIndex:0]];
  NSFileManager *files = NSFileManager.defaultManager;
  RBLaunch *(^launch)(void) = ^{
    return [[RBLaunch alloc] initWithArguments:@[@"App", name] directory:dir];
  };
  assert(!launch().automated);
  for (NSString *input in @[@"invalid", url]) {
    BOOL stale = [input isEqual:url];
    // Consume invalid requests, including expired but otherwise valid links.
    assert([files createFileAtPath:path contents:[input dataUsingEncoding:NSUTF8StringEncoding]
        attributes:@{NSFilePosixPermissions: @0600}]);
    if (stale) assert([files setAttributes:@{NSFileModificationDate: [NSDate dateWithTimeIntervalSinceNow:-120]}
        ofItemAtPath:path error:nil]);
    assert(!launch().automated);
    assert(![files fileExistsAtPath:path]);
  }
  assert([files createFileAtPath:path contents:[url dataUsingEncoding:NSUTF8StringEncoding]
      attributes:@{NSFilePosixPermissions: @0600}]);
  RBLaunch *normal = [[RBLaunch alloc] initWithArguments:@[@"App"] directory:dir];
  assert(!normal.automated && [files fileExistsAtPath:path]);
  RBLaunch *owner = launch();
  assert(owner.automated && ![files fileExistsAtPath:path]);
  assert([owner claim] && [[owner takeLink] isEqual:url]);
  assert(owner.automated && ![owner claim] && ![owner takeLink]);
  assert(!launch().automated && !normal.automated);
}
