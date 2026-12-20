package rnbox.template;

final class RNBoxPress {
  private static native int abi();
  static native boolean binding(long runtime, String epoch, boolean install);
  private static native boolean emit(Object emitter, Object map, int category, long time,
      Object check, String epoch, String nonce);

  static boolean linked() {
    try {
      System.loadLibrary("rnboxpress");
      return abi() == 1;
    } catch (LinkageError | RuntimeException unavailable) {
      return false;
    }
  }
}
