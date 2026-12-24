package dev.rnbox.embedded;

import android.os.SystemClock;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReadableMap;
import com.facebook.react.modules.network.NetworkingModule;
import java.lang.ref.WeakReference;
import java.util.*;
import java.util.concurrent.atomic.AtomicBoolean;
import okhttp3.*;
import org.json.JSONArray;
import org.json.JSONObject;

public final class RNBoxNetwork {
  // The stock module and both transport calls run on the same native modules
  // queue. A nested, repeated or mismatched dispatch voids the whole window.
  private static final ThreadLocal<Window> local = new ThreadLocal<>();
  private static final class Window {
    final WeakReference<RNBoxNetwork> owner;
    final Permit permit;
    Window(RNBoxNetwork owner, Permit permit) { this.owner = new WeakReference<>(owner); this.permit = permit; }
  }

  private final ReactApplicationContext context;
  private final Map<Long, Permit> pending = new LinkedHashMap<>();
  private RNBoxMetrics.Witness previous;
  private volatile NetworkingModule original;
  private long last;

  RNBoxNetwork(ReactApplicationContext context) {
    this.context = context;
  }

  List<String> measures() {
    try {
      if (NetworkingModule.class.getField("rnboxTraceABI").getInt(null) == 1 &&
          context.getNativeModulesMessageQueueThread() != null) return RNBoxMetrics.measures();
    } catch (ReflectiveOperationException | LinkageError | RuntimeException ignored) {}
    return Collections.emptyList();
  }

  static final class Permit {
    final long attempt;
    final WeakReference<RNBoxTrace> scope;
    final String traceId;
    final long deadline;
    volatile boolean revoked;
    boolean overlapping;
    volatile RNBoxMetrics.Witness prior;
    boolean used, sealed;
    long rid = -1;
    int assigned;
    volatile RNBoxMetrics metrics;

    Permit(RNBoxTrace owner, String traceId, long attempt, long deadline) {
      this.attempt = attempt;
      scope = new WeakReference<>(owner);
      this.traceId = traceId;
      this.deadline = deadline;
    }

    boolean live() {
      RNBoxTrace owner = scope.get();
      return !revoked && owner != null && SystemClock.elapsedRealtime() < deadline && owner.live(traceId);
    }

    void discard() {
      revoked = true;
      prior = null;
      if (metrics != null) metrics.clear();
      metrics = null;
    }
  }

  private static void clearWindow() {
    Window prior = local.get();
    if (prior != null) {
      prior.permit.revoked = true;
      local.remove();
    }
  }

  synchronized boolean open(RNBoxTrace owner, String traceId, long attempt, long deadline) {
    if (!context.isOnNativeModulesQueueThread()) return false;
    Window prior = local.get();
    boolean collision = prior != null && prior.permit.live();
    clearWindow();
    if (collision) return false;
    if (attempt <= last || pending.size() >= 32) return false;
    NetworkingModule module = context.getNativeModule(NetworkingModule.class);
    if (module == null || module.getClass() != NetworkingModule.class || (original != null && original != module)) return false;
    original = module;
    Permit p = new Permit(owner, traceId, attempt, deadline);
    last = attempt;
    if (!p.live()) return false;
    local.set(new Window(this, p));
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

  // Confirm only the unique call made in this queue interval.
  synchronized void confirm(long attempt, long rid) {
    Permit p = pending.get(attempt);
    Window window = local.get();
    local.remove();
    if (p == null || p.sealed || !p.live() || window == null || window.permit != p ||
        !context.isOnNativeModulesQueueThread()) {
      if (window != null) window.permit.revoked = true;
      if (p != null) p.discard();
      return;
    }
    p.rid = rid;
    if (!p.used || p.assigned != rid || p.metrics == null) p.discard();
    p.sealed = true;
  }

  synchronized boolean revoke(long attempt) {
    Permit p = pending.remove(attempt);
    if (p == null) return false;
    if (local.get() != null && local.get().permit == p) local.remove();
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

  synchronized String drain(int limit) throws Exception {
    sweep();
    JSONArray output = new JSONArray();
    RNBoxMetrics.Witness candidate = null;
    Iterator<Permit> it = pending.values().iterator();
    while (it.hasNext() && output.length() < limit) {
      Permit p = it.next();
      if (!p.sealed || p.metrics == null || !p.live()) continue;
      JSONObject section = p.metrics.result();
      if (section == null) continue;
      JSONObject value = new JSONObject();
      value.put("traceId", p.traceId).put("attempt", p.attempt);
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

  private synchronized Permit select(Permit p, NetworkingModule module, int id, ReadableMap data) {
    if (p.revoked || !p.live()) { local.remove(); return null; }
    if (p.used || p.sealed || data == null || id < 1 || !context.isOnNativeModulesQueueThread() ||
        context.getNativeModule(NetworkingModule.class) != module || original != module) {
      p.discard();
      return null;
    }
    p.used = true;
    p.assigned = id;
    return p;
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
    return i < stack.length && name.equals(stack[i].getClassName()) &&
        "sendRequest".equals(stack[i].getMethodName());
  }

  public static Call newCall(OkHttpClient client, Request request, NetworkingModule module, int id,
                             ReadableMap data, String method, String url, boolean incremental) {
    Window window = local.get();
    if (window == null) return client.newCall(request);
    OkHttpClient selected = client;
    RNBoxMetrics metrics = null;
    try {
      RNBoxNetwork owner = window.owner.get();
      if (owner == null) local.remove();
      Permit permit = owner == null ? null : owner.select(window.permit, module, id, data);
      if (permit != null && Integer.valueOf(id).equals(request.tag()) && direct(new Throwable().getStackTrace())) {
        // RN appends exactly one progress interceptor when requested. With
        // the pinned bytecode any additional interceptor belongs to the app.
        if (client.getClass() == OkHttpClient.class && client.interceptors().isEmpty() &&
            client.networkInterceptors().size() == (incremental ? 1 : 0) &&
            client.authenticator() == Authenticator.NONE && client.proxyAuthenticator() == Authenticator.NONE &&
            request.method().equals(method) && request.url().equals(HttpUrl.get(url))) {
          RNBoxMetrics observation = new RNBoxMetrics(permit);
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
            permit.metrics = metrics = observation;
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
