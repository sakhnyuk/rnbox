// Runtime state and HTTP completion callbacks are serialized on main. A
// replacement channel never inherits a poll, response or command callback.
- (void)disconnect:(NSString *)reason retry:(BOOL)retry {
  RNBoxChannel *old = _channel;
  _channel = nil;
  [old stop];
  if (_binding && !retry) {
    RNBoxChannel *last = [[RNBoxChannel alloc] initWithBundle:old.endpoint];
    [last post:@{@"type":@"disconnect",@"version":@7,@"binding":_binding}
        completion:^(NSInteger status, NSDictionary *unused, double receivedAt) { [last stop]; }];
  }
  [self reset:reason];
  _binding = _probe = nil;
  _seen = nil;
  _outbox = nil;
  _publishing = _polling = NO;
  _delay = retry ? MIN(15000,MAX(500,_delay*2)) : 0;
  _retryAt = nowMs() + _delay;
}
- (void)post:(NSDictionary *)frame then:(RNBoxCompletion)done {
  __weak RNBoxChannel *source = _channel;
  __weak RNBoxEmbedded *weak = self;
  [_channel post:frame completion:^(NSInteger status, NSDictionary *body, double receivedAt) {
    RNBoxEmbedded *bridge = weak;
    if (!bridge || !source || source != bridge->_channel) return;
    @try {
      if (![bridge active] || ![source.endpoint isEqual:metroEndpoint([bridge bundle])])
        return [bridge disconnect:@"replaced" retry:NO];
      done(status,body,receivedAt);
    } @catch (NSException *) { [bridge disconnect:@"disconnect" retry:YES]; }
  }];
}
- (void)failed:(NSInteger)status {
  if (status == 403 || status == 426 || (status >= 300 && status < 400)) _blocked = _channel.endpoint;
  [self disconnect:@"disconnect" retry:YES];
}
- (void)tick {
  if (![self active]) return;
  NSURL *bundle = [self bundle];
  NSURL *endpoint = metroEndpoint(bundle);
  if (_channel && ![_channel.endpoint isEqual:endpoint]) [self disconnect:@"replaced" retry:NO];
  if (!endpoint || [_blocked isEqual:endpoint] || nowMs() < _retryAt) return;
  if (_channel) {
    if (_probe) [self refreshReady];
    if (_trace && nowMs() >= _traceUntil) [self stopTrace];
    return;
  }
  _channel = [[RNBoxChannel alloc] initWithBundle:bundle];
  __weak RNBoxEmbedded *weak = self;
  [self post:@{@"type":@"hello",@"version":@7,@"projectId":_project,@"platform":@"ios",
      @"appId":_app,@"instanceId":_instance,@"runtime":_runtime,@"packageVersion":version,@"probeVersion":version}
      then:^(NSInteger status, NSDictionary *frame, double receivedAt) {
    RNBoxEmbedded *bridge = weak;
    if (status != 200 || !connected(frame,bridge->_project,bridge->_runtime) ||
        [bridge->_previousConnection isEqual:frame[@"binding"][@"connectionId"]]) return [bridge failed:status];
    bridge->_binding = frame[@"binding"];
    bridge->_previousConnection = bridge->_binding[@"connectionId"];
    bridge->_scope = @{@"runtime":bridge->_runtime,@"connectionId":bridge->_previousConnection};
    bridge->_seen = [NSMutableSet new];
    bridge->_outbox = [NSMutableArray new];
    [bridge emit:@{@"type":@"configure",@"scope":bridge->_scope,@"platform":@"ios"}];
    __weak RNBoxChannel *source = bridge->_channel;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW,10*NSEC_PER_SEC),dispatch_get_main_queue(),^{
      RNBoxEmbedded *live = weak;
      if (live && source && source == live->_channel && !live->_ready) [live failed:0];
    });
  }];
}
- (void)poll {
  if (!_binding || _polling || !_ready) return;
  _polling = YES;
  __weak RNBoxEmbedded *weak = self;
  [self post:@{@"type":@"poll",@"version":@7,@"binding":_binding} then:^(NSInteger status, NSDictionary *frame, double receivedAt) {
    RNBoxEmbedded *bridge = weak;
    bridge->_polling = NO;
    if (status == 200) [bridge receive:frame receivedAt:receivedAt];
    else if (status != 204) return [bridge failed:status];
    [bridge poll];
  }];
}
- (void)flush {
  if (_publishing || !_outbox.count) return;
  _publishing = YES;
  NSDictionary *next = _outbox.firstObject;
  [_outbox removeObjectAtIndex:0];
  BOOL ready = [next[@"type"] isEqual:@"ready"];
  __weak RNBoxEmbedded *weak = self;
  [self post:next then:^(NSInteger status, NSDictionary *unused, double receivedAt) {
    RNBoxEmbedded *bridge = weak;
    bridge->_publishing = NO;
    if (status != 204 && (ready || status != 409)) return [bridge failed:status];
    bridge->_delay = 0;
    if (ready) [bridge poll];
    [bridge flush];
  }];
}
- (void)send:(NSDictionary *)frame {
  if (_outbox.count >= 16) return [self failed:0];
  [_outbox addObject:frame];
  [self flush];
}
- (void)receive:(NSDictionary *)frame receivedAt:(double)receivedAt {
  if (!integer(frame[@"version"],7,7) || !sameScope(_binding,frame[@"binding"]) || !validID(frame[@"id"]))
    return [self failed:400];
  if ([frame[@"type"] isEqual:@"cancel"] && shape(frame,@"type version binding id")) {
    if ([_pending[@"id"] isEqual:frame[@"id"]]) [self cancel];
    return;
  }
  if (_pending || ![frame[@"type"] isEqual:@"request"] || !shape(frame,@"type version binding id timeoutMs command") ||
      !integer(frame[@"timeoutMs"],1,120000) || !dict(frame[@"command"]) ||
      [_seen containsObject:frame[@"id"]] || _seen.count >= 65536) return [self failed:400];
  [_seen addObject:frame[@"id"]];
  // Idle polling consumes no command budget. Body transfer, decoding and
  // main-queue backlog all count from the first response headers.
  NSDictionary *ticket = frame[@"command"][@"ticket"];
  double budget = [frame[@"timeoutMs"] doubleValue];
  if (ticket && validTicket(ticket,frame)) budget = [ticket[@"remainingMs"] doubleValue];
  if (receivedAt <= 0 || nowMs() >= receivedAt + budget) {
    return [self send:@{@"type":@"response",@"version":@7,@"binding":_binding,@"id":frame[@"id"],
        @"ok":@NO,@"code":@"TIMEOUT",@"outcome":@"rejected"}];
  }
  [self request:frame receivedAt:receivedAt];
}
