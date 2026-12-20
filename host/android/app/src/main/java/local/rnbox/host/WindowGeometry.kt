package local.rnbox.host

import androidx.fragment.app.FragmentActivity
import android.app.ActivityManager
import android.content.res.Configuration
import android.graphics.Rect
import android.graphics.RectF
import android.os.Build
import android.view.SurfaceView
import android.view.TextureView
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.inspector.WindowInspector
import android.widget.TextView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.lifecycle.Lifecycle
import com.facebook.react.R
import com.facebook.react.uimanager.ReactOverflowView
import org.json.JSONObject

internal data class WindowGeometry(
    val x: Int, val y: Int, val width: Int, val height: Int,
    val crop: Crop, val scale: Float, val appearance: String,
) {
    fun source() = Rect(x + crop.x, y + crop.y, x + crop.x + crop.width, y + crop.y + crop.height)

    fun image(command: Command, osVersion: String = Build.VERSION.RELEASE): JSONObject = JSONObject()
        .put("revision", command.revision).put("elementId", command.ref?.elementId)
        .put("platform", "android").put("source", "pixelCopy")
        .put("osVersion", osVersion).put("appearance", appearance)
        .put("scale", scale.toDouble()).put("rootWidth", width).put("rootHeight", height)
        .put("rect", crop.json())
}

internal fun FragmentActivity.hasHeadroom(bytes: Long): Boolean {
    val vm = Runtime.getRuntime()
    val available = vm.maxMemory() - vm.totalMemory() + vm.freeMemory()
    val memory = ActivityManager.MemoryInfo()
    getSystemService(ActivityManager::class.java)?.getMemoryInfo(memory) ?: return false
    return !memory.lowMemory && available >= bytes && memory.availMem - memory.threshold >= bytes
}

