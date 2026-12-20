package rnbox.template;

import android.view.View;
import com.facebook.react.bridge.WritableNativeMap;
import com.facebook.react.uimanager.events.Event;
import com.facebook.react.uimanager.UIManagerHelper;
import com.facebook.react.views.view.ReactViewGroup;

public final class RNBoxPress {
  private static final String MANAGER = "com.facebook.react.views.view.ReactViewManager";
  public static volatile Class<?> listener;
  public static volatile boolean armed;
  private static RNBoxPress current;
  private final View view;
  private final RNBoxV4.Check check;
  private Object event;
  private Object payload;
  private boolean invalid;
  private boolean delivered;
  private boolean attempted;

  private RNBoxPress(View view, RNBoxV4.Check check) {
    this.view = view;
    this.check = check;
  }

  private static native int abi();
  static native boolean binding(long runtime, String epoch, boolean install);
  private static native boolean emit(Object emitter, Object map, int category, long time,
      Object check, String epoch, String nonce);

  static boolean linked() {
    try {
      for (String name : new String[]{MANAGER, "com.facebook.react.uimanager.events.Event",
          "com.facebook.react.fabric.events.EventEmitterWrapper"}) {
        if (Class.forName(name, false, RNBoxPress.class.getClassLoader()).getField("rnboxTraceABI").getInt(null) != 1)
          return false;
      }
      System.loadLibrary("rnboxpress");
      return abi() == 1;
    } catch (LinkageError | RuntimeException | ReflectiveOperationException unavailable) {
      return false;
    }
  }

  // 0 means the original click failed, 1 means an ordinary click, 2 means
  // the verified emitter actually accepted this ticket's map.
  static int press(View view, RNBoxV4.Check check) {
    if (current != null) current.invalid = true;
    if (current != null || check == null || !check.valid() || listener == null ||
        view.getClass() != ReactViewGroup.class) return view.callOnClick() ? 1 : 0;
    RNBoxPress frame = new RNBoxPress(view, check);
    current = frame;
    armed = true;
    try {
      if (!view.callOnClick()) return 0;
      return frame.delivered && !frame.invalid && check.valid() ? 2 : 1;
    } finally {
      armed = false;
      current = null;
    }
  }

  private static RNBoxPress frame() {
    return android.os.Looper.myLooper() == android.os.Looper.getMainLooper() ? current : null;
  }

  // Require the actual stock lambda immediately below View.callOnClick and
  // our call site immediately above. A custom forwarding listener breaks this.
  private static boolean direct(StackTraceElement[] frames) {
    for(int i=2;i+1<frames.length;i++) {
      StackTraceElement f=frames[i];
      if(!"android.view.View".equals(f.getClassName()) || !"callOnClick".equals(f.getMethodName()))continue;
      if(!RNBoxPress.class.getName().equals(frames[i+1].getClassName()) || !"press".equals(frames[i+1].getMethodName()))return false;
      if(!listener.getName().equals(frames[i-1].getClassName()) || !"onClick".equals(frames[i-1].getMethodName()))return false;
      int k=i-2;
      while(k>0 && MANAGER.equals(frames[k].getClassName()) && frames[k].getMethodName().startsWith("$r8$lambda$")) k--;
      return MANAGER.equals(frames[k].getClassName()) && "setFocusable$lambda$3".equals(frames[k].getMethodName());
    }
    return false;
  }

  public static void bind(Object value, View captured, View clicked) {
    RNBoxPress s=frame();
    if(s==null)return;
    try {
      if (s.event!=null || s.view!=captured || s.view!=clicked ||
          !value.getClass().getName().equals("com.facebook.react.views.view.ViewGroupClickEvent") ||
          !direct(new Throwable().getStackTrace())) {s.invalid=true;return;}
      Event<?> e=(Event<?>)value;
      if (e.getViewTag()!=clicked.getId() || !"topClick".equals(e.getEventName()) ||
          e.getSurfaceId() <= 0 || e.getSurfaceId() != UIManagerHelper.getSurfaceId(clicked)) {s.invalid=true;return;}
      s.event=value;
    } catch(RuntimeException | LinkageError ex) { s.invalid=true; }
  }

  public static void map(Object map, Object event) {
    RNBoxPress s=frame();
    if(s==null || s.invalid || s.event!=event)return;
    StackTraceElement[] a=new Throwable().getStackTrace();
    if(s.payload!=null || a.length<4 || !a[2].getClassName().equals("com.facebook.react.uimanager.events.FabricEventDispatcher")
        || !a[2].getMethodName().equals("dispatchEvent") || !a[3].getClassName().equals(MANAGER)
        || !a[3].getMethodName().equals("setFocusable$lambda$3") || !(map instanceof WritableNativeMap)) {
      s.invalid=true;return;
    }
    s.payload=map;
  }

  public static boolean invoke(Object emitter,String name,Object map,int category,long time) {
    RNBoxPress s=frame();
    if(s==null || s.invalid || s.attempted || map==null || s.payload!=map ||
        !"topClick".equals(name) || category!=2)return false;
    if (!s.check.valid()) return false;
    s.attempted = true;
    s.delivered = emit(emitter, map, category, time, s.check, s.check.getEpoch(), s.check.getNonce());
    return s.delivered;
  }

}
