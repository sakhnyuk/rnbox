#import "Runtime.h"
#import "Inspection.h"
#import "Capture.h"
#import <os/log.h>
#import <React/RCTFabricSurface.h>
#import <React/RCTSurfacePresenter.h>
#import <React/RCTScheduler.h>
#include <react/renderer/mounting/ShadowTree.h>
#import "DevToolsModule.h"
#import "StorageModule.h"
#import <ReactCommon/RCTHost.h>
#import <React/RCTBackedTextInputDelegate.h>
#import <React/RCTBackedTextInputViewProtocol.h>
#import <React/RCTViewComponentView.h>
#import <React/RCTDevMenu.h>
#import <React/RCTExceptionsManager.h>
#import <React/RCTDevSettings.h>
#import <React/RCTPackagerConnection.h>
#import <React/RCTBundleManager.h>
#import <React/RCTComponentViewFactory.h>
#import <React/RCTJavaScriptLoader.h>
#import <React/RCTRootView.h>
#import <React/RCTSurfaceHostingView.h>
#import <ReactAppDependencyProvider/RCTAppDependencyProvider.h>
#if RNBOX_EXPO
// Expo already imports the app delegate headers from React-Core-prebuilt.
#import <Expo/ExpoReactNativeFactory.h>
#else
#import <React-RCTAppDelegate/RCTDefaultReactNativeFactoryDelegate.h>
#import <React-RCTAppDelegate/RCTRootViewFactory.h>
#endif

// RCTComponentViewFactory is global and holds a weak reference to the last
// factory. Keep the generated component catalogue alive across session teardown.
@interface RBProvider : RCTAppDependencyProvider <RCTComponentViewFactoryComponentProvider>
@end
@implementation RBProvider
@end

// RN's default HTTP loader persists bundles at a shared temporary path. Keep
// each response in memory and preserve the original Metro URL for this host.
@interface RBSource : RCTSource
@property(nonatomic, strong) NSData *payload;
@property(nonatomic, strong) NSURL *origin;
@end
@implementation RBSource
- (NSData *)data { return self.payload; }
- (NSURL *)url { return self.origin; }
- (NSUInteger)length { return self.payload.length; }
@end

// Preserve the exact HMR source URL even when RN asks the bundle manager directly.
@interface RBBundleConfiguration : RCTBundleConfiguration
@property(nonatomic, strong) NSURL *origin;
@end
@implementation RBBundleConfiguration
- (NSURL *)getBundleURL { return self.origin; }
@end

// Local lifecycle observations only. JS injection and React commits have their
// own diagnostics. Never pass URLs, component names or errors to this log.
static os_log_t RBHMRLog(void) {
  static os_log_t log = os_log_create("local.rnbox.host", "hmr");
  return log;
}

// Keep RN's HMR client, but do not listen for process-wide packager reload commands.
@interface RBDevSettings : RCTDevSettings
@property(nonatomic, copy) NSString *hmrTraceID;
@property(nonatomic, copy) NSURL *expectedURL;
@property(nonatomic, weak) id<RCTBridgeModule> expectedBridge;
@end
@implementation RBDevSettings
- (void)initialize {
  [super initialize];
  [self.packagerConnection stop];
  os_log(RBHMRLog(), "%{public}@ settings.initialized", _hmrTraceID);
}

- (BOOL)isHotLoadingEnabled {
  // Observe the actual value RN reads, without changing its data source.
  BOOL enabled = [super isHotLoadingEnabled];
  os_log(RBHMRLog(), "%{public}@ settings.read enabled=%d", _hmrTraceID, enabled);
  return enabled;
}

- (void)setupHMRClientWithBundleURL:(NSURL *)bundleURL {
  RCTCallableJSModules *invoker = self.callableJSModules;
  os_log(RBHMRLog(), "%{public}@ setup.begin urlMatch=%d callable=%d runtimeMatch=%d", _hmrTraceID,
      [bundleURL.absoluteString isEqual:_expectedURL.absoluteString], invoker != nil,
      invoker && invoker == _expectedBridge.callableJSModules);
  [super setupHMRClientWithBundleURL:bundleURL];
  os_log(RBHMRLog(), "%{public}@ setup.returned", _hmrTraceID);
}

