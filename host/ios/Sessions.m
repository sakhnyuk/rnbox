#import "Sessions.h"
#import "Diagnostics.h"
#import <CommonCrypto/CommonDigest.h>

@implementation RBNode
- (BOOL)matches:(RBNode *)other {
  return self.view == other.view && self.tag == other.tag && self.depth == other.depth &&
      self.fabricView == other.fabricView && self.fabricTag == other.fabricTag &&
      (self.operation == other.operation || [self.operation isEqual:other.operation]) &&
      [self.fields isEqual:other.fields];
}
@end

@interface RBSession : NSObject
@property(nonatomic, strong) id<RBSessionRuntime> runtime;
@property(nonatomic, strong) RBStorage *storage;
@property(nonatomic, strong) NSDictionary *deferred;
@property(nonatomic) long long revision;
@property(nonatomic) BOOL acting;
@property(nonatomic, strong) NSMutableSet<NSString *> *completedCaptures;
@property(nonatomic) BOOL hiddenSnapshot;
@property(nonatomic, strong) NSNumber *mountedRevision;
@property(nonatomic, strong) NSNumber *commit;
@property(nonatomic, copy) NSArray<RBNode *> *snapshot;
@end

@implementation RBSession
- (void)stop {
  self.runtime.diagnostic = nil;
  [self.runtime.devTools close];
  [self.storage close];
  [self.runtime stop];
}
@end

@interface RBCapture : NSObject
@property(nonatomic, strong) RBCommand *command;
@property(nonatomic, strong) RBSession *session;
@property(nonatomic, strong) dispatch_source_t timer;
@property(nonatomic, strong) id target;
@property(nonatomic, strong) NSNumber *commit;
@property(nonatomic, strong) NSDictionary *result;
@end
@implementation RBCapture
@end

@implementation RBSessions {
  RBCapture *_capture;
  NSString *_run;
  RBMakeRuntime _make;
  void (^_reply)(NSDictionary *);
  NSMutableDictionary<NSString *, RBSession *> *_sessions;
  NSMutableDictionary<NSString *, NSNumber *> *_generations;
  NSMutableDictionary<NSString *, RBSession *> *_pending;
  NSMutableSet<NSString *> *_seen;
  NSString *_owner;
  NSHashTable<RBSession *> *_paused;
}

- (instancetype)initWithRun:(NSString *)run make:(RBMakeRuntime)make reply:(void (^)(NSDictionary *))reply {
  if ((self = [super init])) {
    _run = run;
    _make = [make copy];
    _reply = [reply copy];
    _sessions = [NSMutableDictionary new];
    _generations = [NSMutableDictionary new];
    _pending = [NSMutableDictionary new];
    _seen = [NSMutableSet new];
    _paused = [NSHashTable weakObjectsHashTable];
  }
  return self;
}

