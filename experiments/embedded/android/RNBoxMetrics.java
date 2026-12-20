package rnbox.template;

import android.os.SystemClock;
import java.io.IOException;
import java.lang.ref.WeakReference;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Proxy;
import java.util.*;
import okhttp3.*;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

// A Call can have multiple connection attempts and exchanges. Keep only
// numeric offsets and allowlisted categories until a confirmed drain.
final class RNBoxMetrics {
  static List<String> measures() {
    return Arrays.asList("dns", "connect", "tls", "send", "waitForHeaders", "headers",
        "bodyRead", "requestBody", "responseBody");
  }

  private final RNBoxNetwork.Permit permit;
  private final long start = System.nanoTime();
  private WeakReference<Call> expected;
  private boolean verified, denied, terminal, dropped, cancelled;
  private volatile boolean terminalReturned;
  private long until = Long.MAX_VALUE;
  private int count;
  private String cache = "unknown";
  private final List<Part> connections = new ArrayList<>();
  private final List<Part> exchanges = new ArrayList<>();
  private Proof proof = new Proof();

  RNBoxMetrics(RNBoxNetwork.Permit permit) { this.permit = permit; }

  synchronized boolean attach(Call call) {
    if (!permit.live() || expected != null) return false;
    expected = new WeakReference<>(call);
    return true;
  }

  synchronized void verify(Call call) {
    if (expected != null && expected.get() == call && permit.live()) verified = true;
    else clear();
  }

  synchronized void clear() {
    proof = null;
    connections.clear();
    exchanges.clear();
    expected = null;
    verified = false;
  }

  synchronized boolean expired() { return SystemClock.elapsedRealtime() >= until; }

  private void deny() {
    proof = null;
    denied = true;
    connections.clear();
    exchanges.clear();
  }

  // RNBoxNetwork is scoped to one module and clears its witness on every
  // scope change. No Call, endpoint or connection identifier crosses drains.
  static final class Witness extends WeakReference<Connection> {
    final long rule, deadline;
    final String method;
    final Protocol protocol;

    Witness(Connection connection, RNBoxNetwork.Permit permit, String method, Protocol protocol) {
      super(connection);
      rule = (Long) permit.fields.get("routeIndex");
      deadline = permit.deadline;
      this.method = method;
      this.protocol = protocol;
    }

    boolean live() { return SystemClock.elapsedRealtime() < deadline && get() != null; }
  }

  // Recognize a single successful exchange. Unexpected callbacks invalidate
  // reuse evidence only. The ordinary phase projection remains independent.
  private static final class Proof {
    String last = "", method;
    Protocol protocol;
    WeakReference<Connection> acquired;
    boolean matched, body;

    boolean accept(String name, Request request, Response response, Connection link, Witness prior) {
      String from = last;
      last = name;
      boolean beforeSetup = from.equals("callStart") || from.equals("cacheMiss");
      switch (name) {
        case "callStart": return from.isEmpty();
        case "cacheMiss": return from.equals("callStart");
        case "proxySelectStart": return beforeSetup;
        case "proxySelectEnd": return from.equals("proxySelectStart");
        case "dnsStart": return beforeSetup || from.equals("proxySelectEnd");
        case "dnsEnd": return from.equals("dnsStart");
        case "connectStart": return beforeSetup || from.equals("proxySelectEnd") || from.equals("dnsEnd");
        case "secureConnectStart": return from.equals("connectStart");
        case "secureConnectEnd": return from.equals("secureConnectStart");
        case "connectEnd": return from.equals("connectStart") || from.equals("secureConnectEnd");
        case "connectionAcquired":
          if (link == null || !(beforeSetup || from.equals("connectEnd"))) return false;
          acquired = new WeakReference<>(link);
          matched = beforeSetup && prior != null && prior.live() && link == prior.get();
          return true;
        case "requestHeadersStart": return from.equals("connectionAcquired");
        case "requestHeadersEnd":
          method = request.method();
          body = request.body() != null;
          return from.equals("requestHeadersStart");
        case "requestBodyStart": return body && from.equals("requestHeadersEnd");
        case "requestBodyEnd": return from.equals("requestBodyStart");
        case "responseHeadersStart": return from.equals(body ? "requestBodyEnd" : "requestHeadersEnd");
        case "responseHeadersEnd":
          protocol = response.protocol();
          return from.equals("responseHeadersStart") && response.isSuccessful() &&
              (protocol == Protocol.HTTP_1_1 || protocol == Protocol.HTTP_2);
        case "responseBodyStart": return from.equals("responseHeadersEnd");
        case "responseBodyEnd": return from.equals("responseBodyStart");
        case "connectionReleased":
          return from.equals("responseBodyEnd") && link != null && link == acquired.get();
        case "callEnd": return from.equals("connectionReleased");
        default: return false;
      }
    }
  }

