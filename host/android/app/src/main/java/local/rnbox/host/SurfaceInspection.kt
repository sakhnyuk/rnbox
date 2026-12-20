package local.rnbox.host

import android.graphics.Matrix
import android.graphics.RectF
import android.text.InputType
import android.text.method.PasswordTransformationMethod
import android.view.View
import android.view.ViewGroup
import android.widget.EditText
import android.widget.TextView
import com.facebook.react.R
import com.facebook.react.bridge.ReactContext
import com.facebook.react.bridge.UIManager
import com.facebook.react.uimanager.ReactOverflowView
import com.facebook.react.uimanager.TouchTargetHelper
import com.facebook.react.uimanager.UIManagerHelper
import com.facebook.react.uimanager.common.UIManagerType

internal fun TextView.isPassword(): Boolean {
    if (transformationMethod is PasswordTransformationMethod) return true
    val variation = inputType and InputType.TYPE_MASK_VARIATION
    return when (inputType and InputType.TYPE_MASK_CLASS) {
        InputType.TYPE_CLASS_NUMBER -> variation == InputType.TYPE_NUMBER_VARIATION_PASSWORD
        InputType.TYPE_CLASS_TEXT -> variation == InputType.TYPE_TEXT_VARIATION_PASSWORD ||
            variation == InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD ||
            variation == InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD
        else -> false
    }
}

// Android also assigns ids to non-Fabric views (including fragments and toolbar content).
private fun UIManager.resolve(tag: Int): View? = if (tag <= 0) null else try {
    resolveView(tag)
} catch (_: RuntimeException) {
    null
}

// Check the input path at the centre of the clipped area within this session. A label
// inside a Pressable is a valid hit, a nested button or an overlay is not.
private fun UIManager.occluded(root: ViewGroup, view: View, area: RectF): Boolean? {
    val native = IntArray(1)
    TouchTargetHelper.findTargetTagForTouch(area.centerX(), area.centerY(), root, native)
    var hit = resolve(native[0]) ?: return null
    while (hit !== view) {
        if (hit.isClickable || hit is EditText) return true
        hit = hit.parent as? View ?: return true
    }
    return false
}

internal fun inspectSurface(root: ViewGroup, context: ReactContext): List<NativeNode> {
    val manager = UIManagerHelper.getUIManager(context, UIManagerType.FABRIC)
    val nodes = mutableListOf<NativeNode>()
    val density = root.resources.displayMetrics.density
    val window = root.isShown && root.windowVisibility == View.VISIBLE
    val viewport = RectF(0f, 0f, root.width.toFloat(), root.height.toFloat())
    // TouchTargetHelper traverses the surface. Bound that work independently of the node cap.
    var remainingHits = 128
    var remainingText = 512 * 1024

    fun visit(view: View, parent: Int, transform: Matrix, clip: RectF, shown: Boolean, accessible: Boolean, depth: Int) {
        // Reject rather than select from an incomplete traversal.
        check(nodes.size < 4096 && depth < 256)
        val bounds = RectF(0f, 0f, view.width.toFloat(), view.height.toFloat())
        transform.mapRect(bounds)
        val frame = Frame(bounds.left / density, bounds.top / density, bounds.width() / density, bounds.height() / density)
        val area = RectF(bounds)
        val displayed = shown && (view === root || view.visibility == View.VISIBLE) && view.alpha > 0f
        val visible = displayed && area.intersect(clip)
        val secure = view is TextView && view.isPassword()
        val text = when {
            secure -> null
            view is EditText -> view.text?.toString()
            else -> ((view as? TextView)?.text?.takeIf { it.isNotEmpty() }
                ?: view.contentDescription?.takeIf { it.isNotEmpty() })?.toString()
        }
        val tag = view.id.takeIf { manager?.resolve(it) === view }
        val clickable = view.isClickable && view.hasOnClickListeners()
        val blocked = if (visible && tag != null && (view is EditText || clickable) && remainingHits-- > 0)
            manager?.occluded(root, view, area) else null
        val descendants = accessible && view.importantForAccessibility != View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        val testID = view.getTag(R.id.react_test_id) as? String
        remainingText -= (text?.length ?: 0) + (testID?.length ?: 0)
        check(remainingText >= 0)
        val index = nodes.size
        nodes.add(NativeNode(view, NodeState(
            view.id, parent, view.javaClass.simpleName.ifBlank { "View" }, testID?.takeIf { it.isNotBlank() },
            text, visible && window, view.isEnabled, clickable, tag, visible, blocked, secure,
            descendants && view.isImportantForAccessibility, frame, view is EditText,
            (view.getTag(R.id.role) ?: view.getTag(R.id.accessibility_role))?.toString()?.lowercase(),
        )))
        if (view is ViewGroup) {
            val overflow = (view as? ReactOverflowView)?.overflow
            val clips = view.clipChildren || overflow == "scroll" || overflow == "hidden"
            val nextClip = if (!clips) clip else if (visible) area else RectF()
            for (i in 0 until view.childCount) {
                val child = view.getChildAt(i)
                val matrix = Matrix(transform)
                matrix.preTranslate((child.left - view.scrollX).toFloat(), (child.top - view.scrollY).toFloat())
                matrix.preConcat(child.getTag(R.id.skew_animation_matrix) as? Matrix ?: child.matrix)
                visit(child, index, matrix, nextClip, displayed, descendants, depth + 1)
            }
        }
    }
    visit(root, -1, Matrix(), viewport, root.isAttachedToWindow, true, 0)
    return nodes
}