- (void)accept:(RBCommand *)command {
  if (!_reply) return;
  NSDictionary *r = command.request;
  NSString *key = r[@"sessionId"], *op = r[@"op"];
  RBSession *session = _sessions[key];
  long long generation = [_generations[key] longLongValue];
  BOOL create = [op isEqual:@"create"];
  if (![r[@"hostRunId"] isEqual:_run]) return _reply([command reject:@"STALE_SESSION" reason:@"Wrong host run"]);
  if ([_seen containsObject:r[@"requestId"]]) return _reply([command reject:@"DUPLICATE_REQUEST" reason:@"Request ID already used"]);
  [_seen addObject:r[@"requestId"]];
  if ((create ? session != nil : session == nil) || [r[@"generation"] longLongValue] != generation + create) {
    return _reply([command reject:@"STALE_SESSION" reason:@"Wrong generation"]);
  }
  if (NSProcessInfo.processInfo.systemUptime >= command.deadline) {
    return _reply([command reject:@"TIMEOUT" reason:@"Deadline exceeded"]);
  }
  if (_pending[key]) return _reply([command reject:@"SESSION_BUSY" reason:@"Lifecycle change pending"]);
  if ([op isEqual:@"cancelCapture"]) return [self cancel:command];
  BOOL capturing = [op isEqual:@"screenshot"] || [op isEqual:@"frame"];
  if (_capture && (capturing || [_owner isEqual:key] || [op isEqual:@"show"]))
    return _reply([command reject:@"SESSION_BUSY" reason:@"Window capture in progress"]);
  if (capturing) return [self capture:command session:session];
  if (create || [op isEqual:@"reset"]) {
    if (!command.bundleURL) return _reply([command reject:@"HOST_ERROR" reason:@"Invalid runtime descriptor"]);
    return [self begin:command];
  }

  NSMutableDictionary *reply = command.success;
  if ([op isEqual:@"inspect"]) {
    return [self inspect:command session:session];
  } else if ([op isEqual:@"press"] || [op isEqual:@"fill"]) {
    return [self act:command session:session];
  } else if ([@[@"react", @"profile", @"network", @"trace"] containsObject:op]) {
    return [self query:command session:session];
  } else if ([op isEqual:@"back"]) {
    return _reply([command reject:@"UNSUPPORTED" reason:@"No safe return target"]);
  } else if ([op isEqual:@"show"]) {
    if (_owner && ![_owner isEqual:key]) return _reply([command reject:@"WINDOW_BUSY" reason:@"Another session owns the window"]);
    _owner = key;
    [session.runtime show:YES];
  } else if ([op isEqual:@"hide"] || [op isEqual:@"destroy"]) {
    if ([_owner isEqual:key]) {
      if (r[@"temporary"] && (session.acting || !session.runtime.canYieldWindow))
        return _reply([command reject:@"WINDOW_BUSY" reason:@"Finish editing, modal or transition before switching"]);
      [session.runtime show:NO];
      _owner = nil;
    }
    if ([op isEqual:@"destroy"]) {
      [_sessions removeObjectForKey:key];
      [session stop];
    }
  } else {
    return _reply([command reject:@"UNSUPPORTED" reason:@"Operation unavailable"]);
  }
  _reply(reply);
}

static BOOL sameTree(NSArray<RBNode *> *a, NSArray<RBNode *> *b) {
  if (!a || !b || a.count != b.count) return NO;
  for (NSUInteger i = 0; i < a.count; i++) if (![a[i] matches:b[i]]) return NO;
  return YES;
}

static BOOL expired(RBCommand *command) {
  return NSProcessInfo.processInfo.systemUptime >= command.deadline;
}

// The channel discards outstanding callbacks on close. Still check identity
// here, before touching the registry or dispatching a deferred action.
- (BOOL)current:(RBCommand *)command session:(RBSession *)session {
  NSDictionary *r = command.request;
  NSString *key = r[@"sessionId"];
  return _reply && _sessions[key] == session && [_generations[key] isEqual:r[@"generation"]] &&
      [_run isEqual:r[@"hostRunId"]];
}

// All terminal paths detach the ticket and stop window access before replying.
// Deferred DevTools, encoder and display link callbacks hold only weak tickets.
- (void)finishCapture:(RBCapture *)ticket response:(NSDictionary *)response {
  if (!ticket || ticket != _capture) return;
  _capture = nil;
  dispatch_source_cancel(ticket.timer);
  [ticket.session.runtime cancelCapture];
  if (!ticket.session.completedCaptures) ticket.session.completedCaptures = [NSMutableSet set];
  [ticket.session.completedCaptures addObject:ticket.command.request[@"requestId"]];
  if (_reply && response) _reply(response);
}

- (void)cancel:(RBCommand *)command {
  NSDictionary *r = command.request, *active = _capture.command.request;
  RBSession *session = _sessions[r[@"sessionId"]];
  if (_capture.session == session && [active[@"requestId"] isEqual:r[@"captureId"]]) {
    [self finishCapture:_capture response:[_capture.command reject:@"CANCELLED" reason:@"Capture cancelled"]];
  } else if (![session.completedCaptures containsObject:r[@"captureId"]]) {
    return _reply([command reject:@"NOT_FOUND" reason:@"Unknown capture for this generation"]);
  }
  NSMutableDictionary *reply = command.success;
  reply[@"captureId"] = r[@"captureId"];
  _reply(reply);
}