  synchronized Witness witness() {
    if (proof == null || !proof.last.equals("callEnd") || !permit.live() || expired()) return null;
    Connection link = proof.acquired.get();
    return link == null ? null : new Witness(link, permit, proof.method, proof.protocol);
  }

  private static class Part {
    final Map<String, Long> marks = new HashMap<>();
    String outcome = "unknown", protocol = "unknown", cache = "unknown";
    boolean body;
    long sent = -1, received = -1;

    void mark(String name, long offset) {
      if (marks.put(name, offset) != null || offset < 0) throw new IllegalStateException();
    }

    private static JSONObject metric(String name) throws JSONException {
      return new JSONObject().put("name", name).put("source", "okhttp");
    }

    private void span(JSONArray metrics, String name, String from, String to) throws JSONException {
      Long a = marks.get(from), b = marks.get(to);
      if (a == null && b == null) return;
      JSONObject m = metric(name);
      if (a == null || b == null || a > b) {
        metrics.put(m.put("state", "unavailable").put("reason", a == null || b == null ? "notObserved" : "clockInvalid"));
      } else {
        metrics.put(m.put("state", "ready").put("unit", "ms").put("clock", "elapsedNanos")
            .put("from", from).put("to", to).put("startMs", a / 1e6).put("endMs", b / 1e6)
            .put("quality", name.equals("waitForHeaders") ? "proxy" : "measured"));
      }
    }

    private void size(JSONArray metrics, String side, long bytes) throws JSONException {
      if (bytes >= 0 && bytes <= 9007199254740991L)
        metrics.put(metric(side).put("state", "ready").put("unit", "bytes").put("quality", "measured")
            .put("bytes", bytes).put("counter", side + "End"));
    }

    JSONObject project(int ordinal, boolean connection) throws JSONException {
      JSONArray metrics = new JSONArray();
      JSONObject part = new JSONObject().put("ordinal", ordinal).put("outcome", outcome).put("metrics", metrics);
      if (connection) {
        span(metrics, "dns", "dnsStart", "dnsEnd");
        String end = marks.containsKey("connectFailed") ? "connectFailed" : "connectEnd";
        span(metrics, "connect", "connectStart", end);
        if (marks.containsKey(end)) span(metrics, "tls", "secureConnectStart", "secureConnectEnd");
      } else {
        String end = body ? "requestBodyEnd" : "requestHeadersEnd";
        span(metrics, "send", "requestHeadersStart", end);
        span(metrics, "waitForHeaders", end, "responseHeadersStart");
        span(metrics, "headers", "responseHeadersStart", "responseHeadersEnd");
        span(metrics, "bodyRead", "responseBodyStart", "responseBodyEnd");
        size(metrics, "requestBody", sent);
        size(metrics, "responseBody", received);
        part.put("kind", ordinal == 1 ? "initial" : "retry").put("basis", ordinal == 1 ? "firstExchange" : "retry")
            .put("protocol", protocol).put("cache", cache).put("reuse", "unknown")
            .put("connectionOrdinals", new JSONArray());
        if (metrics.length() == 0 && cache.equals("hit"))
          metrics.put(metric("send").put("state", "unavailable").put("reason", "cache"));
      }
      return part;
    }
  }

  private static Part add(List<Part> parts) {
    if (parts.size() == 8) throw new IllegalStateException();
    Part part = new Part();
    parts.add(part);
    return part;
  }

  private static Part last(List<Part> parts) { return parts.get(parts.size() - 1); }

  private boolean allowed(Call call, Request request) {
    return request.method().equals(call.request().method()) && request.url().equals(call.request().url()) &&
        permit.route.matches(request.method(), request.url().toString());
  }

