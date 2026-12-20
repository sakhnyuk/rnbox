#import "Connection.h"

@implementation RBConnection {
  RBMakeRuntime _make;
  NSURLSession *_network;
  NSURLSessionWebSocketTask *_socket;
  RBSessions *_registry;
  BOOL _sendingImage;
  NSUInteger _diagnosticsInFlight;
}

- (instancetype)initWithMake:(RBMakeRuntime)make {
  if ((self = [super init])) _make = [make copy];
  return self;
}

- (void)open:(NSString *)link {
  NSURLRequest *request = RBConnectionRequest(link);
  if (!request) return;
  [self close];
  NSString *run = NSUUID.UUID.UUIDString;
  _network = RBLocalSession();
  _socket = [_network webSocketTaskWithRequest:request];
  __weak RBConnection *connection = self;
  _registry = [[RBSessions alloc] initWithRun:run make:_make reply:^(NSDictionary *response) {
    [connection send:response];
  }];
  _registry.canSendDiagnostic = ^BOOL(NSDictionary *signal) {
    RBConnection *current = connection;
    return current && current->_diagnosticsInFlight < ([signal[@"code"] isEqual:@"CONSOLE_LOG"] ? 48 : 64);
  };
  [_socket resume];
  [self send:RBHello(run)];
  [self receive:_socket];
}

- (void)send:(NSDictionary *)object {
  BOOL image = object[@"png"] != nil;
  NSDictionary *event = object[@"diagnostic"];
  NSData *bytes = [NSJSONSerialization dataWithJSONObject:object options:NSJSONWritingWithoutEscapingSlashes error:nil];
  if (event) {
    if (!bytes || bytes.length > 8192) return;
    _diagnosticsInFlight++;
  }
  if (!bytes || bytes.length > 16 * 1024 * 1024) return [self close];
  if (image) _sendingImage = YES;
  NSString *text = [[NSString alloc] initWithData:bytes encoding:NSUTF8StringEncoding];
  NSURLSessionWebSocketTask *socket = _socket;
  __weak RBConnection *connection = self;
  [socket sendMessage:[[NSURLSessionWebSocketMessage alloc] initWithString:text] completionHandler:^(NSError *error) {
    if (error || image || event) dispatch_async(dispatch_get_main_queue(), ^{
      RBConnection *current = connection;
      if (!current || current->_socket != socket) return;
      if (error) [current close];
      else if (image) current->_sendingImage = NO;
      else if (event) {
        current->_diagnosticsInFlight--;
        if (current->_diagnosticsInFlight < 48) [current->_registry resumeDiagnostics];
      }
    });
  }];
}

- (void)receive:(NSURLSessionWebSocketTask *)socket {
  __weak RBConnection *connection = self;
  [socket receiveMessageWithCompletionHandler:^(NSURLSessionWebSocketMessage *message, NSError *error) {
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    RBCommand *command = error ? nil : [RBCommand parse:message.string receivedAt:now];
    dispatch_async(dispatch_get_main_queue(), ^{
      RBConnection *current = connection;
      if (!current || current->_socket != socket) return;
      if (!command) return [current close];
      [current receive:socket];
      if (current->_sendingImage && [command.request[@"op"] isEqual:@"screenshot"])
        return [current send:[command reject:@"SESSION_BUSY" reason:@"Previous image still in transit"]];
      [current->_registry accept:command];
    });
  }];
}

- (void)close {
  [_socket cancelWithCloseCode:NSURLSessionWebSocketCloseCodeGoingAway reason:nil];
  _socket = nil;
  _sendingImage = NO;
  _diagnosticsInFlight = 0;
  [_network invalidateAndCancel];
  _network = nil;
  [_registry close];
  _registry = nil;
}

@end