static NSDictionary *staleCapture(RBCommand *command) {
  return [command reject:command.request[@"ref"] ? @"STALE_REF" : @"STALE_TREE"
                  reason:@"Surface changed. Inspect again after show"];
}

- (BOOL)checkCapture:(RBCapture *)ticket {
  if (!ticket || ticket != _capture) return NO;
  RBCommand *command = ticket.command;
  RBSession *session = ticket.session;
  NSDictionary *r = command.request;
  NSDictionary *failure = nil;
  if (expired(command)) failure = [command reject:@"TIMEOUT" reason:@"Frame deadline exceeded"];
  else if (![self current:command session:session] || ![_owner isEqual:r[@"sessionId"]])
    failure = [command reject:@"STALE_SESSION" reason:@"Capture lost ownership"];
  else if (r[@"revision"]) {
    NSArray<RBNode *> *current = session.runtime.nodes;
    if (![r[@"revision"] isEqual:@(session.revision)] || !session.snapshot ||
        ![session.mountedRevision isEqual:session.runtime.mountedRevision] || current.count != session.snapshot.count)
      failure = staleCapture(command);
    for (NSUInteger i = 0; !failure && i < current.count; i++) {
      RBNode *node = current[i], *old = session.snapshot[i];
      if ([node.fields[@"secure"] boolValue]) {
        failure = [command reject:@"UNSUPPORTED" reason:@"Protected input in session"];
        break;
      }
      // Only a hidden reference may cross our own alpha change. Preserve the
      // original snapshot for press/fill and compare every other field.
      if (r[@"ref"] && session.hiddenSnapshot && [old.fields[@"visibility"] isEqual:@"hidden"]) {
        NSMutableDictionary *fields = [node.fields mutableCopy];
        fields[@"visibility"] = @"hidden";
        node.fields = fields;
      }
      if (![old matches:node]) failure = staleCapture(command);
      if ([node.fields[@"elementId"] isEqual:r[@"ref"][@"elementId"]]) ticket.target = node.view;
    }
    if (!failure && r[@"ref"] && !ticket.target) failure = staleCapture(command);
  }
  if (failure) [self finishCapture:ticket response:failure];
  return !failure;
}

- (void)advanceCapture:(RBCapture *)ticket {
  if (![self checkCapture:ticket]) return;
  if (ticket.result) {
    if (!ticket.session.runtime.captureIsCurrent)
      return [self finishCapture:ticket response:staleCapture(ticket.command)];
    NSMutableDictionary *reply = ticket.command.success;
    [reply addEntriesFromDictionary:ticket.result];
    return [self finishCapture:ticket response:reply];
  }
  __weak RBSessions *registry = self;
  __weak RBCapture *pending = ticket;
  [ticket.session.runtime capture:ticket.command target:ticket.target validate:^BOOL{
    return [registry checkCapture:pending];
  } reply:^(NSDictionary *result, NSString *reason) {
    RBCapture *active = pending;
    RBSessions *current = registry;
    if (![current checkCapture:active]) return;
    if (!result) return [current finishCapture:active response:[active.command reject:@"UNSUPPORTED" reason:reason]];
    active.result = result;
    [current verifyCommit:active];
  }];
}

- (void)verifyCommit:(RBCapture *)ticket {
  RBDevTools *channel = ticket.session.runtime.devTools;
  if (!ticket.command.request[@"revision"] || (!channel.available && !ticket.commit))
    return [self advanceCapture:ticket];
  __weak RBSessions *registry = self;
  __weak RBCapture *pending = ticket;
  [channel request:@{@"op":@"owners", @"tags":@[]} deadline:ticket.command.deadline reply:^(NSDictionary *result, NSString *error) {
    RBCapture *active = pending;
    RBSessions *current = registry;
    if (!active || !current || current->_capture != active) return;
    if (error || (active.commit && ![active.commit isEqual:result[@"commitSeq"]]))
      return [current finishCapture:active response:expired(active.command) ?
          [active.command reject:@"TIMEOUT" reason:@"Commit check timed out"] : staleCapture(active.command)];
    active.commit = result[@"commitSeq"];
    [current advanceCapture:active];
  }];
}

