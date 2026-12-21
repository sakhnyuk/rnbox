package rnbox.template;

import android.os.SystemClock;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReadableArray;
import com.facebook.react.bridge.ReadableMap;
import com.facebook.react.modules.network.NetworkingModule;
import java.lang.ref.WeakReference;
import java.util.*;
import java.util.concurrent.atomic.AtomicBoolean;
import okhttp3.*;
import org.json.JSONArray;
import org.json.JSONObject;

public final class RNBoxNetwork {
  // A fast branch only. Authority comes from the exact activation on this thread.
  public static volatile int active;
  private static final ThreadLocal<Frame> local = new ThreadLocal<>();
  private static synchronized void count(int delta) { active += delta; }

  private final ReactApplicationContext context;
  private final List<?> routes;
  private final Route[] compiled;
  private final Map<Long, Permit> pending = new LinkedHashMap<>();
  private RNBoxMetrics.Witness previous;
  private volatile NetworkingModule original;
  private long last;

  RNBoxNetwork(ReactApplicationContext context, Object policy) {
    this.context = context;
    routes = (List<?>) ((Map<?, ?>) policy).get("routes");
    compiled = new Route[routes.size()];
  }

  List<String> measures() {
    try {
      if (NetworkingModule.class.getField("rnboxTraceABI").getInt(null) == 1 &&
          context.getNativeModulesMessageQueueThread() != null) return RNBoxMetrics.measures();
    } catch (ReflectiveOperationException | LinkageError | RuntimeException ignored) {}
    return Collections.emptyList();
  }

  static final class Route {
    private final String origin, template;
    private final String[] path;
    private final List<?> methods;
    final boolean request, response;

    Route(Map<?, ?> rule) {
      origin = (String) rule.get("origin");
      template = (String) rule.get("path");
      path = template.split("/", -1);
      methods = (List<?>) rule.get("methods");
      request = direction(rule.get("request"));
      response = direction(rule.get("response"));
    }

    private static boolean direction(Object fields) {
      return !((List<?>) ((Map<?, ?>) fields).get("pointers")).isEmpty();
    }

    boolean current(Map<?, ?> rule) {
      return origin.equals(rule.get("origin")) && template.equals(rule.get("path")) &&
          methods == rule.get("methods") && request == direction(rule.get("request")) &&
          response == direction(rule.get("response"));
    }

    private static boolean parameter(String url, int start, int end) {
      int length = end - start;
      if (length < 1 || length > 128 || (length == 1 && url.charAt(start) == '.') ||
          (length == 2 && url.startsWith("..", start))) return false;
      for (int i = start; i < end; i++) {
        char c = url.charAt(i);
        if (!(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' ||
            c == '.' || c == '_' || c == '~' || c == '-')) return false;
      }
      return true;
    }

    boolean matches(String method, String url) {
      if (!methods.contains(method) || url.length() > 8192 || !url.startsWith(origin)) return false;
      int end = url.indexOf('?');
      if (end < 0) end = url.length();
      for (int i = 0; i < url.length(); i++) {
        char c = url.charAt(i);
        if (c <= 32 || c == 127 || c == '#' || c == '\\' || (i > end && c == ';')) return false;
      }
      // Match the original spelling without allocating or decoding URL segments.
      int pos = origin.length();
      if (pos == end) return template.equals("/");
      if (end - pos > 512) return false;
      for (int i = 1; i < path.length; i++) {
        if (pos >= end || url.charAt(pos) != '/') return false;
        int start = ++pos;
        while (pos < end && url.charAt(pos) != '/') pos++;
        String part = path[i];
        if (part.startsWith(":")) {
          if (!parameter(url, start, pos)) return false;
        } else if (pos - start != part.length() || !url.startsWith(part, start)) return false;
      }
      return pos == end;
    }
  }

  static final class Permit {
    final Map<String, ?> fields;
    final WeakReference<RNBoxTrace> scope;
    final String epoch;
    final Route route;
    final long deadline;
    volatile boolean revoked;
    boolean overlapping;
    volatile RNBoxMetrics.Witness prior;
    boolean entered, used, sealed;
    long rid = -1;
    int assigned;
    volatile RNBoxMetrics metrics;

    Permit(RNBoxTrace owner, Map<String, ?> fields, Route route, long deadline) {
      this.fields = fields;
      scope = new WeakReference<>(owner);
      epoch = (String) fields.get("epoch");
      this.route = route;
      this.deadline = deadline;
    }

    boolean live() {
      RNBoxTrace owner = scope.get();
      return !revoked && owner != null && SystemClock.elapsedRealtime() < deadline && owner.live(epoch);
    }

    void discard() {
      revoked = true;
      prior = null;
      if (metrics != null) metrics.clear();
      metrics = null;
    }
  }

