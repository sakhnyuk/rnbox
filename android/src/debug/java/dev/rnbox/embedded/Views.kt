package dev.rnbox.embedded

import android.os.Build
import android.text.InputType
import android.text.method.PasswordTransformationMethod
import android.view.View
import android.view.ViewGroup
import android.widget.EditText
import android.widget.TextView
import com.facebook.react.R
import com.facebook.react.ReactRootView
import com.facebook.react.bridge.*
import com.facebook.react.common.LifecycleState
import com.facebook.react.uimanager.UIManagerHelper
import com.facebook.react.uimanager.common.UIManagerType
import com.facebook.react.views.textinput.ReactEditText
import com.facebook.react.views.view.ReactViewGroup
import java.lang.ref.WeakReference
import java.util.WeakHashMap
import com.google.gson.JsonArray

// Autofill intent is independent of the keyboard type and text transformation.
// AndroidX also emits per-character OTP hints with a numeric suffix.
private fun View.hasSensitiveHint(): Boolean {
    if (Build.VERSION.SDK_INT < 26) return false
    return autofillHints?.any { hint ->
        val name = hint.lowercase().replace("-", "").replace("_", "")
        name.contains("password") || name.contains("otp") || name.contains("onetimecode") ||
            name.startsWith("creditcard") || name.startsWith("giftcard") ||
            name in setOf("ccnumber", "cccsc", "ccexp", "ccexpday", "ccexpmonth", "ccexpyear", "pin")
    } == true
}

