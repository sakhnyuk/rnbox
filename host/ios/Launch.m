#import "Launch.h"
#import "Protocol.h"
#import <fcntl.h>
#import <sys/stat.h>
#import <unistd.h>

static NSString *consume(NSArray<NSString *> *arguments, NSString *directory) {
  NSString *name = arguments.lastObject;
  if (!name || ![name hasPrefix:@"rnbox-"] || ![name hasSuffix:@".once"] || name.length != 47) return nil;
  NSUUID *uuid = [[NSUUID alloc] initWithUUIDString:[name substringWithRange:NSMakeRange(6, 36)]];
  if (!uuid) return nil;
  NSString *path = [directory stringByAppendingPathComponent:name];
  int fd = open(path.fileSystemRepresentation, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
  if (fd < 0) return nil;
  struct stat st;
  char buffer[256];
  NSString *link = nil;
  if (fstat(fd, &st) == 0 && S_ISREG(st.st_mode) && st.st_uid == getuid() &&
      st.st_nlink == 1 && (st.st_mode & 0777) == 0600 && unlink(path.fileSystemRepresentation) == 0 &&
      st.st_size > 0 && st.st_size < sizeof buffer && fabs(difftime(time(NULL), st.st_mtime)) <= 60 &&
      read(fd, buffer, sizeof buffer) == st.st_size) {
    link = [[NSString alloc] initWithBytes:buffer length:st.st_size encoding:NSUTF8StringEncoding];
  }
  close(fd);
  return RBConnectionRequest(link) ? link : nil;
}

@implementation RBLaunch {
  NSString *_link;
  BOOL _claimed;
}

- (instancetype)initWithArguments:(NSArray<NSString *> *)arguments directory:(NSString *)directory {
  if ((self = [super init])) {
    _link = consume(arguments, directory);
    _automated = _link != nil;
  }
  return self;
}

- (BOOL)claim {
  if (_claimed) return NO;
  _claimed = YES;
  return YES;
}

- (NSString *)takeLink {
  NSString *link = _link;
  _link = nil;
  return link;
}
@end
