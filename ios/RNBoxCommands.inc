- (void)installCollector {
  @try {
    RCTModuleRegistry *modules = self.moduleRegistry;
    RCTNetworking *net = [modules moduleForName:"Networking"];
    if (object_getClass(net) != RCTNetworking.class || !net.methodQueue) return;
    RNBoxMetrics *metrics = _metrics = [RNBoxMetrics new];
    __weak RNBoxEmbedded *weak = self;
    metrics.deliver = ^(NSDictionary *data) {
      RNBoxEmbedded *bridge = weak;
      if (bridge && [bridge tracing:@"transport" data:data])
        [bridge emit:@{@"type":@"transportComplete",@"scope":bridge->_scope,@"data":data}];
    };
    dispatch_async(net.methodQueue,^{
      @try { [metrics install:net registry:modules]; }
      @catch (NSException *) { [metrics invalidate]; }
      dispatch_async(dispatch_get_main_queue(),^{ [weak refreshReady]; });
    });
  } @catch (NSException *) { [_metrics invalidate]; }
}
- (void)stopTrace {
  [_metrics clear];
  _trace = nil;
  _traceUntil = 0;
}
- (void)refreshReady {
  NSDictionary *probe = _probe;
  if (!probe || !sameScope(_scope,probe[@"scope"])) return;
  NSMutableDictionary *ready = [probe mutableCopy];
  [ready removeObjectForKey:@"scope"];
  ready[@"version"] = @7;
  ready[@"binding"] = _binding;
  NSMutableArray *caps = [probe[@"capabilities"] mutableCopy];
  NSMutableArray *unavailable = [probe[@"unavailable"] mutableCopy];
  NSArray *native = @[@"inspect",@"fill",@"press"];
  BOOL owned = ![self locate];
  for (NSString *op in native) {
    [(owned ? caps : unavailable) addObject:op];
  }
  ready[@"capabilities"] = caps;
  ready[@"unavailable"] = unavailable;
  NSMutableDictionary *info = [probe[@"networkInspector"] mutableCopy];
  if (info) {
    NSMutableDictionary *extensions = [info[@"extensions"] mutableCopy];
    if ([extensions[@"transport"][@"ready"] boolValue] && ![_metrics available])
      extensions[@"transport"] = @{@"ready":@NO,@"reason":@"unsupported"};
    if (!owned && [extensions[@"correlation"][@"measures"] containsObject:@"press"])
      extensions[@"correlation"] = @{@"ready":@NO,@"reason":@"unavailable"};
    if (extensions) info[@"extensions"] = extensions;
    ready[@"networkInspector"] = info;
  }
  if ([_ready isEqual:ready]) return;
  _ready = ready;
  [self send:ready];
  // A map revision changes attribution only. Preserve live attempts and rows.
  NSDictionary *c = _pending[@"command"];
  NSString *op = c[@"op"];
  BOOL inspector = [op isEqual:@"networkInspector"];
  if (c && (![caps containsObject:inspector ? @"network" : op] || (inspector && ![self inspector:c]) ||
      (c[@"ticket"] && ![self tracing:@"correlation" data:c[@"ticket"]]))) [self fail:@"STALE_TARGET"];
  for (NSString *name in _trace[@"extensions"]) {
    if (![info[@"extensions"][name][@"ready"] boolValue]) { [self stopTrace]; break; }
  }
}
RCT_EXPORT_METHOD(ready:(NSString *)json resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject) {
  NSDictionary *probe = object(json);
  if (!sameScope(_scope,probe[@"scope"])) return resolve(nil);
  if (!validProbe(probe)) {
    [self failed:400];
    return resolve(nil);
  }
  _probe = probe;
  @try { [self refreshReady]; }
  @catch (NSException *) { [self failed:400]; }
  resolve(nil);
}
- (BOOL)tracing:(NSString *)extension data:(NSDictionary *)data {
  return dict(data) && [_ready[@"networkInspector"][@"extensions"][extension][@"ready"] boolValue] &&
    [_trace[@"extensions"] containsObject:extension] && nowMs() < _traceUntil &&
    [_trace[@"traceId"] isEqual:data[@"traceId"]];
}
RCT_EXPORT_METHOD(transport:(NSString *)json resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject) {
  NSDictionary *frame = object(json);
  if (!sameScope(_scope,frame[@"scope"]) || ![self tracing:@"transport" data:frame[@"data"]] ||
      ![_metrics call:frame trace:_trace[@"traceId"] end:_traceUntil])
    return reject(@"SECURE",@"SECURE",nil);
  resolve(nil);
}
- (void)cancel {
  NSString *request = _pending[@"id"];
  [self clearPending];
  if (request && _scope) [self emit:@{@"type":@"cancel",@"scope":_scope,@"id":request}];
}
- (void)finish:(NSDictionary *)result code:(NSString *)code {
  if (!_pending) return;
  BOOL inspector = [_pending[@"command"][@"op"] isEqual:@"networkInspector"];
  NSMutableDictionary *frame = [@{@"type":@"response",@"binding":_binding,@"version":@7,@"id":_pending[@"id"]} mutableCopy];
  if (!code && nowMs() >= _deadline) code = @"TIMEOUT";
  if (result && !code) {
    frame[@"ok"] = @YES;
    frame[@"result"] = result;
    if (encode(frame).length > (inspector ? inspectorLimit : frameLimit)) code = @"TOO_LARGE";
  }
  if (code || !result) {
    [frame removeObjectForKey:@"result"];
    frame[@"ok"] = @NO;
    frame[@"code"] = code ?: @"BAD_RESPONSE";
    frame[@"outcome"] = _issued ? @"unknown" : @"rejected";
  }
  if (code) [self cancel];
  else [self clearPending];
  [self send:frame];
}
- (void)fail:(NSString *)code { [self finish:nil code:code]; }
- (NSString *)validate:(NSDictionary *)command node:(RNBoxNode **)node {
  if (![_pending[@"binding"] isEqual:_binding] || ![_ready[@"capabilities"] containsObject:command[@"op"]])
    return @"STALE_TARGET";
  if (!validRef(command[@"ref"],_runtime)) return @"STALE_REF";
  NSString *error = [self locate];
  if (error) return error;
  return [_surface resolve:command[@"ref"] node:node];
}
- (void)action:(BOOL)armed {
  NSDictionary *c = _pending[@"command"], *ticket = c[@"ticket"];
  RNBoxNode *node = nil;
  NSString *error = [self validate:c node:&node];
  if (error) return [self fail:error];
  if (!reachable(node)) return [self fail:@"NOT_ACTIONABLE"];
  if (nowMs() >= _deadline) return [self fail:@"TIMEOUT"];
  if ([c[@"op"] isEqual:@"fill"]) {
    id<RCTBackedTextInputViewProtocol> input = (id)node.input;
    if (![input conformsToProtocol:@protocol(RCTBackedTextInputViewProtocol)] || !input.editable ||
        input.markedTextRange || (id)input.textInputDelegate != node.view) return [self fail:@"NOT_ACTIONABLE"];
    if (secret(node.input)) return [self fail:@"SECURE"];
    if (nowMs() >= _deadline) return [self fail:@"TIMEOUT"];
    _issued = YES;
    return [self finish:replaceText(input,c[@"value"]) code:nil];
  }
  if (!clickable(node.view)) return [self fail:@"NOT_ACTIONABLE"];
  auto emitter = node->emitter.lock();
  if (!emitter) return [self fail:@"STALE_REF"];
  if (ticket && ![self tracing:@"correlation" data:ticket]) return [self fail:@"EXPIRED"];
  if (nowMs() >= _deadline) return [self fail:@"TIMEOUT"];
  _issued = YES;
  if (armed) {
    _receipt = [RNBoxReceipt new];
    _phase = @"materialize";
    NSDictionary *request = _pending;
    __weak RNBoxEmbedded *weak = self;
    BOOL dispatched = [_receipt dispatch:*emitter tag:node.view.tag ticket:ticket deadline:_deadline finish:^(BOOL confirmed) {
      RNBoxEmbedded *bridge = weak;
      if (!bridge || bridge->_pending != request || nowMs() >= bridge->_deadline) return;
      bridge->_phase = confirmed ? @"confirmed" : @"unconfirmed";
      [bridge emit:@{@"type":@"settlePress",@"scope":bridge->_scope,@"id":request[@"id"],
          @"nonce":ticket[@"nonce"],@"nativeConfirmed":@(confirmed)}];
    }];
    if (!dispatched) { _issued = NO; [self fail:@"STALE_REF"]; }
    return;
  }
  emitter->dispatchEvent("click",facebook::react::EventEmitter::defaultPayloadFactory(),
      facebook::react::RawEvent::Category::Discrete);
  [self finish:signals(@"unknown",@"unknown") code:nil];
}
- (BOOL)inspector:(NSDictionary *)q {
  NSDictionary *profile = _ready[@"networkInspector"];
  if (!profile || !validInspector(q)) return NO;
  for (NSString *name in q[@"extensions"])
    if (![profile[@"extensions"][name][@"ready"] boolValue]) return NO;
  for (NSString *field in q[@"selection"][@"include"])
    if (![profile[@"fields"] containsObject:field] && ![profile[@"extensions"][field][@"ready"] boolValue]) return NO;
  return YES;
}
- (void)request:(NSDictionary *)q receivedAt:(double)receivedAt {
  _pending = q;
  _started = receivedAt;
  _deadline = _started + [q[@"timeoutMs"] doubleValue];
  NSDictionary *c = q[@"command"];
  NSString *op = c[@"op"];
  BOOL inspector = [op isEqual:@"networkInspector"];
  NSString *capability = inspector ? @"network" : op;
  if (!str(op)) return [self fail:@"INVALID_REQUEST"];
  if (![_ready[@"capabilities"] containsObject:capability]) return [self fail:@"UNAVAILABLE"];
  if ([op isEqual:@"inspect"] && shape(c,@"op")) {
    NSDictionary *snapshot = nil;
    NSString *error = [self locate] ?: [_surface inspect:&snapshot includeText:YES];
    return [self finish:snapshot code:error];
  }
  if ([op isEqual:@"fill"] && shape(c,@"op ref value") && str(c[@"value"]) && [c[@"value"] length] <= 2048)
    return [self action:NO];
  NSMutableDictionary *event = [@{@"id":q[@"id"],@"type":@"dispatch",@"scope":_scope,@"command":c} mutableCopy];
  if ([op isEqual:@"press"] || [op isEqual:@"owners"] || [op isEqual:@"react"]) {
    BOOL press = [op isEqual:@"press"];
    if (!shape(c, [op isEqual:@"react"] ? @"op" : @"op ref",press ? @"ticket" : @"ref"))
      return [self fail:@"INVALID_REQUEST"];
    if (press && !c[@"ticket"]) return [self action:NO];
    if (c[@"ref"]) {
      RNBoxNode *node = nil;
      NSString *error = [self validate:c node:&node];
      if (error) return [self fail:error];
      event[@"tag"] = node.data[@"tag"];
    }
    event[@"command"] = @{@"op":op};
    if (press) {
      NSDictionary *ticket = c[@"ticket"];
      if (!validTicket(ticket,q) || ![self tracing:@"correlation" data:ticket] ||
          ![_ready[@"networkInspector"][@"extensions"][@"correlation"][@"measures"] containsObject:@"press"] ||
          [_seen containsObject:ticket[@"nonce"]] || [_seen containsObject:ticket[@"actionId"]]) return [self fail:@"SECURE"];
      [_seen addObject:ticket[@"nonce"]];
      [_seen addObject:ticket[@"actionId"]];
      _deadline = MIN(_deadline,MIN(_traceUntil,_started+[ticket[@"remainingMs"] doubleValue]));
      event[@"type"] = @"preparePress";
      event[@"ticket"] = ticket;
      [event removeObjectForKey:@"command"];
    }
  } else if (inspector) {
    if (![self inspector:c]) return [self fail:@"UNAVAILABLE"];
    if ([c[@"action"] isEqual:@"start"] && nowMs() < _traceUntil) return [self fail:@"BUSY"];
    _issued = ![@[@"get",@"list"] containsObject:c[@"action"]];
  } else if ([op isEqual:@"profile"] || [op isEqual:@"network"]) {
    NSArray *modes = [op isEqual:@"network"] ? @[@"read",@"clear"] : @[@"start",@"read",@"stop"];
    if (!shape(c,@"op mode") || ![modes containsObject:c[@"mode"]]) return [self fail:@"INVALID_REQUEST"];
    _issued = ![c[@"mode"] isEqual:@"read"];
  } else if ([@[@"logs",@"errors"] containsObject:op]) {
    if (!shape(c,@"op",@"historyId since") || (c[@"historyId"] && !validID(c[@"historyId"])) ||
        (c[@"since"] && !integer(c[@"since"],0))) return [self fail:@"INVALID_REQUEST"];
  } else return [self fail:@"INVALID_REQUEST"];
  double left = floor(_deadline - nowMs());
  if (left < 1) return [self fail:@"TIMEOUT"];
  event[@"remainingMs"] = @(left);
  if (event[@"ticket"]) {
    NSMutableDictionary *ticket = [event[@"ticket"] mutableCopy];
    ticket[@"remainingMs"] = @(left);
    event[@"ticket"] = ticket;
  }
  _phase = event[@"type"];
  __weak RNBoxEmbedded *weak = self;
  __weak NSDictionary *request = q;
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW,(int64_t)(left*NSEC_PER_MSEC)),dispatch_get_main_queue(),^{
    RNBoxEmbedded *bridge = weak;
    if (bridge && request && bridge->_pending == request) [bridge fail:@"TIMEOUT"];
  });
  [self emit:event];
}
- (void)complete:(NSDictionary *)frame {
  if (!_pending || !sameScope(_scope,frame[@"scope"]) || ![_pending[@"id"] isEqual:frame[@"id"]]) return;
  BOOL settled = [_phase isEqual:@"confirmed"] || [_phase isEqual:@"unconfirmed"];
  if (![(settled ? @"settlePress" : _phase) isEqual:frame[@"phase"]] || [_phase isEqual:@"materialize"]) return;
  if (nowMs() >= _deadline) return [self fail:@"TIMEOUT"];
  if (![frame[@"type"] isEqual:@"reply"] || !boolean(frame[@"ok"])) return [self fail:@"BAD_RESPONSE"];
  if (![frame[@"ok"] boolValue]) {
    if (!shape(frame,@"type scope id phase ok code outcome") ||
        ![@[@"unknown",@"rejected"] containsObject:frame[@"outcome"]] ||
        ![@[@"UNSUPPORTED",@"NOT_FOUND",@"AMBIGUOUS",@"STALE_REF",@"SESSION_BUSY",@"TIMEOUT",
            @"HOST_ERROR",@"PROBE_ERROR",@"SECURE",@"UNAVAILABLE",@"STALE_TARGET",@"STALE_CURSOR",
            @"EXPIRED",@"EVICTED",@"TOO_LARGE",@"CANCELLED",@"BUSY",@"INVALID_REQUEST",@"BAD_RESPONSE"]
          containsObject:frame[@"code"]]) return [self fail:@"PROBE_ERROR"];
    if (!settled && [frame[@"outcome"] isEqual:@"rejected"]) _issued = NO;
    return [self fail:frame[@"code"]];
  }
  NSDictionary *result = frame[@"result"], *c = _pending[@"command"];
  if (!shape(frame,@"type scope id phase ok result") || !dict(result)) return [self fail:@"BAD_RESPONSE"];
  if ([_phase isEqual:@"preparePress"]) {
    if (!shape(result,@"armed") || !boolean(result[@"armed"])) return [self fail:@"BAD_RESPONSE"];
    return [self action:[result[@"armed"] boolValue]];
  }
  if (settled) {
    BOOL confirmed = [_phase isEqual:@"confirmed"];
    if (!shape(result,@"delivered") || !boolean(result[@"delivered"]) || (!confirmed && [result[@"delivered"] boolValue]))
      return [self fail:@"BAD_RESPONSE"];
    NSMutableDictionary *action = [signals(@"unknown",confirmed ? @"yes" : @"unknown") mutableCopy];
    if (confirmed && [result[@"delivered"] boolValue]) {
      action[@"actionId"] = c[@"ticket"][@"actionId"];
      action[@"handlerDelivered"] = @"yes";
    }
    return [self finish:action code:nil];
  }
  if (c[@"ref"]) {
    RNBoxNode *node = nil;
    NSString *error = [self validate:c node:&node];
    if (error) return [self fail:error];
  }
  if ([c[@"op"] isEqual:@"networkInspector"]) {
    NSString *action = c[@"action"];
    if (![result[@"action"] isEqual:action] || !integer(result[@"generation"]) ||
        (c[@"generation"] && ![result[@"generation"] isEqual:c[@"generation"]])) return [self fail:@"BAD_RESPONSE"];
    if ([action isEqual:@"start"]) {
      if (![_pending[@"id"] isEqual:result[@"traceId"]] || !integer(result[@"cursor"],0) ||
          !integer(result[@"dropped"],0)) return [self fail:@"BAD_RESPONSE"];
      [self stopTrace];
      _trace = @{@"traceId":result[@"traceId"],@"extensions":c[@"extensions"]};
      _traceUntil = _started + [(c[@"durationMs"] ?: @60000) doubleValue];
    } else if ([action isEqual:@"stop"]) {
      if (c[@"traceId"] && ![result[@"traceId"] isEqual:c[@"traceId"]]) return [self fail:@"BAD_RESPONSE"];
      if ([_trace[@"traceId"] isEqual:result[@"traceId"]]) [self stopTrace];
    } else if ([action isEqual:@"clear"]) [self stopTrace];
  }
  if ([c[@"op"] isEqual:@"network"] && [c[@"mode"] isEqual:@"clear"]) [self stopTrace];
  [self finish:result code:nil];
}
RCT_EXPORT_METHOD(reply:(NSString *)json resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject) {
  @try {
    NSUInteger limit = [_pending[@"command"][@"op"] isEqual:@"networkInspector"] ? inspectorLimit : frameLimit;
    if (!str(json) || json.length > limit || [json lengthOfBytesUsingEncoding:NSUTF8StringEncoding] > limit)
      [self fail:@"TOO_LARGE"];
    else [self complete:object(json)];
  }
  @catch (NSException *) { [self fail:@"BAD_RESPONSE"]; }
  resolve(nil);
}