- (void)invalidate {
  [super invalidate];
  os_log(RBHMRLog(), "%{public}@ settings.invalidated", _hmrTraceID);
}

- (void)dealloc {
  os_log(RBHMRLog(), "%{public}@ settings.released", _hmrTraceID);
}
@end

#if RNBOX_EXPO
// The SDK's ObjC factory installs a dedicated AppContext on this host's JS thread.
// Keep RNBox's own per-session bundle loader, scheduler and window lifecycle.
@interface RBFactory : EXReactNativeFactory
#else
@interface RBFactory : RCTReactNativeFactory
#endif
@property(nonatomic, strong) NSURLSession *network;
@property(nonatomic, strong) RBDevToolsModule *bridge;
#if RNBOX_ASYNC_STORAGE
@property(nonatomic, strong) RBStorageModule *storageModule;
#endif
@property(nonatomic, copy) void (^fail)(NSString *reason);
@end

@implementation RBFactory
- (void)loadBundleAtURL:(NSURL *)url onProgress:(RCTSourceLoadProgressBlock)progress
             onComplete:(RCTSourceLoadBlock)complete {
  __weak RBFactory *factory = self;
  dispatch_async(dispatch_get_main_queue(), ^{
    RBFactory *current = factory;
    if (!current.network) return;
    if (![url.absoluteString isEqual:current.delegate.bundleURL.absoluteString]) {
      current.fail(@"Unexpected Metro address");
      return;
    }
    [[current.network dataTaskWithURL:url completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
      dispatch_async(dispatch_get_main_queue(), ^{
        RBFactory *active = factory;
        if (!active.network) return;
        if (error || ![response isKindOfClass:NSHTTPURLResponse.class] ||
            [(NSHTTPURLResponse *)response statusCode] != 200 || !data.length ||
            ![response.URL isEqual:url]) {
          active.fail(@"Cannot load Metro bundle");
          return;
        }
        RCTModuleRegistry *registry = active.rootViewFactory.reactHost.moduleRegistry;
        if ([registry moduleForName:"RNBoxDevToolsBridge"] != active.bridge) {
          active.fail(@"Cannot bind session DevTools");
          return;
        }
#if RNBOX_ASYNC_STORAGE
        // Resolve before executing JS, while the per-host factory is alive.
        // Even a first access during teardown must use this runtime's module.
        if ([registry moduleForName:"RNCAsyncStorage"] != active.storageModule) {
          active.fail(@"Cannot bind session storage");
          return;
        }
#endif
        RBSource *source = [RBSource new];
        source.payload = data;
        source.origin = url;
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
          complete(nil, source);
        });
      });
    }] resume];
  });
}
@end

@interface RBReactRuntime : RCTDefaultReactNativeFactoryDelegate <RBSessionRuntime, RCTExceptionsManagerDelegate>
@property(nonatomic, copy) NSString *hmrTraceID;
@property(nonatomic, weak) UIWindow *base;
@property(nonatomic, strong) NSURL *url;
@property(nonatomic, copy) NSString *component;
@property(nonatomic, strong) RBStorage *storage;
@property(nonatomic, strong) RBDevTools *devTools;
@property(nonatomic, copy) void (^diagnostic)(NSDictionary *);
@end

@implementation RBReactRuntime {
  UIWindow *_window;
  RBFactory *_factory;
  // Published before JS starts. Background DevSettings creation can overlap
  // stop, which releases the factory on the main queue.
  __weak RBDevToolsModule *_expectedBridge;
  RCTSurfaceHostingView *_root;
  void (^_complete)(NSString *);
  BOOL _failed;
  RBDiagnostics *_diagnostics;
  RBWindowCapture *_capture;
}