- (void)capture:(RBCommand *)command session:(RBSession *)session {
  if (![_owner isEqual:command.request[@"sessionId"]])
    return _reply([command reject:@"WINDOW_BUSY" reason:@"Show this session before capture"]);
  if (session.acting) return _reply([command reject:@"SESSION_BUSY" reason:@"Action in progress"]);
  RBCapture *ticket = _capture = [RBCapture new];
  ticket.command = command;
  ticket.session = session;
  ticket.commit = session.commit;
  ticket.timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
  NSTimeInterval remaining = command.deadline - NSProcessInfo.processInfo.systemUptime;
  dispatch_source_set_timer(ticket.timer, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(remaining*NSEC_PER_SEC)),
                            DISPATCH_TIME_FOREVER, 0);
  __weak RBSessions *registry = self;
  __weak RBCapture *pending = ticket;
  dispatch_source_set_event_handler(ticket.timer, ^{
    RBCapture *active = pending;
    [registry finishCapture:active response:[active.command reject:@"TIMEOUT" reason:@"Frame deadline exceeded"]];
  });
  dispatch_resume(ticket.timer);
  [self verifyCommit:ticket];
}

- (NSDictionary *)validate:(RBCommand *)command session:(RBSession *)session target:(RBNode **)target {
  NSDictionary *r = command.request, *ref = r[@"ref"];
  for (NSString *key in @[@"hostRunId", @"sessionId", @"generation"]) {
    if (![r[key] isEqual:ref[key]]) return [command reject:@"STALE_REF" reason:@"Wrong element address"];
  }
  if (![ref[@"revision"] isEqual:@(session.revision)] || !session.snapshot)
    return [command reject:@"STALE_REF" reason:@"Expired snapshot"];
  NSArray *current = session.runtime.nodes;
  if (!current) return [command reject:@"HOST_ERROR" reason:@"Cannot inspect surface"];
  if (!sameTree(current, session.snapshot)) {
    session.snapshot = nil;
    return [command reject:@"STALE_REF" reason:@"Element or surface changed"];
  }
  for (RBNode *node in current) {
    if (![node.fields[@"elementId"] isEqual:ref[@"elementId"]]) continue;
    if ([node.fields[@"secure"] boolValue]) return [command reject:@"UNSUPPORTED" reason:@"Protected input"];
    if ([r[@"op"] isEqual:@"react"]) {
      if (!node.fabricTag) return [command reject:@"UNSUPPORTED" reason:@"No mounted Fabric component"];
    } else if (![node.operation isEqual:r[@"op"]]) {
      return [command reject:@"UNSUPPORTED" reason:@"Element unavailable, disabled or covered"];
    }
    *target = node;
    return nil;
  }
  return [command reject:@"STALE_REF" reason:@"Unknown element"];
}