  // A follow-up may fail before requestHeadersEnd. Invalidate at the
  // preceding response, including cache hits, before another lookup starts.
  private synchronized void record(Call call, String name, Request request, Response response, long bytes, Connection link) {
    if (terminal) { proof = null; return; }
    if (!verified || expected.get() != call || !permit.live()) return;
    if (proof != null && !proof.accept(name, request, response, link, permit.prior)) proof = null;
    if (name.equals("callEnd") || name.equals("callFailed")) {
      terminal = true;
      terminalReturned = name.equals("callFailed");
      until = Math.min(permit.deadline, SystemClock.elapsedRealtime() + 3000);
      expected = null;
      if (!exchanges.isEmpty() && last(exchanges).outcome.equals("unknown"))
        last(exchanges).outcome = name.equals("callEnd") ? "completed" : "failed";
      return;
    }
    if (denied) return;
    if (request != null && !allowed(call, request)) { deny(); return; }
    if (response != null) {
      int status = response.code();
      if (!allowed(call, response.request()) || response.isRedirect() || status == 401 || status == 407) {
        deny();
        return;
      }
    }
    if (++count > 64) {
      dropped = true;
      connections.clear();
      exchanges.clear();
      return;
    }
    long offset = System.nanoTime() - start;
    switch (name) {
      case "canceled": cancelled = true; break;
      case "dnsStart": add(connections).mark(name, offset); break;
      case "connectStart":
        if (connections.isEmpty() || last(connections).marks.containsKey(name)) add(connections);
        last(connections).mark(name, offset);
        break;
      case "connectFailed": case "connectEnd":
        last(connections).outcome = name.equals("connectEnd") ? "connected" : "failed";
        last(connections).mark(name, offset);
        break;
      case "dnsEnd": case "secureConnectStart": case "secureConnectEnd":
        last(connections).mark(name, offset);
        break;
      case "cacheMiss": cache = "miss"; break;
      case "cacheConditionalHit": cache = "unknown"; break;
      case "cacheHit":
        if (exchanges.isEmpty()) add(exchanges).cache = "hit";
        else last(exchanges).cache = "revalidated";
        break;
      case "requestHeadersStart":
        if (!exchanges.isEmpty() && last(exchanges).outcome.equals("unknown")) last(exchanges).outcome = "failed";
        Part tx = add(exchanges);
        tx.cache = cache;
        tx.mark(name, offset);
        break;
      case "requestHeadersEnd":
        last(exchanges).body = request.body() != null;
        last(exchanges).mark(name, offset);
        break;
      case "requestBodyEnd":
        if (permit.route.request) last(exchanges).sent = bytes;
        last(exchanges).mark(name, offset);
        break;
      case "responseHeadersEnd":
        Protocol protocol = response.protocol();
        last(exchanges).protocol = protocol == Protocol.HTTP_2 ? "http2" :
            protocol == Protocol.HTTP_1_1 || protocol == Protocol.HTTP_1_0 ? "http1" : "unknown";
        last(exchanges).mark(name, offset);
        break;
      case "responseBodyEnd":
        if (permit.route.response) last(exchanges).received = bytes;
        last(exchanges).mark(name, offset);
        break;
      case "responseHeadersStart": case "responseBodyStart":
        last(exchanges).mark(name, offset);
        break;
      case "requestFailed": case "responseFailed":
        if (!exchanges.isEmpty()) last(exchanges).outcome = "failed";
        break;
    }
  }

  synchronized JSONObject result() throws JSONException {
    if (!verified || !terminal || !terminalReturned || expired() || !permit.live()) return null;
    JSONObject section = new JSONObject().put("dropped", 0);
    if (denied) return section.put("state", "denied").put("reason", "policy");
    if (cancelled) return section.put("state", "interrupted").put("reason", "cancelled");
    if (dropped) return section.put("state", "partial").put("reason", "dropped").put("dropped", 1);
    JSONArray attempts = new JSONArray(), transactions = new JSONArray();
    int marks = 0;
    for (List<Part> parts : Arrays.asList(connections, exchanges)) {
      JSONArray target = parts == connections ? attempts : transactions;
      for (Part p : parts) {
        JSONObject item = p.project(target.length() + 1, parts == connections);
        JSONArray metrics = item.getJSONArray("metrics");
        for (int i = 0; i < metrics.length(); i++)
          marks += metrics.getJSONObject(i).has("startMs") ? 2 : 1;
        target.put(item);
      }
    }
    if (marks == 0) return section.put("state", "unavailable").put("reason", "notObserved");
    if (marks > 64) return section.put("state", "partial").put("reason", "dropped").put("dropped", 1);
    Witness prior = permit.prior;
    if (proof != null && proof.matched && prior != null && prior.live() && prior.rule == (Long) permit.fields.get("routeIndex")
        && prior.method.equals(proof.method) && prior.protocol == proof.protocol) {
      Connection link = proof.acquired.get();
      if (link != null && link == prior.get()) transactions.getJSONObject(0).put("reuse", "reused");
    }
    return section.put("state", "ready").put("connections", attempts).put("transactions", transactions);
  }

  static final class Listener extends okhttp3.EventListener {
    private final okhttp3.EventListener previous;
    private final RNBoxMetrics observation;

    Listener(okhttp3.EventListener previous, RNBoxMetrics observation) {
      this.previous = previous;
      this.observation = observation;
    }

    private void event(Call call, String name, Request request, Response response, long bytes) {
      event(call, name, request, response, bytes, null);
    }

    private void event(Call call, String name, Request request, Response response, long bytes, Connection link) {
      try { observation.record(call, name, request, response, bytes, link); }
      catch (RuntimeException | LinkageError ignored) { observation.clear(); }
    }

    @Override public void callStart(Call call) {
      event(call, "callStart", null, null, -1);
      previous.callStart(call);
    }

    @Override public void proxySelectStart(Call call, HttpUrl value1) {
      event(call, "proxySelectStart", null, null, -1);
      previous.proxySelectStart(call, value1);
    }