- (Class)getModuleClassFromName:(const char *)name {
  if (strcmp(name, "RNBoxDevToolsBridge") == 0) return RBDevToolsModule.class;
#if RNBOX_ASYNC_STORAGE
  if (strcmp(name, "RNCAsyncStorage") == 0) return RBStorageModule.class;
#endif
  return [super getModuleClassFromName:name];
}

- (id<RCTTurboModule>)getModuleInstanceFromClass:(Class)cls {
  if (cls == RBDevToolsModule.class) return _factory.bridge;
#if RNBOX_ASYNC_STORAGE
  if (cls == RBStorageModule.class || cls == NSClassFromString(@"RNCAsyncStorage")) return _factory.storageModule;
#endif
  // RN skips ExceptionsManager entirely when the deprecated RCTHost
  // didReceiveJSErrorStack delegate is implemented. Observe this instance
  // through its ordinary manager instead, without taking over error handling.
  if (cls == RCTExceptionsManager.class)
    return (id<RCTTurboModule>)[[RCTExceptionsManager alloc] initWithDelegate:self];
  if (cls == RCTDevSettings.class) {
    RBDevSettings *settings = [RBDevSettings new];
    settings.hmrTraceID = _hmrTraceID;
    settings.expectedURL = self.url;
    settings.expectedBridge = _expectedBridge;
    os_log(RBHMRLog(), "%{public}@ settings.created", _hmrTraceID);
    return (id<RCTTurboModule>)settings;
  }
  return nil;
}

- (void)handleSoftJSExceptionWithMessage:(NSString *)message stack:(NSArray *)stack
    exceptionId:(NSNumber *)identifier extraDataAsJSON:(NSString *)data {
  // RN also sends console warnings down this path. Only JS can distinguish
  // them from recoverable render errors and supply verified coordinates.
}

- (void)handleFatalJSExceptionWithMessage:(NSString *)message stack:(NSArray *)stack
    exceptionId:(NSNumber *)identifier extraDataAsJSON:(NSString *)data {
  __weak RBReactRuntime *runtime = self;
  dispatch_async(dispatch_get_main_queue(), ^{
    RBReactRuntime *active = runtime;
    if (!active.diagnostic || active->_failed) return;
    [active->_diagnostics drain];
    active.diagnostic(@{@"source":@"native", @"stage":@"runtime", @"code":@"NATIVE_FATAL"});
    [active finish:@"JavaScript runtime failed"];
  });
}

- (NSURL *)bundleURL { return self.url; }

