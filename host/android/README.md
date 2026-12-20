# Android session capture

On Android 10 (API 29) or later the Debug host advertises screenshot, frame and cancelCapture. Managed and Injected share the capture implementation. Check capabilities before capture.

## Hidden surfaces

With hardware acceleration the host draws a hidden root into a separate RenderNode so transitions waiting for drawing can finish. Fabric changes and surface hiding schedule frames, including an extra frame for deferred Fragment work. The host needs a visible Activity and nonzero root size. It skips trees containing SurfaceView, over 4096 nodes or reaching depth 256.

## PNG contents

PixelCopy(Window) reads the app root region from the Activity buffer. The origin is the top left in physical pixels. Right and bottom edges are exclusive. Host controls, system UI, keyboard and separate windows are outside the captured content. Lost focus, a visible keyboard or an extra app window can prevent capture.

The server temporarily assigns the window and attempts to restore its previous owner. Editing, transitions and modal windows can prevent switching. Wait for the intended screen before requesting a stable frame. Keep the image and sidecar together. See [visual checks](../../src/visual/README.md).

## Storage

Check host.resources before creating a session. Require isolated AsyncStorage explicitly. Linked MMKV shares the process and database. Use synthetic data, avoid concurrent hooks or listeners across sessions and never delete an open database. Remove only your own keys.