static void addOwners(NSMutableDictionary *tree, NSArray<RBNode *> *nodes, NSDictionary *result, NSUInteger skipped) {
  NSMutableDictionary *owners = [NSMutableDictionary new];
  for (NSDictionary *entry in result[@"owners"]) {
    NSMutableDictionary *owner = [entry mutableCopy];
    [owner removeObjectForKey:@"tag"];
    owners[entry[@"tag"]] = owner;
  }
  NSMutableArray *fields = [NSMutableArray arrayWithCapacity:nodes.count];
  for (RBNode *node in nodes) {
    NSDictionary *owner = owners[@(node.fabricTag)];
    if ([node.fields[@"secure"] boolValue]) {
      [fields addObject:node.fields];
      continue;
    }
    NSMutableDictionary *copy = [node.fields mutableCopy];
    if (owner) {
      copy[@"react"] = owner;
      NSMutableDictionary *sources = [copy[@"sources"] mutableCopy] ?: [NSMutableDictionary new];
      sources[@"react"] = @"react";
      copy[@"sources"] = sources;
    } else {
      NSMutableDictionary *reasons = [copy[@"reasons"] mutableCopy] ?: [NSMutableDictionary new];
      reasons[@"react"] = node.fabricTag ? @"No owner returned" : @"No mounted Fabric component";
      copy[@"reasons"] = reasons;
    }
    [fields addObject:copy];
  }
  tree[@"nodes"] = fields;
  tree[@"commitSeq"] = result[@"commitSeq"];
  tree[@"omitted"] = @(skipped + [result[@"omitted"] unsignedIntegerValue]);
  tree[@"route"] = result[@"route"] ?: @{@"source":@"react", @"reason":@"Navigation state unavailable"};
  if (result[@"reason"]) tree[@"reactReason"] = result[@"reason"];
}

- (void)inspect:(RBCommand *)command session:(RBSession *)session {
  NSArray<RBNode *> *nodes = session.runtime.nodes;
  if (!nodes) return _reply([command reject:@"HOST_ERROR" reason:@"Cannot inspect surface"]);
  NSNumber *mounted = session.runtime.mountedRevision;
  BOOL enhanced = [command.request[@"react"] boolValue];
  long long previous = session.revision;
  NSArray *snapshot = session.snapshot;
  NSMutableOrderedSet *tags = [NSMutableOrderedSet new];
  if (enhanced) for (RBNode *node in nodes) {
    if (node.fabricTag && ![node.fields[@"secure"] boolValue]) [tags addObject:@(node.fabricTag)];
  }
  RBDevToolsReply finish = ^(NSDictionary *result, NSString *error) {
    if (![self current:command session:session]) return;
    if (expired(command) || [error isEqual:@"TIMEOUT"])
      return self->_reply([command reject:@"TIMEOUT" reason:@"Inspection timed out"]);
    if (session.revision != previous || session.snapshot != snapshot || (enhanced && !sameTree(nodes, session.runtime.nodes)))
      return self->_reply([command reject:@"STALE_TREE" reason:@"Surface changed during inspection"]);
    // owners follows a plain inspect with an enhanced read. Keep the
    // original ref only when enriching exactly that mounted snapshot.
    BOOL hidden = ![self->_owner isEqual:command.request[@"sessionId"]];
    BOOL enrich = result && !session.commit && hidden == session.hiddenSnapshot &&
        [mounted isEqual:session.mountedRevision] && [mounted isEqual:session.runtime.mountedRevision] &&
        sameTree(snapshot, nodes);
    long long revision = enrich ? previous : previous + 1;
    NSMutableDictionary *tree = [@{@"source": @"native", @"revision": @(revision),
        @"windowVisible": [self->_owner isEqual:command.request[@"sessionId"]] ? @"yes" : @"no",
        @"nodes": [nodes valueForKey:@"fields"]} mutableCopy];
    if (result) addOwners(tree, nodes, result, tags.count > 512 ? tags.count - 512 : 0);
    else if (enhanced) {
      tree[@"reactReason"] = [error isEqual:@"UNSUPPORTED"] ? @"React inspection unavailable" : @"React inspection failed";
      tree[@"route"] = @{@"source":@"react", @"reason":tree[@"reactReason"]};
    }
    NSMutableDictionary *reply = command.success;
    reply[@"tree"] = tree;
    if (expired(command)) return self->_reply([command reject:@"TIMEOUT" reason:@"Inspection timed out"]);
    session.hiddenSnapshot = hidden;
    session.mountedRevision = mounted;
    session.commit = result[@"commitSeq"];
    session.snapshot = nodes;
    session.revision = revision;
    self->_reply(reply);
  };
  if (!enhanced || !session.runtime.devTools.available) return finish(nil, @"UNSUPPORTED");
  NSArray *batch = [tags.array subarrayWithRange:NSMakeRange(0, MIN(512, tags.count))];
  [session.runtime.devTools request:@{@"op":@"owners", @"tags":batch} deadline:command.deadline reply:finish];
}