  // Both queue markers are submitted from synchronous JS control. The
  // callback can run before queued dispatch, but a later replay cannot pass
  // the end marker. Neither marker alone identifies a call.
  synchronized boolean open(RNBoxTrace owner, Map<String, ?> fields, long deadline) {
    long attempt = (Long) fields.get("attempt");
    long index = (Long) fields.get("routeIndex");
    if (attempt <= last || pending.size() >= 32 || index < 0 || index >= routes.size() || index >= compiled.length) return false;
    Map<?, ?> rule = (Map<?, ?>) routes.get((int) index);
    if (!(rule.get("extensions") instanceof List) || !((List<?>) rule.get("extensions")).contains("transport")) return false;
    NetworkingModule module = context.getNativeModule(NetworkingModule.class);
    if (module == null || module.getClass() != NetworkingModule.class || (original != null && original != module)) return false;
    original = module;
    Route route = compiled[(int) index];
    if (route == null || !route.current(rule)) compiled[(int) index] = route = new Route(rule);
    Permit p = new Permit(owner, fields, route, deadline);
    last = attempt;
    if (!p.live() || !context.getNativeModulesMessageQueueThread().runOnQueue(() -> {
      synchronized (this) { p.entered = p.live(); }
    })) return false;
    // Only adjacent, non-overlapping permits can establish reuse. The
    // previous drain is consumed even when this dispatch later fails.
    if (pending.isEmpty()) {
      p.prior = previous;
    } else {
      p.overlapping = true;
      for (Permit other : pending.values()) {
        other.overlapping = true;
        other.prior = null;
      }
    }
    previous = null;
    pending.put(attempt, p);
    return true;
  }

  synchronized boolean confirm(Map<String, ?> fields) {
    Permit p = pending.get(fields.get("attempt"));
    if (p == null || p.rid >= 0 || !p.live()) return false;
    p.rid = (Long) fields.get("rid");
    if (!context.getNativeModulesMessageQueueThread().runOnQueue(() -> {
      synchronized (this) {
        if (!p.used || p.assigned != p.rid || p.metrics == null || !p.live()) p.discard();
        p.sealed = true;
      }
    })) {
      p.discard();
      return false;
    }
    return true;
  }

  synchronized boolean revoke(Map<String, ?> fields) {
    Permit p = pending.remove(fields.get("attempt"));
    if (p == null) return false;
    p.discard();
    return true;
  }

  synchronized void clear() {
    previous = null;
    for (Permit p : pending.values()) p.discard();
    pending.clear();
    last = 0;
  }

  synchronized void sweep() {
    if (previous != null && !previous.live()) previous = null;
    Iterator<Permit> it = pending.values().iterator();
    while (it.hasNext()) {
      Permit p = it.next();
      if (!p.live() || (p.metrics != null && p.metrics.expired())) {
        p.discard();
        it.remove();
      }
    }
  }

  synchronized String drain() throws Exception {
    sweep();
    JSONArray output = new JSONArray();
    RNBoxMetrics.Witness candidate = null;
    Iterator<Permit> it = pending.values().iterator();
    while (it.hasNext()) {
      Permit p = it.next();
      if (!p.sealed || p.metrics == null || !p.live()) continue;
      JSONObject section = p.metrics.result();
      if (section == null) continue;
      JSONObject value = new JSONObject();
      for (String key : new String[]{"captureId", "generation", "epoch", "attempt"}) value.put(key, p.fields.get(key));
      value.put("rid", p.rid).put("section", section);
      // 32 fixed slots, including the outer envelope. Only ASCII enums,
      // numbers and canonical UUIDs are emitted.
      if (p.live() && !p.metrics.expired() && value.toString().length() <= 8190) {
        output.put(value);
        if (!p.overlapping && "ready".equals(section.getString("state"))) candidate = p.metrics.witness();
      }
      p.discard();
      it.remove();
    }
    String batch = output.toString();
    if (batch != null && candidate != null) previous = candidate;
    return batch;
  }

  private static final class Frame {
    final Permit permit;
    final NetworkingModule module;
    final ReadableMap data;
    final boolean incremental;
    boolean consumed;
    Frame(Permit p, NetworkingModule n, ReadableMap data, boolean incremental) {
      permit = p; module = n; this.data = data; this.incremental = incremental;
    }
  }

  private synchronized Frame select(Map<String, ?> fields, NetworkingModule module, String method,
                                    String url, double id, ReadableMap data, boolean incremental) {
    if (fields == null || !(fields.get("attempt") instanceof Long)) return null;
    Permit p = pending.get(fields.get("attempt"));
    if (p == null || p.used || !p.entered || p.sealed || !p.fields.equals(fields) || !p.live()) return null;
    p.used = true;
    if (data == null || id < 1 || id != (int) id || !context.isOnNativeModulesQueueThread() ||
        context.getNativeModule(NetworkingModule.class) != module || !p.route.matches(method, url)) return null;
    p.assigned = (int) id;
    return new Frame(p, module, data, incremental);
  }