internal class WindowSurface(
    private val activity: FragmentActivity,
    private val stage: ViewGroup,
    private val root: ViewGroup,
) {
    private val window get() = activity.window

    private fun checkWindow() {
        if (Build.VERSION.SDK_INT < 29) unsupported("Window capture requires Android 10 or newer")
        val decor = window.decorView
        if (!activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) ||
            !root.isAttachedToWindow || !root.isShown || !root.hasWindowFocus() ||
            root.windowVisibility != View.VISIBLE || root.rootView !== decor ||
            root.windowToken == null || root.windowToken !== decor.windowToken ||
            !root.isHardwareAccelerated || root.alpha != 1f)
            unsupported("Session window is not foreground and focused")
        if (window.attributes.flags and WindowManager.LayoutParams.FLAG_SECURE != 0)
            unsupported("Protected window")
        if (WindowInspector.getGlobalWindowViews().any { it !== decor && it.isAttachedToWindow && it.isShown })
            unsupported("Another application window is visible")
        if (ViewCompat.getRootWindowInsets(root)?.isVisible(WindowInsetsCompat.Type.ime()) != false)
            unsupported("Keyboard visible or insets unknown")
        val wrapper = root.parent as? ViewGroup ?: unsupported("Missing session container")
        if (wrapper.parent !== stage || wrapper.childCount != 1 || wrapper.alpha != 1f)
            unsupported("Ambiguous session container")
        // SurfaceFragment keeps a transparent wrapper for each invisible root.
        for (i in 0 until stage.childCount) {
            val child = stage.getChildAt(i)
            if (child === wrapper || !child.isShown) continue
            if (child !is ViewGroup || child.background != null || child.childCount != 1 ||
                child.getChildAt(0).visibility == View.VISIBLE) unsupported("Another session overlaps the window")
        }
    }

    private fun checkContent(temporary: Boolean) {
        var budget = 4096
        fun visit(view: View, depth: Int) {
            if (--budget < 0 || depth >= 256) unsupported("Window too complex to verify")
            if (!temporary && view is TextView && view.isPassword()) unsupported("Protected input on surface")
            if (!temporary && (view is SurfaceView || view is TextureView)) unsupported("Separate rendering surface")
            if (view.animation?.hasEnded() == false || (view as? ViewGroup)?.layoutTransition?.isRunning == true)
                unsupported("Window transition in progress")
            if (view is ViewGroup) for (i in 0 until view.childCount) visit(view.getChildAt(i), depth + 1)
        }
        visit(root, 0)
    }

    fun checkTemporaryHide() {
        checkWindow()
        if (activity.currentFocus?.onCheckIsTextEditor() == true) unsupported("Active text editor")
        if (root.isLayoutRequested || stage.isLayoutRequested || root.hasTransientState()) unsupported("Window layout pending")
        checkContent(temporary = true)
    }

    fun measure(target: View?): WindowGeometry {
        checkWindow()
        checkContent(temporary = false)
        val pos = IntArray(2)
        root.getLocationInWindow(pos)
        val w = root.width
        val h = root.height
        val visible = Rect()
        if (!root.getGlobalVisibleRect(visible) || visible.width() != w || visible.height() != h ||
            pos[0] < 0 || pos[1] < 0 || pos[0].toLong() + w > window.decorView.width ||
            pos[1].toLong() + h > window.decorView.height || !root.matrix.isIdentity)
            unsupported("Session root is clipped or transformed")
        val area = if (target == null) RectF(0f, 0f, w.toFloat(), h.toFloat()) else component(target, visible)
        val crop = captureBounds(w, h, area.left, area.top, area.right, area.bottom)
        val appearance = when (root.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) {
            Configuration.UI_MODE_NIGHT_YES -> "dark"
            Configuration.UI_MODE_NIGHT_NO -> "light"
            else -> "unknown"
        }
        val scale = root.resources.displayMetrics.density
        if (!scale.isFinite() || scale <= 0 || scale > 32) unsupported("Invalid window density")
        return WindowGeometry(pos[0], pos[1], w, h, crop, scale, appearance)
    }

    // Follow the actual View chain. Never infer a crop from rounded dp or a Fabric tag.
    private fun component(view: View, viewport: Rect): RectF {
        if (!view.isShown || view.windowToken !== root.windowToken) unsupported("Component is not in this window")
        val area = RectF(0f, 0f, view.width.toFloat(), view.height.toFloat())
        val actual = Rect()
        if (!view.getGlobalVisibleRect(actual) || !viewport.contains(actual)) unsupported("Component is clipped")
        var child = view
        while (child !== root) {
            val parent = child.parent as? ViewGroup ?: unsupported("Detached component")
            if (child.alpha <= 0f || !child.matrix.rectStaysRect() || child.clipBounds != null ||
                child.getTag(R.id.skew_animation_matrix) != null) unsupported("Component clipped or transformed")
            rejectOverlap(parent, child, actual)
            child.matrix.mapRect(area)
            area.offset((child.left - parent.scrollX).toFloat(), (child.top - parent.scrollY).toFloat())
            val overflow = (parent as? ReactOverflowView)?.overflow
            if ((parent.clipChildren || overflow == "hidden" || overflow == "scroll") &&
                (area.left < 0 || area.top < 0 || area.right > parent.width || area.bottom > parent.height))
                unsupported("Component clipped by ancestor")
            child = parent
        }
        if (actual.width() < kotlin.math.floor(area.width()).toInt() ||
            actual.height() < kotlin.math.floor(area.height()).toInt()) unsupported("Component is clipped")
        return area
    }

    // Hit testing alone misses pointerEvents="none" overlays and passive labels.
    private fun rejectOverlap(parent: ViewGroup, child: View, area: Rect) {
        val bounds = Rect()
        var after = false
        for (i in 0 until parent.childCount) {
            val sibling = parent.getChildAt(parent.getChildDrawingOrder(i))
            if (sibling === child) {
                after = true
                continue
            }
            if (sibling.z < child.z || (sibling.z == child.z && !after)) continue
            if (sibling.visibility == View.VISIBLE && sibling.alpha > 0 && sibling.getGlobalVisibleRect(bounds) &&
                Rect.intersects(area, bounds)) unsupported("Another view overlaps the component")
        }
        if (!after) unsupported("Cannot verify component drawing order")
    }
}
