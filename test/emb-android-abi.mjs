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
      public boolean isOnNativeModulesQueueThread(){return true;}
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
        var rule = Map.of("origin","https://example.org","methods",List.of("GET"),"path","/tasks/:id",
          "extensions",List.of("transport"),"request",Map.of("pointers",List.of()),"response",Map.of("pointers",List.of("/id")));
        return Map.of("networkInspector",Map.of("routes",List.of(rule)));
      }
    }`);
  add('com.facebook.react.modules.network', 'NetworkingModule', `
    import com.facebook.react.bridge.*;
    import okhttp3.*;
    import ${namespace}.RNBoxNetwork;
    public class NetworkingModule implements NativeModule {
      public static final int rnboxTraceABI = 1;
      public int calls, callbacks, factories, status = 200;
      public boolean fail;
      public ReadableMap body;
      public ReadableArray headers;
      okhttp3.EventListener listener;
      final OkHttpClient client = new OkHttpClient.Builder().eventListenerFactory(call -> {
        factories++;
        return listener = new okhttp3.EventListener() {
          public void callEnd(Call c) {callbacks++; if(fail)throw new IllegalStateException("client exception");}
        };
      }).build();
      public void sendRequest(String method, String url, double id, ReadableArray h, ReadableMap d,
                              String type, boolean incremental, double timeout, boolean credentials) {
        calls++;
        assert method.equals("GET") && headers == h && body == d && type.equals("text");
        assert !incremental && credentials && timeout == 735;
        sendRequestInternalReal(url, (int) id, d);
      }
      private void sendRequestInternalReal(String url, int id, ReadableMap data) {
        Request req = new Request.Builder().url(url).tag(id).build();
        Call c = RNBoxNetwork.newCall(client, req, this, id, data);
        // Drive the actual listener created by OkHttp without executing a request.
        var l = ((okhttp3.internal.connection.RealCall)c).getEventListener$okhttp();
        l.callStart(c);
        l.requestHeadersStart(c);
        l.requestHeadersEnd(c,req);
        l.responseHeadersStart(c);
        l.responseHeadersEnd(c,new Response.Builder().code(status).protocol(Protocol.HTTP_2).message("").request(req).build());
        l.responseBodyStart(c);
        l.responseBodyEnd(c,12);
        l.callEnd(c);
      }
    }`);
  add(namespace, 'Fixture', `
    import com.facebook.react.bridge.*;
    import android.os.SystemClock;
    import org.json.*;
    import java.util.*;
    public class Fixture {
      final ReactApplicationContext context = new ReactApplicationContext();
      final RNBoxV4 trace = new RNBoxV4(context);
      final JSONObject scope = new JSONObject().put("generation",1).put("captureId",UUID.randomUUID().toString());
      String cmd(String name, JSONObject fields) {
        return trace.command(new JSONObject(fields.toString()).put("op", name).toString());
      }
      JSONObject fields() {return new JSONObject(scope.toString());}
      String signal(String name, JSONObject value) {return cmd(name,new JSONObject().put("value",value));}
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
      void confirm(int i, long rid) {assert signal("confirm",fields().put("attempt",i).put("rid",rid)).equals("true");}
      void empty() {assert cmd("drain",fields()).equals("[]");}
      JSONObject ticket(int ms) {
        return fields().put("nonce", UUID.randomUUID().toString()).put("remainingMs",ms);
      }
      void press() {
        var result = cmd("activate",fields().put("remainingMs",5000).put("extensions",List.of("correlation")));
        scope.put("epoch",new JSONObject(result).getString("epoch"));
        assert signal("open",permit(1)).equals("false");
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
        assert cmd("renew",fields().put("remainingMs","100")).equals("false");
        assert cmd("renew",fields().put("remainingMs",100).put("extra",1)).equals("false");
        assert cmd("renew",fields().put("generation",2).put("remainingMs",100)).equals("false");
        assert !signal("open",permit(1).put("routeIndex",1)).equals("true");
        String url = "https://example.org/tasks/101";
        for(int i=1; i<=10; i++){
          final int n=i;
          context.module.status = i==3 ? 302 : 200;
          if(i==4) context.queue.add(()->send(n,url));
          assert signal("open",permit(i)).equals("true");
          assert signal("open",permit(i)).equals("false");
          if(i==5) confirm(i,9);
          if(i!=4) context.queue.add(()->send(n,n==6 ? url+"/../101" : url));
          if(i==2) context.flush();
          if(i==7) assert signal("revoke",fields().put("attempt",i)).equals("true");
          else if(i!=5) confirm(i,i==8?10:9);
          if(i==9) SystemClock.now = 2000;
          context.flush();
          if(i==9) break;
          if(i<=3) {
            JSONArray a = new JSONArray(cmd("drain",fields()));
            assert a.length()==1 : i+" "+a;
            System.out.println(a.getJSONObject(0));
          }
          empty();
        }
        assert cmd("renew",fields().put("remainingMs",3000)).equals("false");
        assert cmd("drain",fields()).equals("false");
        scope.remove("epoch");
        activate();
        context.module.fail=true;
        try {send(100,url); throw new AssertionError();} catch(IllegalStateException expected) {
          assert expected.getMessage().equals("client exception");
        }
        for(int i=1;i<=32;i++) assert signal("open",permit(i)).equals("true");
        assert signal("open",permit(33)).equals("false");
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
  execFileSync('javac', ['-proc:none', '-cp', cp, '-d', dir, ...files], { stdio: 'inherit' });
  const lines = execFileSync('java', ['-ea', '-cp', cp, namespace + '.Fixture'], { encoding: 'utf8' });
  const records = lines.trim().split('\n').map(line => nativeComplete.parse(JSON.parse(line)));
  assert.deepEqual(records.map(r => r.section.state), ['ready', 'ready', 'denied']);
  assert.deepEqual(records.map(r => r.attempt), [1, 2, 3]);
  assert.ok(records[0].section.transactions[0].metrics.some(m => m.counter === 'responseBodyEnd' && m.bytes === 12));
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
  add(namespace, 'RNBoxV4', `public class RNBoxV4 {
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
        var ticket = new RNBoxV4.Check();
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