- (void)start:(void (^)(NSString *))complete {
  os_log(RBHMRLog(), "%{public}@ runtime.start", _hmrTraceID);
  _complete = [complete copy];
  UIWindowScene *scene = self.base.windowScene;
  if (!scene) return [self finish:@"No window scene available for this runtime"];
  static RBProvider *provider = [RBProvider new];
  self.dependencyProvider = provider;
  _factory = [[RBFactory alloc] initWithDelegate:self];
#if RNBOX_ASYNC_STORAGE
  _factory.storageModule = [[RBStorageModule alloc] initWithStorage:self.storage];
#endif
  [RCTComponentViewFactory currentComponentViewFactory].thirdPartyFabricComponentsProvider = provider;
  _factory.network = RBLocalSession();
  __weak RBReactRuntime *runtime = self;
  self.devTools = [[RBDevTools alloc] initWithSend:^(NSString *json) {
    RBReactRuntime *current = runtime;
    if (!current) return;
    [current->_factory.rootViewFactory.reactHost callFunctionOnJSModule:@"RNBoxDevTools"
        method:@"request" args:@[json]];
  }];
  _diagnostics = [[RBDiagnostics alloc] initWithSend:self.diagnostic];
  _factory.bridge = [[RBDevToolsModule alloc] initWithChannel:self.devTools diagnostics:_diagnostics];
  _expectedBridge = _factory.bridge;
  _factory.fail = ^(NSString *reason) { [runtime finish:reason]; };

  // startReactNativeWithModuleName:inWindow: makes the window key immediately.
  // A candidate stays hidden through mounting, even for a reset of the owner.
  _window = [[UIWindow alloc] initWithWindowScene:scene];
  _window.alpha = 0;
  _window.userInteractionEnabled = NO;
  _window.accessibilityElementsHidden = YES;
  UIViewController *controller = [UIViewController new];
  _window.rootViewController = controller;
  // A hidden UIWindow leaves native-stack detached until its first presentation.
  // Attach it transparently without making it key or accepting input.
  _window.hidden = NO;
  [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(mounted:)
                                            name:RCTContentDidAppearNotification object:nil];
  RBBundleConfiguration *config = [[RBBundleConfiguration alloc]
      initWithPackagerServerScheme:self.url.scheme
      packagerServerHost:[NSString stringWithFormat:@"%@:%@", self.url.host, self.url.port]
      bundlePath:@"index"];
  config.origin = self.url;
  RCTDevMenuConfiguration *menu = [[RCTDevMenuConfiguration alloc] initWithDevMenuEnabled:NO
      shakeGestureEnabled:NO keyboardShortcutsEnabled:NO];
  _root = (RCTSurfaceHostingView *)[_factory.rootViewFactory viewWithModuleName:self.component
      initialProperties:nil launchOptions:nil bundleConfiguration:config devMenuConfiguration:menu];
  if (![_root isKindOfClass:RCTSurfaceHostingView.class] || !_factory.rootViewFactory.reactHost) {
    _root = nil;
    return [self finish:@"Cannot create a React Native surface"];
  }
  _root.frame = controller.view.bounds;
  _root.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
  [controller.view addSubview:_root];
  [_window layoutIfNeeded];
  [_root layoutIfNeeded];
}

- (void)mounted:(NSNotification *)notification {
  UIView *root = notification.object;
  if (!_root || ![root isKindOfClass:UIView.class]) return;
  if (root != (UIView *)_root.surface.view && ![root isDescendantOfView:_root]) return;
  [_root layoutIfNeeded];
  if (!_window.windowScene || _root.window != _window) return [self finish:@"Surface lost its window during mount"];
  [self finish:(!_window.isKeyWindow && _window.alpha == 0) ? nil : @"Unexpected visible window during mount"];
}

- (void)finish:(NSString *)error {
  if (error) {
    _failed = YES;
    [self.devTools fail];
  }
  if (!_complete) return;
  [NSNotificationCenter.defaultCenter removeObserver:self];
  void (^complete)(NSString *) = _complete;
  _complete = nil;
  complete(error);
}

- (void)show:(BOOL)visible {
  if (visible) {
    _window.alpha = 1;
    _window.userInteractionEnabled = YES;
    _window.accessibilityElementsHidden = NO;
    [_window makeKeyAndVisible];
    [_window layoutIfNeeded];
  } else {
    [_window endEditing:YES];
    _window.alpha = 0;
    _window.userInteractionEnabled = NO;
    _window.accessibilityElementsHidden = YES;
    [self.base makeKeyAndVisible];
  }
}

// A mounted native tree can stay textually identical across a colour-only
// Fast Refresh. Bind it to the current revision of this runtime's surface.
- (NSNumber *)mountedRevision {
  if (_failed || ![_root.surface isKindOfClass:RCTFabricSurface.class]) return nil;
  const auto &handler = [(RCTFabricSurface *)_root.surface surfaceHandler];
  RCTScheduler *scheduler = _factory.rootViewFactory.reactHost.surfacePresenter.scheduler;
  if (!scheduler) return nil;
  auto ui = scheduler.uiManager;
  if (!ui) return nil;
  NSNumber *revision = nil;
  ui->getShadowTreeRegistry().visit(handler.getSurfaceId(), [&](const facebook::react::ShadowTree &tree) {
    auto mounted = tree.getMountingCoordinator()->getBaseRevision();
    if (mounted.rootShadowNode && tree.getCurrentRevision().number == mounted.number) revision = @(mounted.number);
  });
  return revision;
}

