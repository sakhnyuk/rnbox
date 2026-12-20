@file:OptIn(com.facebook.react.common.annotations.UnstableReactNativeAPI::class)

package local.rnbox.host

import android.content.Context
import android.graphics.Canvas
import android.graphics.RenderNode
import android.os.Build
import android.view.SurfaceView
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.annotation.RequiresApi
import com.facebook.react.bridge.ReactContext
import com.facebook.react.bridge.UIManager
import com.facebook.react.bridge.UIManagerListener
import com.facebook.react.uimanager.UIManagerHelper
import com.facebook.react.uimanager.common.UIManagerType

// One transparent wrapper per SurfaceFragment. The React root stays INVISIBLE
// during hidden draws, including callbacks into application code.
internal class SurfaceContainer(context: Context, private val root: ViewGroup) :
    FrameLayout(context), UIManagerListener {
    private val frames = HiddenFrames()
    private var manager: UIManager? = null

    init {
        descendantFocusability = FOCUS_BLOCK_DESCENDANTS
        addView(root)
    }

    fun observe(context: ReactContext) {
        if (Build.VERSION.SDK_INT < 29) return
        manager = UIManagerHelper.getUIManager(context, UIManagerType.FABRIC)
        manager?.addUIManagerEventListener(this)
        changed()
    }

    fun close() {
        manager?.removeUIManagerEventListener(this)
        manager = null
        frames.stop()
    }

    fun showRoot(visible: Boolean) {
        if (visible == (root.visibility == VISIBLE)) return
        // Disable focus before clearing it to prevent a hidden editor from
        // reclaiming it. Restore normal focus handling before visibility callbacks.
        descendantFocusability = if (visible) FOCUS_BEFORE_DESCENDANTS else FOCUS_BLOCK_DESCENDANTS
        if (!visible) root.clearFocus()
        root.visibility = if (visible) VISIBLE else INVISIBLE
        changed()
    }

    // didDispatchMountItems also runs on idle frames. Only completed batches
    // of view updates or commands on this runtime's UI thread request work.
    override fun didDispatchMountItems(uiManager: UIManager) {}
    override fun willDispatchViewUpdates(uiManager: UIManager) {}
    override fun willMountItems(uiManager: UIManager) {}
    override fun didScheduleMountItems(uiManager: UIManager) {}
    override fun didMountItems(uiManager: UIManager) {
        if (manager === uiManager) changed()
    }

    private fun changed() {
        frames.changed(hidden = manager != null && root.visibility == INVISIBLE)
        // The wrapper's empty display list can otherwise be reused indefinitely.
        if (frames.pending) invalidate()
    }

    override fun dispatchDraw(canvas: Canvas) {
        if (root.visibility != INVISIBLE) {
            super.dispatchDraw(canvas)
            return
        }
        if (!frames.pending || !isAttachedToWindow || windowVisibility != VISIBLE ||
            Build.VERSION.SDK_INT < 29 || !canvas.isHardwareAccelerated) return

        val tree = Contents()
        if (root.width <= 0 || root.height <= 0 || root.childCount == 0 || !tree.scan(root)) {
            frames.stop()
            return
        }
        try {
            record()
        } catch (_: RuntimeException) {
            // A custom view can reject offscreen drawing. Retire only this
            // listener and leave ordinary rendering to the next explicit show.
            close()
            return
        }
        if (frames.recorded(tree.animating)) postInvalidateOnAnimation()
    }

    @RequiresApi(29)
    private fun record() {
        // Recording advances draw-dependent callbacks and TextureView setup.
        // The node is never attached to the window or replayed into its canvas.
        val node = RenderNode("RNBox hidden surface")
        val target = node.beginRecording(root.width, root.height)
        try {
            root.draw(target)
        } finally {
            node.endRecording()
            node.discardDisplayList()
        }
    }

    private class Contents {
        private var remaining = 4096
        var animating = false

        fun scan(view: View, depth: Int = 0): Boolean {
            // SurfaceView owns a separate compositor layer outside this node.
            if (--remaining < 0 || depth >= 256 || view is SurfaceView) return false
            if (view.animation?.hasEnded() == false) animating = true
            if (view is ViewGroup) for (i in 0 until view.childCount) {
                if (!scan(view.getChildAt(i), depth + 1)) return false
            }
            return true
        }
    }
}