  void forward(Map<String, ?> fields, String method, String url, double id, ReadableArray headers,
               ReadableMap data, String type, boolean incremental, double timeout, boolean credentials) {
    NetworkingModule module = original;
    if (module == null) module = context.getNativeModule(NetworkingModule.class);
    Frame prior = local.get(), frame = null;
    try {
      if (prior != null) prior.permit.revoked = true;
      else frame = select(fields, module, method, url, id, data, incremental);
    } catch (RuntimeException | LinkageError ignored) {}
    if (frame != null) count(1);
    local.set(frame);
    try {
      module.sendRequest(method, url, id, headers, data, type, incremental, timeout, credentials);
    } finally {
      if (frame != null) count(-1);
      if (prior == null) local.remove(); else local.set(prior);
    }
  }


  private static boolean unchanged(OkHttpClient a, OkHttpClient b) {
    return a.dispatcher() == b.dispatcher() && a.connectionPool() == b.connectionPool() &&
        a.socketFactory() == b.socketFactory() && a.sslSocketFactory() == b.sslSocketFactory() &&
        a.proxy() == b.proxy() && a.proxySelector() == b.proxySelector() && a.cookieJar() == b.cookieJar() &&
        a.cache() == b.cache() && a.dns() == b.dns() && a.retryOnConnectionFailure() == b.retryOnConnectionFailure() &&
        a.followRedirects() == b.followRedirects() && a.followSslRedirects() == b.followSslRedirects() &&
        a.certificatePinner().equals(b.certificatePinner()) && a.hostnameVerifier() == b.hostnameVerifier() &&
        a.callTimeoutMillis() == b.callTimeoutMillis() && a.connectTimeoutMillis() == b.connectTimeoutMillis() &&
        a.writeTimeoutMillis() == b.writeTimeoutMillis() && a.readTimeoutMillis() == b.readTimeoutMillis() &&
        a.interceptors().equals(b.interceptors()) && a.networkInterceptors().equals(b.networkInterceptors()) &&
        a.protocols().equals(b.protocols()) && a.connectionSpecs().equals(b.connectionSpecs()) &&
        a.authenticator() == b.authenticator() && a.proxyAuthenticator() == b.proxyAuthenticator();
  }

  private static boolean direct(StackTraceElement[] stack) {
    String name = NetworkingModule.class.getName();
    if (stack.length < 4 || !name.equals(stack[1].getClassName()) ||
        !"sendRequestInternalReal".equals(stack[1].getMethodName())) return false;
    int i = 2;
    while (i < stack.length && name.equals(stack[i].getClassName()) &&
        "sendRequestInternal".equals(stack[i].getMethodName())) i++;
    return i + 1 < stack.length && name.equals(stack[i].getClassName()) &&
        "sendRequest".equals(stack[i].getMethodName()) && RNBoxNetwork.class.getName().equals(stack[i+1].getClassName()) &&
        "forward".equals(stack[i+1].getMethodName());
  }

  public static Call newCall(OkHttpClient client, Request request, NetworkingModule module, int id, ReadableMap data) {
    OkHttpClient selected = client;
    RNBoxMetrics metrics = null;
    try {
      Frame f = local.get();
      if (f != null && !f.consumed && f.module == module && f.permit.assigned == id &&
          data == f.data && Integer.valueOf(id).equals(request.tag()) && f.permit.live() &&
          direct(new Throwable().getStackTrace())) {
        f.consumed = true;
        // RN appends exactly one progress interceptor when requested. With
        // the pinned bytecode any additional interceptor belongs to the app.
        if (client.getClass() == OkHttpClient.class && client.interceptors().isEmpty() &&
            client.networkInterceptors().size() == (f.incremental ? 1 : 0) &&
            client.authenticator() == Authenticator.NONE && client.proxyAuthenticator() == Authenticator.NONE &&
            f.permit.route.matches(request.method(), request.url().toString())) {
          RNBoxMetrics observation = new RNBoxMetrics(f.permit);
          okhttp3.EventListener.Factory factory = client.eventListenerFactory();
          AtomicBoolean used = new AtomicBoolean();
          WeakReference<Request> expected = new WeakReference<>(request);
          OkHttpClient copy = client.newBuilder().eventListenerFactory(call -> {
            okhttp3.EventListener previous = factory.create(call);
            try {
              if (used.compareAndSet(false, true) && call.request() == expected.get() && observation.attach(call))
                return new RNBoxMetrics.Listener(previous, observation);
            } catch (RuntimeException | LinkageError ignored) {}
            return previous;
          }).build();
          if (unchanged(client, copy)) {
            f.permit.metrics = metrics = observation;
            selected = copy;
          }
        }
      }
    } catch (RuntimeException | LinkageError ignored) {}
    // The original factory and newCall execute outside observer recovery.
    Call result = selected.newCall(request);
    if (metrics != null) metrics.verify(result);
    return result;
  }
}