private fun TextView.isPassword(): Boolean {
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

// Bound both the decor search and the selected surface. Never decide uniqueness on a prefix.
private fun walk(start: View, visit: (View) -> Unit) {
    var remaining = 10000
    fun walkChild(view: View, depth: Int) {
        if (--remaining < 0 || depth > 256) refuse("UNAVAILABLE")
        visit(view)
        if (view is ViewGroup) for (i in 0 until view.childCount) walkChild(view.getChildAt(i), depth + 1)
    }
    walkChild(start, 0)
}

private fun UIManager?.tag(view: View): Int? {
    val id = view.id
    if (this == null || id <= 0) return null
    return try { id.takeIf { resolveView(it) === view } } catch (_: RuntimeException) { null }
}

private fun View.testID() = (getTag(R.id.react_test_id) as? String)?.takeIf { it.isNotBlank() && it.length <= 256 }
private fun View.enabledThroughParents(): Boolean {
    var current: View? = this
    while (current != null) {
        if (!current.isEnabled) return false
        current = current.parent as? View
    }
    return true
}

private fun View.visible(): Boolean {
    var current: View? = this
    while (current != null) {
        if (current.alpha <= 0f) return false
        current = current.parent as? View
    }
    return isShown && windowVisibility == View.VISIBLE && getGlobalVisibleRect(android.graphics.Rect())
}

private val camel = Regex("([a-z0-9])([A-Z])")
private val credential = Regex(
    """(?:^|[^a-z0-9])(?:password|passcode|passphrase|pin|otp|one[ _-]?time[ _-]?code|token|secret|api[ _-]?key|credit[ _-]?card)(?:$|[^a-z0-9])""",
    RegexOption.IGNORE_CASE,
)
private val secretText = Regex(
    """\b(?:bearer|basic)\s+\S+|(?:password|passcode|passphrase|\bpin|\botp|token|secret|credentials?|cookie|\bauth|authorization|signature|session(?:id)?|api[_-]?key)["']?\s*[:=]|\beyJ[\w-]+\.[\w-]+\.|://[^/\s]+@""",
    RegexOption.IGNORE_CASE,
)

private fun View.credentialInput(): Boolean {
    if (this !is EditText) return false
    val key = getTag(R.id.react_test_id) as? String ?: return false
    return key.length > 256 || credential.containsMatchIn(camel.replace(key, "$1 $2"))
}

// A container must not grant indirect access to its protected descendant.
private fun protectedViews(root: View): Set<View> {
    val blocked = mutableSetOf<View>()
    walk(root) { view ->
        if (view.credentialInput() || view.hasSensitiveHint() || (view is TextView && view.isPassword())) {
            var current: View? = view
            while (current != null && blocked.add(current)) {
                if (current === root) break
                current = current.parent as? View
            }
        }
    }
    return blocked
}

private class Attachments(val detach: (View) -> Unit) : View.OnAttachStateChangeListener {
    private data class Binding(val androidId: Int, val testID: String?, val element: String)
    private val ids = WeakHashMap<View, Binding>()
    fun id(view: View): String {
        val old = ids[view]
        val testID = view.testID()
        if (old != null && old.androidId == view.id && old.testID == testID) return old.element
        if (old == null) view.addOnAttachStateChangeListener(this)
        val binding = Binding(view.id, testID, uuid())
        ids[view] = binding
        return binding.element
    }

    override fun onViewAttachedToWindow(view: View) {}
    override fun onViewDetachedFromWindow(view: View) {
        detach(view)
        ids.remove(view)
        view.removeOnAttachStateChangeListener(this)
    }

    fun clear() {
        ids.keys.forEach { it.removeOnAttachStateChangeListener(this) }
        ids.clear()
    }
}

internal class Views(private val context: ReactApplicationContext, private val runtime: String) {
    private var surface = WeakReference<ReactRootView>(null)
    private val attachments = Attachments { if (it === surface.get()) retire() }

    fun retire() {
        attachments.clear()
        surface.clear()
    }

    fun root(): ReactRootView = try {
        findRoot()
    } catch (error: Exception) {
        retire()
        throw error
    }

    private fun findRoot(): ReactRootView {
        if (!context.hasActiveReactInstance()) refuse("DISCONNECTED")
        val activity = context.currentActivity ?: refuse("NO_ROOT")
        if (activity.isFinishing || activity.isDestroyed || context.lifecycleState != LifecycleState.RESUMED)
            refuse("NO_ROOT")
        val decor = activity.window.peekDecorView() ?: refuse("NO_ROOT")
        return selectRoot(decor)
    }

    private fun selectRoot(decor: View): ReactRootView {
        var selected: ReactRootView? = null
        walk(decor) { view ->
            if (view is ReactRootView && view.isAttachedToWindow && view.windowToken === decor.windowToken &&
                view.isViewAttachedToReactInstance && view.currentReactContext === context) {
                if (selected != null) refuse("AMBIGUOUS_ROOT")
                selected = view
            }
        }
        val current = selected ?: refuse("NO_ROOT")
        walk(current) { if (it is ReactRootView && it !== current) refuse("AMBIGUOUS_ROOT") }
        if (surface.get() !== current) {
            retire()
            surface = WeakReference(current)
        }
        return current
    }

    fun inspect(): Obj {
        val root = root()
        val manager = UIManagerHelper.getUIManager(context, UIManagerType.FABRIC)
        val rootId = attachments.id(root)
        val blocked = protectedViews(root)
        val nodes = JsonArray()
        var remaining = FRAME - 1024
        walk(root) { view ->
            if (!view.isAttachedToWindow) refuse("UNAVAILABLE")
            val secure = view in blocked
            val node = obj("root" to rootId, "element" to attachments.id(view),
                "type" to view.javaClass.simpleName.ifBlank { "View" }.take(256),
                "testID" to view.testID(), "tag" to manager.tag(view), "secure" to secure,
                "enabled" to if (view.enabledThroughParents()) "yes" else "no",
                "visibility" to if (view.visible()) "visible" else "hidden")
            // No aggregate accessibility labels, including on ancestors of protected input.
            if (!secure && view is TextView) {
                // A prefix must never satisfy an exact wait, even at a surrogate boundary.
                val text = view.text
                if (text != null && text.length <= 2048)
                    node.addProperty(if (view is EditText) "value" else "text",
                        if (secretText.containsMatchIn(text)) "[redacted]" else text.toString())
            }
            remaining -= node.toString().toByteArray().size + 1
            if (remaining < 0) refuse("UNAVAILABLE")
            nodes.add(node)
        }
        return obj("appState" to "active", "nodes" to nodes)
    }

    data class Target(val view: View, val tag: Int)

    // Run on the same main-loop turn as the action. An Android resource id is not a Fabric tag.
    fun target(ref: Obj): Target {
        checkWire(ref.keySet() - "tag" == setOf("runtime", "root", "element", "testID"))
        if (ref.str("runtime") != runtime) refuse("STALE_REF")
        val root = root()
        if (attachments.id(root) != ref.str("root")) refuse("STALE_REF")
        val testID = ref.str("testID")
        var match: View? = null
        walk(root) { view ->
            // Refresh observed bindings even if the old testID no longer matches.
            attachments.id(view)
            if (view.testID() == testID) {
                if (match != null) refuse("AMBIGUOUS")
                match = view
            }
        }
        val view = match ?: refuse("STALE_REF")
        if (!view.isAttachedToWindow || attachments.id(view) != ref.str("element")) refuse("STALE_REF")
        if (view in protectedViews(root)) refuse("SECURE")
        val manager = UIManagerHelper.getUIManager(context, UIManagerType.FABRIC)
        val tag = manager.tag(view) ?: refuse(if (ref.has("tag")) "STALE_REF" else "UNSUPPORTED")
        if (!ref.has("tag") || ref.num("tag") != tag.toLong()) refuse("STALE_REF")
        if (!view.enabledThroughParents() || !view.visible()) refuse("NOT_ACTIONABLE")
        return Target(view, tag)
    }

    fun action(changed: String = "unknown", confirmed: String = "unknown") =
        obj("method" to "native", "handlerDelivered" to "unknown",
            "changeObserved" to changed, "nativeConfirmed" to confirmed)

    private fun evidence(value: Boolean) = if (value) "yes" else "no"

    fun mutate(command: Obj, beforeWrite: () -> Unit, press: ((View) -> Int)? = null): Obj {
        val (view, _) = target(command.child("ref"))
        if (context.currentActivity?.hasWindowFocus() != true) refuse("NOT_ACTIONABLE")
        return when (command.str("op")) {
            "press" -> {
                if (view !is ReactViewGroup || !view.isClickable || !view.hasOnClickListeners())
                    refuse("NOT_ACTIONABLE")
                beforeWrite()
                when (press?.invoke(view) ?: if (view.callOnClick()) 1 else 0) {
                    0 -> refuse("NOT_ACTIONABLE")
                    2 -> action(confirmed = "yes")
                    else -> action()
                }
            }
            "fill" -> {
                val value = command.str("value")
                checkWire(value.length <= 2048)
                if (view !is ReactEditText) refuse("NOT_ACTIONABLE")
                val editable = view.text ?: refuse("NOT_ACTIONABLE")
                val before = editable.toString()
                beforeWrite()
                editable.replace(0, editable.length, value)
                val after = view.text.toString()
                action(evidence(after != before), evidence(after == value))
            }
            else -> refuse("UNSUPPORTED")
        }
    }
}
