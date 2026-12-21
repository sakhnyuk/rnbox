// Run against a combined Debug variant's transformed class directory.
// Pass the directory and Java package. CLASSPATH supplies OkHttp 4.9.2,
// Okio, kotlin-stdlib, org.json and Gson. No network or Android runtime.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { nativeComplete } from '@rnbox/client/embedded';
import assert from 'node:assert/strict';

const [, , classes, namespace] = process.argv;
assert.match(namespace, /^[a-zA-Z][\w]*(?:\.[a-zA-Z][\w]*)+$/);
const dir = mkdtempSync(join(tmpdir(), 'rnbox-abi-'));
const cp = [dir, classes, process.env.CLASSPATH].join(delimiter);
const files = [];
function add(pkg, name, body) {
  const path = join(dir, ...pkg.split('.'));
  mkdirSync(path, { recursive: true });
  const file = join(path, name + '.java');
  writeFileSync(file, 'package ' + pkg + ';\n' + body);
  files.push(file);
}
const bridge = 'com.facebook.react.bridge';
try {
  add('android.os', 'SystemClock', 'public class SystemClock {public static volatile long now; public static long elapsedRealtime(){return now;}}');
  add('android.util', 'JsonToken', 'public enum JsonToken {BEGIN_ARRAY, END_ARRAY, BEGIN_OBJECT, END_OBJECT, NAME, STRING, NUMBER, BOOLEAN, NULL, END_DOCUMENT}');
  add('android.util', 'JsonReader', `public class JsonReader implements java.io.Closeable {
    private final com.google.gson.stream.JsonReader r;
    public JsonReader(java.io.Reader in) {r = new com.google.gson.stream.JsonReader(in);}
    public JsonToken peek() throws Exception {return JsonToken.valueOf(r.peek().name());}
    public void close() throws java.io.IOException {r.close();}
    public boolean hasNext() throws Exception {return r.hasNext();}
    public String nextString() throws Exception {return r.nextString();}
    public String nextName() throws Exception {return r.nextName();}
    public void beginArray() throws Exception {r.beginArray();}
    public void endArray() throws Exception {r.endArray();}
    public void beginObject() throws Exception {r.beginObject();}
    public void endObject() throws Exception {r.endObject();}
  }`);
  for (const name of ['ReadableArray', 'ReadableMap', 'NativeModule']) add(bridge, name, `public interface ${name} {}`);
  add(bridge, 'JavaScriptContextHolder', 'public class JavaScriptContextHolder {public long get(){return 1;}}');
  add(bridge + '.queue', 'MessageQueueThread', 'public interface MessageQueueThread {boolean runOnQueue(Runnable r);}');
  add(bridge, 'ReactApplicationContext', `
    import com.facebook.react.bridge.queue.MessageQueueThread;
    import com.facebook.react.modules.network.NetworkingModule;
    public class ReactApplicationContext {
      public final NetworkingModule module = new NetworkingModule();
      public final java.util.Queue<Runnable> queue = new java.util.ArrayDeque<>();
      public void flush(){while(!queue.isEmpty()) queue.remove().run();}
      public MessageQueueThread getNativeModulesMessageQueueThread(){return queue::add;}
      public NativeModule getNativeModule(Class<?> type){return module;}
      public JavaScriptContextHolder getJavaScriptContextHolder(){return new JavaScriptContextHolder();}
      public boolean nativeQueue = true;
      public boolean isOnNativeModulesQueueThread(){return nativeQueue;}
      public boolean isOnJSQueueThread(){return true;}
      public boolean hasActiveReactInstance(){return true;}
      public boolean runOnJSQueueThread(Runnable r){r.run();return true;}
    }`);
  // Stub only the JSI rendezvous. The actual compiled Kotlin controls the
  // ticket lifetime on both sides of the Android UI queue.
  add(namespace, 'RNBoxPress', `public class RNBoxPress {
    static String active;
    public static boolean linked(){return true;}
    public static boolean binding(long runtime,String epoch,boolean install){
      if(install && active!=null)return false;
      if(!install)assert epoch.equals(active);
      active = install ? epoch : null;
      return true;
    }
  }`);
  add(namespace, 'RNBoxConnection', `
    import java.util.*;
    public class RNBoxConnection {
      public static final RNBoxConnection INSTANCE = new RNBoxConnection();
      public Map<String,Object> getPolicy(){
        var rule = Map.of("origin","https://example.org","methods",List.of("GET","PATCH"),"path","/tasks/:id",
          "extensions",List.of("transport"),"request",Map.of("pointers",List.of()),"response",Map.of("pointers",List.of("/id")));
        var other = new HashMap<String,Object>(rule);
        other.put("path","/other/:id");
        return Map.of("networkInspector",Map.of("routes",List.of(rule,other)));
      }
    }`);
  add('com.facebook.react.modules.network', 'NetworkingModule', `
    import com.facebook.react.bridge.*;
    import okhttp3.*;
    import ${namespace}.RNBoxNetwork;
    public class NetworkingModule implements NativeModule {
      public static final int rnboxTraceABI = 1;
      public int calls, callbacks, factories, status = 200;
      public int acquired, released;
      public String mode = "";
      public Connection connection;
      public Protocol protocol = Protocol.HTTP_2;
      public static class Link implements Connection {
        public boolean equals(Object x){return x instanceof Link;}
        public int hashCode(){return 1;}
        public Route route(){throw new AssertionError();}
        public java.net.Socket socket(){throw new AssertionError();}
        public Handshake handshake(){throw new AssertionError();}
        public Protocol protocol(){throw new AssertionError();}
      }
      public boolean fail;
      public ReadableMap body;
      public ReadableArray headers;
      okhttp3.EventListener listener;
      final OkHttpClient client = new OkHttpClient.Builder().eventListenerFactory(call -> {
        factories++;
        return listener = new okhttp3.EventListener() {
          public void connectionAcquired(Call c, Connection link){assert link == connection; acquired++;}
          public void connectionReleased(Call c, Connection link){assert link == connection || mode.equals("wrong"); released++;}
          public void callEnd(Call c) {callbacks++; if(fail)throw new IllegalStateException("client exception");}
        };
      }).build();
      public void sendRequest(String method, String url, double id, ReadableArray h, ReadableMap d,
                              String type, boolean incremental, double timeout, boolean credentials) {
        calls++;
        assert (method.equals("GET") || method.equals("PATCH")) && headers == h && body == d && type.equals("text");
        assert !incremental && credentials && timeout == 735;
        sendRequestInternalReal(method, url, (int) id, d);
      }
      private void sendRequestInternalReal(String method, String url, int id, ReadableMap data) {
        RequestBody payload = method.equals("PATCH") ? RequestBody.create(new byte[]{1}, null) : null;
        Request req = new Request.Builder().url(url).method(method,payload).tag(id).build();
        Call c = RNBoxNetwork.newCall(client, req, this, id, data);
        // Drive the actual listener created by OkHttp without executing a request.
        var l = ((okhttp3.internal.connection.RealCall)c).getEventListener$okhttp();
        var response = new Response.Builder().code(status).protocol(protocol).message("").request(req).build();
        if(!mode.equals("noStart")) l.callStart(c);
        if(mode.equals("conditional")) l.cacheConditionalHit(c,response);
        l.cacheMiss(c);
        if(mode.equals("setup") || mode.equals("retry")){
          var address = java.net.InetSocketAddress.createUnresolved("example.org",443);
          var proxy = java.net.Proxy.NO_PROXY;
          l.proxySelectStart(c,req.url());
          l.proxySelectEnd(c,req.url(),java.util.List.of(proxy));
          l.dnsStart(c,"example.org");
          l.dnsEnd(c,"example.org",java.util.List.of());
          if(mode.equals("retry")){
            l.connectStart(c,address,proxy);
            l.connectFailed(c,address,proxy,null,new java.io.IOException());
          }
          l.connectStart(c,address,proxy);
          l.secureConnectStart(c);
          l.secureConnectEnd(c,null);
          l.connectEnd(c,address,proxy,protocol);
        }
        if(connection!=null && !mode.equals("noAcquire")) l.connectionAcquired(c,connection);
        if(mode.equals("duplicate")) l.connectionAcquired(c,connection);
        if(mode.equals("early")) l.connectionReleased(c,connection);
        if(mode.equals("exchange")){
          l.requestHeadersStart(c);
          l.requestHeadersEnd(c,req);
          l.requestFailed(c,new java.io.IOException());
        }
        l.requestHeadersStart(c);
        l.requestHeadersEnd(c,req);
        if(payload!=null && !mode.equals("noSend")){l.requestBodyStart(c); l.requestBodyEnd(c,1);}
        l.responseHeadersStart(c);
        l.responseHeadersEnd(c,response);
        l.responseBodyStart(c);
        if(!mode.equals("noBody")) l.responseBodyEnd(c,12);
        if(mode.equals("cache")) l.cacheHit(c,response);
        if(mode.equals("cancel")) l.canceled(c);
        if(mode.equals("overflow")) for(int n=0;n<65;n++) l.cacheMiss(c);
        if(connection!=null && !mode.equals("noRelease") && !mode.equals("early"))
          l.connectionReleased(c,mode.equals("wrong") ? new Link() : connection);
        if(mode.equals("doubleRelease")) l.connectionReleased(c,connection);
        if(mode.equals("failure")) l.callFailed(c,new java.io.IOException()); else l.callEnd(c);
      }
    }`);
  add(namespace, 'Fixture', `
    import com.facebook.react.bridge.*;
    import android.os.SystemClock;
    import org.json.*;
    import java.util.*;
    public class Fixture {
      final ReactApplicationContext context = new ReactApplicationContext();
      final RNBoxTrace trace = new RNBoxTrace(context);
      final JSONObject scope = new JSONObject().put("generation",1).put("captureId",UUID.randomUUID().toString());
      String cmd(String name, JSONObject fields) {
        return trace.command(new JSONObject(fields.toString()).put("op", name).toString());
      }
      JSONObject fields() {return new JSONObject(scope.toString());}
      String signal(String name, JSONObject value) {return cmd(name,new JSONObject().put("value",value));}
      String reserve(JSONObject v) {
        return Boolean.toString(trace.open(v.getString("captureId"),v.getDouble("generation"),v.getString("epoch"),
            v.getDouble("attempt"),v.getDouble("routeIndex"),v.getDouble("remainingMs")));
      }
      JSONObject permit(int i) {return fields().put("attempt",i).put("routeIndex",0).put("remainingMs",5000);}
      void activate() {
        var result = cmd("activate",fields().put("remainingMs",5000).put("extensions",List.of("transport")));
        scope.put("epoch",new JSONObject(result).getString("epoch"));
      }
      void send(int i, String url) {
        var module = context.module;
        module.body = new ReadableMap(){};
        module.headers = new ReadableArray(){};
        int before = module.calls;
        trace.forward(permit(i).toString(),"GET",url,9,module.headers,module.body,"text",false,735,true);
        assert module.calls == before+1 && module.callbacks == module.calls && module.factories == module.calls;
      }
      void confirm(int i, long rid) {
        String capture = scope.getString("captureId"), epoch = scope.getString("epoch");
        context.queue.add(() -> trace.confirm(capture,1,epoch,i,rid));
      }
      void empty() {assert cmd("drain",fields().put("limit",32)).equals("[]");}
      void routes() throws Exception {
        var rule = new HashMap<String,Object>();
        String host = "https://example.org";
        rule.put("origin",host);
        rule.put("path","/tasks/:id");
        rule.put("methods",List.of("GET"));
        rule.put("extensions",List.of("transport"));
        rule.put("request",Map.of("pointers",List.of()));
        rule.put("response",Map.of("pointers",List.of("/id")));
        var network = new RNBoxNetwork(context,Map.of("routes",List.of(rule)));
        var field = RNBoxNetwork.class.getDeclaredField("pending");
        field.setAccessible(true);
        var pending = (Map<?,?>) field.get(network);
        var permit = new HashMap<String,Object>();
        permit.put("routeIndex",0L);
        permit.put("epoch",scope.getString("epoch"));
        java.util.function.LongFunction<RNBoxNetwork.Route> open = i -> {
          permit.put("attempt",i);
          if (!network.open(trace,Map.copyOf(permit),5000)) return null;
          return ((RNBoxNetwork.Permit) pending.get(i)).route;
        };
        var original = open.apply(1);
        assert original.matches("GET",host+"/tasks/aZ09._~-?q=a/b");
        assert original.matches("GET",host+"/tasks/"+"a".repeat(128));
        for (String id : List.of("",".","..","1/","1/x","é","%20","a:b","1#f","1?x;y","a".repeat(129)))
          assert !original.matches("GET",host+"/tasks/"+id) : id;
        assert !original.matches("GET",host+".com/tasks/1");
        assert !original.matches("GET",host+"/tasks2/1");
        assert open.apply(2) == original;
        rule.put("extensions",List.of("correlation"));
        assert open.apply(3) == null;
        rule.put("extensions",List.of("transport"));
        rule.put("methods",List.of("POST"));
        assert !open.apply(4).matches("GET",host+"/tasks/1");
        rule.put("response",Map.of("pointers",List.of()));
        assert !open.apply(5).response;
        rule.put("path","/");
        var root = open.apply(6);
        assert root.matches("POST",host) && root.matches("POST",host+"/") && root.matches("POST",host+"?q=/");
        assert !root.matches("POST",host+"//") && !root.matches("POST",host+"/tasks/1");
        network.clear();
        context.flush();
      }
      JSONObject ticket(int ms) {
        return fields().put("nonce", UUID.randomUUID().toString()).put("remainingMs",ms);
      }
      void press() {
        var result = cmd("activate",fields().put("remainingMs",5000).put("extensions",List.of("correlation")));
        scope.put("epoch",new JSONObject(result).getString("epoch"));
        assert reserve(permit(1)).equals("false");
        assert signal("arm",ticket(25)).equals("false");
        trace.attach();
        assert signal("arm",ticket(120001)).equals("false");
        var a=ticket(25);
        assert signal("arm",a).equals("true");
        SystemClock.now+=25;
        assert trace.ticket(a.toString())==null;
        assert signal("arm",a).equals("false");
        var b=ticket(25);
        assert signal("arm",b).equals("true");
        assert trace.ticket(new JSONObject(b.toString()).put("remainingMs",24).toString())==null;
        var queued=trace.ticket(b.toString());
        assert queued!=null && queued.valid();
        assert trace.ticket(b.toString())==null;
        SystemClock.now+=25;
        assert !queued.valid() && !queued.consume();
        var c=ticket(25);
        var d=ticket(25);
        assert signal("arm",c).equals("true") && signal("arm",d).equals("true");
        assert trace.ticket(c.toString())==null;
        var checked=trace.ticket(d.toString());
        assert checked!=null && checked.consume() && !checked.consume();
        trace.retire();
        assert !checked.valid();
        assert cmd("close",fields()).equals("true");
        assert RNBoxPress.active==null;
        scope.remove("epoch");
      }
      void run() throws Exception {
        press();
        SystemClock.now=0;
        activate();
        routes();
        assert cmd("renew",fields().put("remainingMs","100")).equals("false");
        assert cmd("renew",fields().put("remainingMs",100).put("extra",1)).equals("false");
        assert cmd("renew",fields().put("generation",2).put("remainingMs",100)).equals("false");
        assert signal("open",permit(1)).equals("false");
        for(String key: List.of("attempt","routeIndex","generation","remainingMs"))
          for(double value: new double[]{-1,0.5,9007199254740992.0})
            assert reserve(permit(1).put(key,value)).equals("false");
        assert reserve(permit(1).put("remainingMs",0)).equals("false");
        assert reserve(permit(1).put("remainingMs",300001)).equals("false");
        assert reserve(permit(1).put("routeIndex",2)).equals("false");
        String url = "https://example.org/tasks/101";
        for(int i=1; i<=10; i++){
          final int n=i;
          context.module.status = i==3 ? 302 : 200;
          if(i==4) context.queue.add(()->send(n,url));
          assert reserve(permit(i)).equals("true");
          assert reserve(permit(i)).equals("false");
          if(i==5) confirm(i,9);
          if(i!=4) context.queue.add(()->send(n,n==6 ? url+"/../101" : url));
          if(i==2) {
            context.flush();
            String capture = scope.getString("captureId"), epoch = scope.getString("epoch");
            assert signal("confirm",fields().put("attempt",i).put("rid",9)).equals("false");
            trace.confirm("other",1,epoch,i,9);
            trace.confirm(capture,2,epoch,i,9);
            trace.confirm(capture,1,"other",i,9);
            trace.confirm(capture,1,epoch,i+0.5,9);
            trace.confirm(capture,1,epoch,i,9.5);
            context.nativeQueue=false;
            trace.confirm(capture,1,epoch,i,9);
            context.nativeQueue=true;
            empty();
          }
          if(i==7) {
            confirm(i,9);
            assert signal("revoke",fields().put("attempt",i)).equals("true");
          }
          else if(i!=5) confirm(i,i==8?10:9);
          if(i==9) SystemClock.now = 2000;
          context.flush();
          if(i==9) break;
          if(i<=3) {
            JSONArray a = new JSONArray(cmd("drain",fields().put("limit",32)));
            assert a.length()==1 : i+" "+a;
            System.out.println(a.getJSONObject(0));
          }
          empty();
        }
        assert cmd("renew",fields().put("remainingMs",3000)).equals("false");
        assert cmd("drain",fields().put("limit",32)).equals("false");
        scope.remove("epoch");
        activate();
        context.module.fail=true;
        try {send(100,url); throw new AssertionError();} catch(IllegalStateException expected) {
          assert expected.getMessage().equals("client exception");
        }
        for(int i=1;i<=32;i++) assert reserve(permit(i)).equals("true");
        assert reserve(permit(33)).equals("false");
        SystemClock.now+=1500;
        assert cmd("renew",fields().put("remainingMs",300000)).equals("true");
        SystemClock.now+=1500;
        assert cmd("renew",fields().put("remainingMs",300000)).equals("true");
        SystemClock.now+=1500;
        assert cmd("renew",fields().put("remainingMs",300000)).equals("true");
        SystemClock.now+=500;
        assert cmd("renew",fields().put("remainingMs",1)).equals("false");
        trace.invalidate();
        assert RNBoxNetwork.active == 0;
      }
      public static void main(String[] args) throws Exception {new Fixture().run();}
    }`);
  add(namespace, 'ReuseFixture', `
    import com.facebook.react.bridge.*;
    import com.facebook.react.modules.network.NetworkingModule;
    import java.util.*;
    import okhttp3.Protocol;
    import org.json.*;
    public class ReuseFixture extends Fixture {
      final NetworkingModule module = context.module;
      int attempt, route, budget = 5000;
      String method = "GET";
      @Override JSONObject permit(int i){return super.permit(i).put("routeIndex",route).put("remainingMs",budget);}
      int open() {
        assert reserve(permit(++attempt)).equals("true");
        context.flush();
        return attempt;
      }
      void finish(int i) {
        module.body = new ReadableMap(){};
        module.headers = new ReadableArray(){};
        String url = "https://example.org/" + (route==0 ? "tasks/" : "other/") + i;
        trace.forward(permit(i).toString(),method,url,i,module.headers,module.body,"text",false,735,true);
        confirm(i,i);
        context.flush();
      }
      void drain(String... expected) {
        var rows = new JSONArray(cmd("drain",fields().put("limit",32)));
        assert rows.length()==expected.length : rows;
        for(int i=0;i<rows.length();i++){
          var row = rows.getJSONObject(i);
          var section = row.getJSONObject("section");
          var result = section.getString("state");
          if(result.equals("ready")){
            var tx = section.getJSONArray("transactions");
            result = tx.getJSONObject(0).getString("reuse");
            for(int j=1;j<tx.length();j++) assert tx.getJSONObject(j).getString("reuse").equals("unknown");
            if(module.mode.equals("setup")) assert section.getJSONArray("connections").length()==1;
          }
          assert result.equals(expected[i]) : module.mode+" expected "+expected[i]+" "+row;
          System.out.println(row);
        }
        empty();
      }
      void sample(String expected) {finish(open()); drain(expected);}
      boolean revoke(int id){return signal("revoke",fields().put("attempt",id)).equals("true");}
      void check(Protocol protocol) throws Exception {
        activate();
        module.connection = new NetworkingModule.Link();
        module.protocol = protocol;
        module.mode = "setup";
        sample("unknown");
        module.mode = "";
        int second = open();
        assert !revoke(second-1);
        assert reserve(permit(second-1)).equals("false");
        finish(second);
        drain("reused");
        assert module.acquired==2 && module.released==2 && module.callbacks==2 && module.factories==2;
        module.connection = new NetworkingModule.Link();
        sample("unknown");
        sample("reused");
        // Clear just the weak witness deterministically, independent of GC.
        var field = RNBoxTrace.class.getDeclaredField("network");
        field.setAccessible(true);
        var previous = RNBoxNetwork.class.getDeclaredField("previous");
        previous.setAccessible(true);
        ((java.lang.ref.WeakReference<?>)previous.get(field.get(trace))).clear();
        budget=25;
        sample("unknown");
        budget=5000;
        finish(open());
        android.os.SystemClock.now+=25;
        drain("unknown");
        var held = (java.lang.ref.WeakReference<?>)previous.get(field.get(trace));
        finish(open());
        held.clear();
        drain("unknown");
        route=1; sample("unknown");
        route=0; sample("unknown");
        method="PATCH"; sample("unknown"); sample("reused");
        module.mode="noSend"; sample("unknown");
        module.mode=""; sample("unknown");
        method="GET"; sample("unknown");
        module.protocol = protocol==Protocol.HTTP_2 ? Protocol.HTTP_1_1 : Protocol.HTTP_2;
        sample("unknown");
        module.protocol = protocol;
        sample("unknown");
        module.protocol = Protocol.HTTP_1_0;
        sample("unknown");
        module.protocol = protocol;
        sample("unknown");
        module.mode="setup"; sample("unknown");
        module.mode=""; sample("reused");
        for(String mode : List.of("wrong","noStart","noAcquire","duplicate","noRelease","doubleRelease",
            "early","noBody","failure","retry","exchange","conditional","cache","cancel","overflow")){
          module.mode=mode;
          sample(mode.equals("cancel") ? "interrupted" : mode.equals("overflow") ? "partial" : "unknown");
          module.mode="";
          sample("unknown");
        }
        for(int code : new int[]{401,302,500,304}){
          module.status=code;
          sample(code==401 || code==302 ? "denied" : "unknown");
          module.status=200;
          sample("unknown");
        }
        int first=open(), next=open();
        finish(next); finish(first);
        for (int limit : new int[]{0,33}) assert cmd("drain",fields().put("limit",limit)).equals("false");
        var partial = new JSONArray(cmd("drain",fields().put("limit",1)));
        assert partial.length()==1 && partial.getJSONObject(0).getInt("attempt")==first;
        var section = partial.getJSONObject(0).getJSONObject("section");
        assert section.getJSONArray("transactions").getJSONObject(0).getString("reuse").equals("unknown");
        System.out.println(partial.getJSONObject(0));
        drain("unknown");
        sample("unknown");
        finish(open());
        finish(open());
        drain("unknown","unknown");
        sample("unknown");
        finish(open());
        assert revoke(attempt);
        empty();
        sample("unknown");
        module.fail=true;
        try {finish(open()); throw new AssertionError();} catch(IllegalStateException e){
          assert e.getMessage().equals("client exception");
        }
        module.fail=false;
        confirm(attempt,attempt);
        context.flush();
        empty();
        assert revoke(attempt);
        sample("unknown");
        sample("reused");
        assert cmd("close",fields()).equals("true");
        scope.remove("epoch");
        activate();
        sample("unknown");
        trace.invalidate();
      }
      public static void main(String[] args) throws Exception {
        new ReuseFixture().check(Protocol.HTTP_1_1);
        new ReuseFixture().check(Protocol.HTTP_2);
      }
    }`);
  execFileSync('javac', ['-proc:none', '-cp', cp, '-d', dir, ...files], { stdio: 'inherit' });
  const lines = execFileSync('java', ['-ea', '-cp', cp, namespace + '.Fixture'], { encoding: 'utf8' });
  const records = lines.trim().split('\n').map(line => nativeComplete.parse(JSON.parse(line)));
  assert.deepEqual(records.map(r => r.section.state), ['ready', 'ready', 'denied']);
  assert.deepEqual(records.map(r => r.attempt), [1, 2, 3]);
  assert.ok(records[0].section.transactions[0].metrics.some(m => m.counter === 'responseBodyEnd' && m.bytes === 12));
  const reuse = execFileSync('java', ['-ea', '-cp', cp, namespace + '.ReuseFixture'], { encoding: 'utf8' });
  const rows = reuse.trim().split('\n').map(line => nativeComplete.parse(JSON.parse(line)));
  const reused = rows.flatMap(r => r.section.transactions ?? []).filter(tx => tx.reuse === 'reused');
  for (const protocol of ['http1', 'http2']) assert.equal(reused.filter(tx => tx.protocol === protocol).length, 5);
  for (const tx of reused) assert.deepEqual(tx.connectionOrdinals, []);
  console.log('Android reuse controls passed', rows.length, 'rows,', reused.length, 'reused');
  // Load the real press helper in a fresh JVM, substituting the view and
  // ticket predicate. An invalid ticket must never become an ordinary click.
  files.length = 0;
  rmSync(join(dir, ...namespace.split('.'), 'RNBoxPress.class'));
  rmSync(join(dir, ...namespace.split('.'), 'RNBoxPress.java'));
  add('android.view', 'View', `public class View {
    public int calls;
    public Runnable action;
    public boolean clicked = true;
    public boolean callOnClick() {
      calls++;
      if (action != null) action.run();
      return clicked;
    }
  }`);
  add('com.facebook.react.views.view', 'ReactViewGroup', 'public class ReactViewGroup extends android.view.View {}');
  add(namespace, 'RNBoxTrace', `public class RNBoxTrace {
    public static class Check {
      boolean active;
      public boolean valid(){return active;}
    }
  }`);
  add(namespace, 'ClickFixture', `
    import com.facebook.react.views.view.ReactViewGroup;
    public class ClickFixture {
      public static void main(String[] args) {
        var view = new ReactViewGroup();
        var ticket = new RNBoxTrace.Check();
        RNBoxPress.listener = ClickFixture.class;
        RNBoxPress.press(view, null);
        RNBoxPress.press(view, ticket);
        assert view.calls == 0 : "unauthorized clicks: " + view.calls;
        ticket.active = true;
        int result = RNBoxPress.press(view, ticket);
        assert view.calls == 1 && result == 1;
        ticket.active = false;
        RNBoxPress.press(view, ticket);
        assert view.calls == 1;
        ticket.active = true;
        RNBoxPress.listener = null;
        assert RNBoxPress.press(view, ticket) == 1 && view.calls == 2 : "missing listener proof suppressed click";
        view.clicked = false;
        assert RNBoxPress.press(view, ticket) == 0 && view.calls == 3;
        RNBoxPress.listener = ClickFixture.class;
        var subclass = new ReactViewGroup() {};
        assert RNBoxPress.press(subclass, ticket) == 1 && subclass.calls == 1;
        var nested = new ReactViewGroup();
        view.action = () -> { assert RNBoxPress.press(nested, ticket) == 1; };
        view.clicked = true;
        assert RNBoxPress.press(view, ticket) == 1;
        assert view.calls == 4 && nested.calls == 1 && !RNBoxPress.armed;
      }
    }`);
  execFileSync('javac', ['-proc:none', '-cp', cp, '-d', dir, ...files], { stdio: 'inherit' });
  execFileSync('java', ['-ea', '-cp', cp, namespace + '.ClickFixture'], { stdio: 'inherit' });
  console.log('Android native controls passed');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