- (void)query:(RBCommand *)command session:(RBSession *)session {
  NSDictionary *r = command.request;
  NSString *op = r[@"op"];
  NSMutableDictionary *options = [@{@"op":op} mutableCopy];
  for (NSString *key in @[@"component", @"mode", @"recordingId", @"actionId"]) if (r[key]) options[key] = r[key];
  if (r[@"ref"]) {
    RBNode *target;
    NSDictionary *error = [self validate:command session:session target:&target];
    if (error) return _reply(error);
    options[@"tag"] = @(target.fabricTag);
  }
  if (!session.runtime.devTools.available) return _reply([command reject:@"UNSUPPORTED" reason:@"DevTools bridge unavailable"]);
  [session.runtime.devTools request:options deadline:command.deadline reply:^(NSDictionary *result, NSString *code) {
    if (![self current:command session:session]) return;
    if (expired(command) || [code isEqual:@"TIMEOUT"])
      return self->_reply([command fail:@"TIMEOUT" reason:@"DevTools timed out" outcome:@"unknown"]);
    if ([code isEqual:@"HOST_ERROR"] && r[@"mode"] && ![r[@"mode"] isEqual:@"read"])
      return self->_reply([command fail:code reason:@"DevTools mutation unconfirmed" outcome:@"unknown"]);
    if (code) return self->_reply([command reject:code reason:@"DevTools request failed"]);
    if (r[@"ref"]) {
      RBNode *target;
      NSDictionary *error = [self validate:command session:session target:&target];
      if (error) return self->_reply(error);
    }
    if (expired(command)) return self->_reply([command fail:@"TIMEOUT" reason:@"DevTools timed out" outcome:@"unknown"]);
    NSMutableDictionary *reply = command.success;
    reply[op] = result;
    self->_reply(reply);
  }];
}

- (void)act:(RBCommand *)command session:(RBSession *)session {
  if (session.acting) return _reply([command reject:@"SESSION_BUSY" reason:@"Action in progress"]);
  RBNode *target;
  NSDictionary *error = [self validate:command session:session target:&target];
  if (error) return _reply(error);
  if (expired(command)) return _reply([command reject:@"TIMEOUT" reason:@"Deadline exceeded"]);
  session.acting = YES;
  NSDictionary *r = command.request;
  if (!session.runtime.devTools.available || !target.fabricTag || [r[@"requestId"] length] > 256)
    return [self deliver:command session:session target:target end:nil];

  NSDictionary *begin = @{@"op":@"beginAction", @"actionId":r[@"requestId"], @"kind":r[@"op"], @"tag":@(target.fabricTag)};
  [session.runtime.devTools request:begin deadline:command.deadline reply:^(NSDictionary *result, NSString *code) {
    if (![self current:command session:session]) return;
    NSMutableDictionary *end = [begin mutableCopy];
    end[@"op"] = @"endAction";
    BOOL armed = [result[@"armed"] boolValue];
    RBNode *fresh;
    NSDictionary *failure = nil;
    if (self->_pending[r[@"sessionId"]]) failure = [command reject:@"SESSION_BUSY" reason:@"Lifecycle change pending"];
    else if (code && ![code isEqual:@"UNSUPPORTED"]) failure = [command reject:code reason:@"Cannot observe action"];
    else failure = [self validate:command session:session target:&fresh];
    if (expired(command)) failure = [command reject:@"TIMEOUT" reason:@"Deadline exceeded before input"];
    if (failure) {
      session.acting = NO;
      end[@"cancel"] = @YES;
      if (armed) [session.runtime.devTools request:end deadline:command.deadline reply:^(NSDictionary *data, NSString *error) {}];
      return self->_reply(failure);
    }
    [self deliver:command session:session target:fresh end:armed ? end : nil];
  }];
}

