package dev.rnbox.embedded;

import com.google.gson.JsonObject;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.List;

// Run with assertions enabled against the compiled Debug classes via peer.mjs.
public final class WireTest {
  private static Origin origin(String authority, boolean emulator) {
    return Origin.Companion.from("http://" + authority + "/index.bundle?platform=android", emulator);
  }

  private static void reject(Runnable operation) {
    try {
      operation.run();
      throw new AssertionError("Expected invalid wire data");
    } catch (Exception expected) {}
  }

  private static void validate() {
    assert origin("localhost:4317", false).getHost().equals("127.0.0.1");
    assert origin("127.0.0.1:4317", false).getPort() == 4317;
    assert origin("[::1]:65535", false).getAuthority().equals("[::1]:65535");
    assert origin("10.0.2.2:4317", false) == null;
    Origin alias = origin("10.0.2.2:4317", true);
    assert alias.getHost().equals("10.0.2.2") && alias.getAuthority().equals("127.0.0.1:4317");
    for (String host : List.of("127.1", "0127.0.0.1", "1.2.3.999", "abc.def.1", "127.0.0.2",
        "0x7f000001", "2130706433", "127.0.0.1.", "192.168.1.2", "10.0.3.2", "localhost.",
        "user@localhost", "localhost%00", "[::ffff:127.0.0.1]", "localhost\\@localhost"))
      assert origin(host + ":4317", true) == null : host;
    for (String authority : List.of("localhost", "localhost:0", "localhost:080", "localhost:65536",
        "localhost:1#fragment", "localhost:1:2"))
      assert origin(authority, true) == null : authority;
    for (String url : List.of("file:///index.bundle", "https://localhost:4317", "http:////localhost:4317"))
      assert Origin.Companion.from(url, true) == null;
    for (String invalid : List.of("[]", "{'version':7}", "{\"a\":1,\"a\":2}", "{}{}", "{\"x\":1e500}"))
      reject(() -> WireKt.parse(invalid, 256));
    reject(() -> WireKt.parse("{\"x\":\"😀\"}", 11));
    reject(() -> WireKt.version(WireKt.parse("{\"version\":\"7\"}", 256)));
    String project = "a".repeat(64), runtime = WireKt.uuid();
    JsonObject frame = new JsonObject(), binding = new JsonObject();
    binding.addProperty("projectId", project);
    binding.addProperty("runtime", runtime);
    binding.addProperty("targetId", WireKt.uuid());
    binding.addProperty("connectionId", WireKt.uuid());
    frame.addProperty("version", 7);
    frame.addProperty("type", "connected");
    frame.add("binding", binding);
    assert WireKt.connected(frame, project, runtime).equals(binding);
    reject(() -> WireKt.connected(frame, project, WireKt.uuid()));
    reject(() -> WireKt.connected(frame, "b".repeat(64), runtime));
    frame.addProperty("version", 6);
    reject(() -> WireKt.connected(frame, project, runtime));
    frame.addProperty("version", 7);
    binding.addProperty("extra", true);
    reject(() -> WireKt.connected(frame, project, runtime));
  }

  public static void main(String[] args) throws Exception {
    if (!WireTest.class.desiredAssertionStatus()) throw new AssertionError("Use -ea");
    validate();
    // A process-wide proxy must never receive even the first request.
    System.setProperty("http.proxyHost", "127.0.0.1");
    System.setProperty("http.proxyPort", "1");
    System.setProperty("http.nonProxyHosts", "");
    BufferedReader input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
    Channel channel = new Channel(origin("localhost:" + input.readLine(), false));
    byte[] bytes = "{\"text\":\"😀\"}".getBytes(StandardCharsets.UTF_8);
    JsonObject reply = channel.post(bytes, false);
    assert reply.get("text").getAsString().equals("😀");
    assert channel.post(bytes, true) == null;
    for (int status : List.of(307, 503, 409, 403, 426)) {
      try {
        channel.post(bytes, false);
        throw new AssertionError("Expected HTTP error");
      } catch (Exception error) {
        assert ((Status) error).getCode() == status;
      }
    }
    reject(() -> channel.post(new byte[1048577], false));
    reject(() -> channel.post(bytes, false)); // Lost acknowledgement.
    for (int i = 0; i < 5; i++) reject(() -> channel.post(bytes, false));
    long start = System.nanoTime();
    reject(() -> channel.post(bytes, true));
    long elapsed = (System.nanoTime() - start) / 1_000_000;
    assert elapsed >= 4000 && elapsed < 9000 : elapsed;
    channel.cancel();
    Channel ipv6 = new Channel(origin("[::1]:" + input.readLine(), false));
    assert ipv6.post(bytes, false) == null;
    ipv6.cancel();
  }
}