- (BOOL)canYieldWindow { return RBCanYield(_window, self.base); }
- (BOOL)captureIsCurrent { return _capture.isCurrent; }

- (void)capture:(RBCommand *)command target:(id)view validate:(BOOL (^)(void))validate reply:(RBCaptureReply)reply {
  _capture = [[RBWindowCapture alloc] initWithWindow:_window base:self.base runtime:self];
  [_capture start:command target:view validate:validate reply:reply];
}

- (void)cancelCapture {
  [_capture cancel];
  _capture = nil;
}

- (NSArray *)nodes {
  if (_failed) return nil;
  // A full-screen modal may temporarily remove the presenting view from
  // the window. Only a missing scene, root or host proves detachment.
  if (!_window.windowScene || !_root.superview || !_factory.rootViewFactory.reactHost) {
    if (self.diagnostic) self.diagnostic(@{@"source":@"native", @"stage":@"runtime", @"code":@"NATIVE_RUNTIME_ERROR"});
    [self finish:@"React Native surface detached"];
    return nil;
  }
  [_window layoutIfNeeded];
  [_root layoutIfNeeded];
  return RBInspect(_window, _root, _factory.rootViewFactory.reactHost.surfacePresenter);
}

- (void)press:(RCTViewComponentView *)view {
  // Pressability handles non-pointer clicks. A PointerEvent would be ignored
  // to avoid firing onPress twice for a real touch.
  auto emitter = [view touchEventEmitterAtPoint:CGPointZero];
  emitter->dispatchEvent("click", facebook::react::EventEmitter::defaultPayloadFactory(),
                         facebook::react::RawEvent::Category::Discrete);
}

- (NSString *)fill:(id<RCTBackedTextInputViewProtocol>)input text:(NSString *)text {
  NSString *before = input.attributedText.string ?: @"";
  if ([before isEqual:text]) return before;
  id<RCTBackedTextInputDelegate> delegate = input.textInputDelegate;
  NSString *replacement = [delegate textInputShouldChangeText:text inRange:NSMakeRange(0, before.length)];
  if (replacement && ![before isEqual:replacement]) {
    // Multiline UIKit setters can notify the delegate themselves. Deliver one
    // Fabric change for both input types without becoming first responder.
    input.textInputDelegate = nil;
    input.attributedText = [[NSAttributedString alloc] initWithString:replacement attributes:input.defaultTextAttributes];
    input.textInputDelegate = delegate;
    if (![before isEqual:(input.attributedText.string ?: @"")]) [delegate textInputDidChange];
  }
  return input.attributedText.string ?: @"";
}

- (void)closeDiagnostics { [_diagnostics close]; }

- (void)stop {
  os_log(RBHMRLog(), "%{public}@ runtime.stop", _hmrTraceID);
  [self closeDiagnostics];
  [self cancelCapture];
  [self.devTools close];
  _complete = nil;
  [NSNotificationCenter.defaultCenter removeObserver:self];
  [_factory.network invalidateAndCancel];
  _factory.network = nil;
  if (_window.isKeyWindow) [self show:NO];
  _window.hidden = YES;
  [_root.surface stop];
  [_root removeFromSuperview];
  _root = nil;
  _window.rootViewController = nil;
  _window.windowScene = nil;
  _window = nil;
  // RCTHost invalidates its RCTInstance on deallocation in RN 0.88.2.
  _factory.rootViewFactory.reactHost = nil;
  _factory = nil;
  os_log(RBHMRLog(), "%{public}@ runtime.detached", _hmrTraceID);
}

@end

id<RBSessionRuntime> RBMakeReactRuntime(UIWindow *base, NSURL *url, NSString *component, RBStorage *storage) {
  RBReactRuntime *runtime = [RBReactRuntime new];
  runtime.base = base;
  runtime.url = url;
  runtime.component = component;
  runtime.storage = storage;
  return runtime;
}