- (void)deliver:(RBCommand *)command session:(RBSession *)session target:(RBNode *)target end:(NSDictionary *)end {
  NSMutableDictionary *action = [@{@"method": @"native", @"handlerDelivered": @"unknown",
      @"changeObserved": @"unknown", @"nativeConfirmed": @"unknown"} mutableCopy];
  NSMutableDictionary *sources = [NSMutableDictionary new], *reasons = [NSMutableDictionary new];
  BOOL press = [target.operation isEqual:@"press"];
  NSArray *before = session.snapshot;
  if (press) {
    [session.runtime press:target.view];
    reasons[@"changeObserved"] = @"No fresh snapshot";
    reasons[@"nativeConfirmed"] = @"No platform confirmation";
  } else {
    NSString *text = command.request[@"text"];
    NSString *after = [session.runtime fill:target.view text:text];
    action[@"changeObserved"] = [after isEqual:target.fields[@"text"]] ? @"no" : @"yes";
    action[@"nativeConfirmed"] = [after isEqual:text] ? @"yes" : @"no";
    sources[@"changeObserved"] = sources[@"nativeConfirmed"] = @"native";
  }
  RBDevToolsReply finish = ^(NSDictionary *result, NSString *code) {
    if (![self current:command session:session]) return;
    session.acting = NO;
    if (expired(command) || [code isEqual:@"TIMEOUT"])
      return self->_reply([command fail:@"TIMEOUT" reason:@"Action sent, observation timed out" outcome:@"unknown"]);
    if (result) {
      action[@"handlerDelivered"] = result[@"handlerDelivered"];
      sources[@"handlerDelivered"] = @"react";
    }
    if ([action[@"handlerDelivered"] isEqual:@"unknown"])
      reasons[@"handlerDelivered"] = end ? @"Handler not confirmed" : @"Handler observation unavailable";
    if (press && end) {
      NSArray *after = session.runtime.nodes;
      if (after) {
        action[@"changeObserved"] = sameTree(before, after) ? @"no" : @"yes";
        sources[@"changeObserved"] = @"native";
        [reasons removeObjectForKey:@"changeObserved"];
      }
    }
    if (sources.count) action[@"sources"] = sources;
    if (reasons.count) action[@"reasons"] = reasons;
    NSMutableDictionary *reply = command.success;
    reply[@"action"] = action;
    if (expired(command)) return self->_reply([command fail:@"TIMEOUT" reason:@"Action sent, observation timed out" outcome:@"unknown"]);
    self->_reply(reply);
  };
  if (!end) return finish(nil, nil);
  [session.runtime.devTools request:end deadline:command.deadline reply:finish];
}

// One small loss summary per affected runtime. Retiring a session also
// retires its summary. The next socket must never flush this connection.
- (void)resumeDiagnostics {
  RBSession *session;
  while ((session = _paused.anyObject)) {
    if (_canSendDiagnostic && !_canSendDiagnostic(session.deferred)) break;
    [_paused removeObject:session];
    NSDictionary *signal = session.deferred;
    session.deferred = nil;
    if (session.runtime.diagnostic) session.runtime.diagnostic(signal);
  }
}