    @Override public void proxySelectEnd(Call call, HttpUrl value1, List<Proxy> value2) {
      event(call, "proxySelectEnd", null, null, -1);
      previous.proxySelectEnd(call, value1, value2);
    }

    @Override public void dnsStart(Call call, String value1) {
      event(call, "dnsStart", null, null, -1);
      previous.dnsStart(call, value1);
    }

    @Override public void dnsEnd(Call call, String value1, List<InetAddress> value2) {
      event(call, "dnsEnd", null, null, -1);
      previous.dnsEnd(call, value1, value2);
    }

    @Override public void connectStart(Call call, InetSocketAddress value1, Proxy value2) {
      event(call, "connectStart", null, null, -1);
      previous.connectStart(call, value1, value2);
    }

    @Override public void secureConnectStart(Call call) {
      event(call, "secureConnectStart", null, null, -1);
      previous.secureConnectStart(call);
    }

    @Override public void secureConnectEnd(Call call, Handshake value1) {
      event(call, "secureConnectEnd", null, null, -1);
      previous.secureConnectEnd(call, value1);
    }

    @Override public void connectEnd(Call call, InetSocketAddress value1, Proxy value2, Protocol value3) {
      event(call, "connectEnd", null, null, -1);
      previous.connectEnd(call, value1, value2, value3);
    }

    @Override public void connectFailed(Call call, InetSocketAddress value1, Proxy value2, Protocol value3, IOException value4) {
      event(call, "connectFailed", null, null, -1);
      previous.connectFailed(call, value1, value2, value3, value4);
    }

    @Override public void connectionAcquired(Call call, Connection value1) {
      event(call, "connectionAcquired", null, null, -1, value1);
      previous.connectionAcquired(call, value1);
    }

    @Override public void connectionReleased(Call call, Connection value1) {
      event(call, "connectionReleased", null, null, -1, value1);
      previous.connectionReleased(call, value1);
    }

    @Override public void requestHeadersStart(Call call) {
      event(call, "requestHeadersStart", null, null, -1);
      previous.requestHeadersStart(call);
    }

    @Override public void requestHeadersEnd(Call call, Request value1) {
      event(call, "requestHeadersEnd", value1, null, -1);
      previous.requestHeadersEnd(call, value1);
    }

    @Override public void requestBodyStart(Call call) {
      event(call, "requestBodyStart", null, null, -1);
      previous.requestBodyStart(call);
    }

    @Override public void requestBodyEnd(Call call, long value1) {
      event(call, "requestBodyEnd", null, null, value1);
      previous.requestBodyEnd(call, value1);
    }

    @Override public void requestFailed(Call call, IOException value1) {
      event(call, "requestFailed", null, null, -1);
      previous.requestFailed(call, value1);
    }

    @Override public void responseHeadersStart(Call call) {
      event(call, "responseHeadersStart", null, null, -1);
      previous.responseHeadersStart(call);
    }

    @Override public void responseHeadersEnd(Call call, Response value1) {
      event(call, "responseHeadersEnd", null, value1, -1);
      previous.responseHeadersEnd(call, value1);
    }

    @Override public void responseBodyStart(Call call) {
      event(call, "responseBodyStart", null, null, -1);
      previous.responseBodyStart(call);
    }

    @Override public void responseBodyEnd(Call call, long value1) {
      event(call, "responseBodyEnd", null, null, value1);
      previous.responseBodyEnd(call, value1);
    }

    @Override public void responseFailed(Call call, IOException value1) {
      event(call, "responseFailed", null, null, -1);
      previous.responseFailed(call, value1);
    }

    @Override public void callEnd(Call call) {
      event(call, "callEnd", null, null, -1);
      previous.callEnd(call);
      // Start the settlement clock at entry, but never publish a throwing callback.
      observation.terminalReturned = true;
    }

    @Override public void callFailed(Call call, IOException value1) {
      event(call, "callFailed", null, null, -1);
      previous.callFailed(call, value1);
    }

    @Override public void canceled(Call call) {
      event(call, "canceled", null, null, -1);
      previous.canceled(call);
    }

    @Override public void satisfactionFailure(Call call, Response value1) {
      event(call, "satisfactionFailure", null, value1, -1);
      previous.satisfactionFailure(call, value1);
    }

    @Override public void cacheHit(Call call, Response value1) {
      event(call, "cacheHit", null, value1, -1);
      previous.cacheHit(call, value1);
    }

    @Override public void cacheMiss(Call call) {
      event(call, "cacheMiss", null, null, -1);
      previous.cacheMiss(call);
    }

    @Override public void cacheConditionalHit(Call call, Response value1) {
      event(call, "cacheConditionalHit", null, value1, -1);
      previous.cacheConditionalHit(call, value1);
    }
  }
}
