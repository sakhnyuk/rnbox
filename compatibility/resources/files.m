RCT_EXPORT_METHOD(labFile:(NSString *)action
                  value:(NSString *)value
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
  NSFileManager *fm = NSFileManager.defaultManager;
  NSURL *base = [fm URLsForDirectory:NSDocumentDirectory inDomains:NSUserDomainMask].firstObject;
  NSURL *dir = [base URLByAppendingPathComponent:@"rnbox-lab-LAB_NONCE" isDirectory:YES];
  NSURL *file = [dir URLByAppendingPathComponent:@"probe"];
  NSError *error = nil;
  if ([action isEqualToString:@"write"]) {
    if ([fm createDirectoryAtURL:dir withIntermediateDirectories:YES attributes:nil error:&error]) {
      [value writeToURL:file atomically:YES encoding:NSUTF8StringEncoding error:&error];
    }
  } else if ([action isEqualToString:@"clear"]) {
    if ([fm fileExistsAtPath:file.path]) [fm removeItemAtURL:file error:&error];
    if (!error && [fm fileExistsAtPath:dir.path] &&
        [fm contentsOfDirectoryAtPath:dir.path error:&error].count == 0 && !error) {
      [fm removeItemAtURL:dir error:&error];
    }
  } else if (![action isEqualToString:@"read"]) {
    reject(@"LAB_FILE", @"Unknown file operation", nil);
    return;
  }
  NSString *result = nil;
  if (!error && [fm fileExistsAtPath:file.path]) {
    result = [NSString stringWithContentsOfURL:file encoding:NSUTF8StringEncoding error:&error];
  }
  if (error) reject(@"LAB_FILE", @"File probe failed", nil);
  else resolve(result);
}