- (void)begin:(RBCommand *)command {
  NSString *key = command.request[@"sessionId"];
  RBSession *candidate = [RBSession new];
  RBSession *old = _sessions[key];
  candidate.storage = old ? [old.storage snapshot] : [RBStorage new];
  candidate.runtime = _make(command.bundleURL, command.component, candidate.storage);
  _pending[key] = candidate;
  __weak RBSessions *registry = self;
  __weak RBSession *ticket = candidate;

  // A rejected reset can be retried with the very same target generation.
  // Keep the creating request ID on the runtime, never infer it from the window.
  NSString *requestID = command.request[@"requestId"];
  NSNumber *generation = @([_generations[key] longLongValue] + 1);
  BOOL addressable = RBValidDiagnosticID(key) && RBValidDiagnosticID(requestID) && generation.longLongValue <= INT_MAX;
  if (addressable && [candidate.runtime respondsToSelector:@selector(setHmrTraceID:)]) {
    // Join local logs to the server's runtimeId without logging request strings.
    unsigned char digest[CC_SHA256_DIGEST_LENGTH];
    NSData *bytes = [requestID dataUsingEncoding:NSUTF8StringEncoding];
    CC_SHA256(bytes.bytes, (CC_LONG)bytes.length, digest);
    uint64_t prefix;
    memcpy(&prefix, digest, sizeof(prefix));
    [candidate.runtime setHmrTraceID:[NSString stringWithFormat:@"runtime=%016llx generation=%lld port=%d",
        (unsigned long long)CFSwapInt64BigToHost(prefix), generation.longLongValue, command.bundleURL.port.intValue]];
  }
  candidate.runtime.diagnostic = ^(NSDictionary *signal) {
    if (!addressable) return;
    RBSessions *current = registry;
    RBSession *source = ticket;
    if (!current || !source || !current->_reply ||
        (current->_pending[key] != source && current->_sessions[key] != source)) return;
    if (current.canSendDiagnostic && !current.canSendDiagnostic(signal)) {
      source.deferred = RBDeferSignal(source.deferred, signal);
      [current->_paused addObject:source];
      return;
    }
    current->_reply(@{@"version":@1, @"hostRunId":current->_run, @"sessionId":key,
                      @"generation":generation, @"requestId":requestID, @"diagnostic":signal});
  };
  NSTimeInterval remaining = command.deadline - NSProcessInfo.processInfo.systemUptime;
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(remaining * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
    [registry finish:ticket command:command error:@"Deadline exceeded" timedOut:YES];
  });
  [candidate.runtime start:^(NSString *error) {
    [registry finish:ticket command:command error:error timedOut:NO];
  }];
}

// Only a mounted replacement can take over. Timeout, close and late callbacks never
// advance the generation or dispose the old session on a failed reset.
- (void)finish:(RBSession *)candidate command:(RBCommand *)command error:(NSString *)error timedOut:(BOOL)timeout {
  NSString *key = command.request[@"sessionId"];
  if (!candidate || _pending[key] != candidate) return;
  timeout |= NSProcessInfo.processInfo.systemUptime >= command.deadline;
  RBSession *old = _sessions[key];
  if (!timeout && !error && old && ![old.storage retireForSnapshot:candidate.storage]) {
    error = @"Session storage changed during reset";
  }
  if (timeout || error) {
    // Flush before unregistering the attempt, while its address is still valid.
    if ([candidate.runtime respondsToSelector:@selector(closeDiagnostics)]) [candidate.runtime closeDiagnostics];
    candidate.runtime.diagnostic(@{@"source":@"native", @"stage":@"load", @"code":@"NATIVE_LOAD_FAILED"});
    [_pending removeObjectForKey:key];
    [candidate stop];
    _reply(timeout ? [command reject:@"TIMEOUT" reason:@"Deadline exceeded"] :
                     [command reject:@"HOST_ERROR" reason:error]);
    return;
  }
  [_pending removeObjectForKey:key];
  _sessions[key] = candidate;
  _generations[key] = @([_generations[key] longLongValue] + 1);
  if ([_owner isEqual:key]) {
    [old.runtime show:NO];
    [candidate.runtime show:YES];
  }
  [old stop];
  candidate.runtime.diagnostic(@{@"source":@"native", @"stage":@"load", @"code":@"NATIVE_READY"});
  _reply(command.success);
}

- (void)close {
  _reply = nil;
  [_paused removeAllObjects];
  [self finishCapture:_capture response:nil];
  _owner = nil;
  NSArray *pending = _pending.allValues;
  [_pending removeAllObjects];
  for (RBSession *session in pending) [session stop];
  for (RBSession *session in _sessions.allValues) [session stop];
  [_sessions removeAllObjects];
}

@end
