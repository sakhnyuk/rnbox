package rnbox.template

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.text.InputType
import android.text.method.PasswordTransformationMethod
import android.view.View
import android.view.ViewGroup
import android.widget.EditText
import android.widget.TextView
import com.facebook.react.BaseReactPackage
import com.facebook.react.R
import com.facebook.react.ReactRootView
import com.facebook.react.bridge.*
import com.facebook.react.common.LifecycleState
import com.facebook.react.module.model.ReactModuleInfo
import com.facebook.react.module.model.ReactModuleInfoProvider
import com.facebook.react.uimanager.UIManagerHelper
import com.facebook.react.uimanager.common.UIManagerType
import com.facebook.react.views.textinput.ReactEditText
import com.facebook.react.views.view.ReactViewGroup
import java.lang.ref.WeakReference
import java.util.UUID
import java.util.WeakHashMap
import org.json.JSONArray
import org.json.JSONObject

private const val NAME = "RNBoxDevToolsBridge"
private const val MAX_FRAME = 1024 * 1024 - 1024
private fun uuid() = UUID.randomUUID().toString()
private class Refusal(val code: String) : RuntimeException()
private fun refuse(code: String): Nothing = throw Refusal(code)
private fun Promise.fail(code: String) = reject(code, code)

class RNBoxEmbeddedPackage : BaseReactPackage() {
    override fun getReactModuleInfoProvider() = ReactModuleInfoProvider {
        mapOf(NAME to ReactModuleInfo(NAME, RNBoxEmbedded::class.java.name, false, false, false, false))
    }

    override fun getModule(name: String, reactContext: ReactApplicationContext) =
        if (name == NAME) RNBoxEmbedded(reactContext) else null
}

interface RNBoxDevTools : JavaScriptModule {
    fun request(json: String)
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
private fun View.visible(): Boolean {
    var current: View? = this
    while (current != null) {
        if (current.alpha <= 0f) return false
        current = current.parent as? View
    }
    return isShown && windowVisibility == View.VISIBLE && getGlobalVisibleRect(android.graphics.Rect())
}

// A container must not grant indirect access to its protected descendant.
private fun protectedViews(root: View): Set<View> {
    val blocked = mutableSetOf<View>()
    walk(root) { view ->
        if (view is TextView && view.isPassword()) {
            var current: View? = view
            while (current != null && blocked.add(current)) {
                if (current === root) break
                current = current.parent as? View
            }
        }
    }
    return blocked
}

private class Attachments : View.OnAttachStateChangeListener {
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
        ids.remove(view)
        view.removeOnAttachStateChangeListener(this)
    }

    fun clear() {
        ids.keys.forEach { it.removeOnAttachStateChangeListener(this) }
        ids.clear()
    }
}

class RNBoxEmbedded(private val context: ReactApplicationContext) : ReactContextBaseJavaModule(context), LifecycleEventListener {
    private val runtime = uuid()
    private val attachments = Attachments()
    private val main = Handler(Looper.getMainLooper())
    private var surface = WeakReference<ReactRootView>(null)
    @Volatile private var closed = false
    private var ready = false
    private var authorized: Authorization? = null
    private var pending: Pending? = null

    override fun initialize() {
        super.initialize()
        context.addLifecycleEventListener(this)
    }

    private fun retire() {
        attachments.clear()
        surface.clear()
        authorized = null
        finish()?.promise?.fail(if (closed) "DISCONNECTED" else "STALE_REF")
    }

    override fun onHostPause() = retire()
    override fun onHostDestroy() = retire()
    override fun onHostResume() {}

    override fun getName() = NAME
    override fun getConstants() = mutableMapOf<String, Any>(
        "version" to RNBoxConnection.version, "platform" to "android", "installationId" to RNBoxConnection.installationId,
        "runtime" to runtime, "token" to RNBoxConnection.token, "serverToken" to RNBoxConnection.serverToken,
        "port" to RNBoxConnection.port, "capabilities" to listOf("inspect", "press", "fill", "owners"),
        "policy" to RNBoxConnection.policy
    )

    private fun root(): ReactRootView {
        if (closed || !context.hasActiveReactInstance()) refuse("DISCONNECTED")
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
        if (surface.get() !== current) {
            retire()
            surface = WeakReference(current)
        }
        return current
    }

    private fun inspect(root: ReactRootView): String {
        val manager = UIManagerHelper.getUIManager(context, UIManagerType.FABRIC)
        val rootId = attachments.id(root)
        val blocked = protectedViews(root)
        val nodes = JSONArray()
        var remaining = MAX_FRAME
        walk(root) { view ->
            if (!view.isAttachedToWindow) refuse("UNAVAILABLE")
            val secure = view in blocked
            val node = JSONObject().put("root", rootId).put("element", attachments.id(view))
                .put("type", view.javaClass.simpleName.ifBlank { "View" }.take(256))
                .put("testID", view.testID()).put("tag", manager.tag(view)).put("secure", secure)
                .put("enabled", if (view.isEnabled) "yes" else "no")
                .put("visibility", if (view.visible()) "visible" else "hidden")
            // No aggregate accessibility labels, including on ancestors of protected input.
            if (RNBoxConnection.testData && !secure && view is TextView) {
                // A prefix must never satisfy an exact wait, even at a surrogate boundary.
                val text = view.text
                if (text != null && text.length <= 2048)
                    node.put(if (view is EditText) "value" else "text", text.toString())
            }
            remaining -= node.toString().toByteArray().size + 1
            if (remaining < 0) refuse("UNAVAILABLE")
            nodes.put(node)
        }
        return nodes.toString()
    }

    private data class Target(val view: View, val tag: Int)

    // Run on the same main-loop turn as the action. An Android resource id is not a Fabric tag.
    private fun target(ref: JSONObject): Target {
        if (ref.optString("runtime") != runtime) refuse("STALE_REF")
        val root = root()
        if (attachments.id(root) != ref.optString("root")) refuse("STALE_REF")
        val testID = ref.optString("testID")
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
        if (!view.isAttachedToWindow || attachments.id(view) != ref.optString("element")) refuse("STALE_REF")
        if (view in protectedViews(root)) refuse("SECURE")
        val manager = UIManagerHelper.getUIManager(context, UIManagerType.FABRIC)
        val tag = manager.tag(view) ?: refuse(if (ref.has("tag")) "STALE_REF" else "UNSUPPORTED")
        if (ref.opt("tag") != tag) refuse("STALE_REF")
        if (!view.isEnabled || !view.visible()) refuse("NOT_ACTIONABLE")
        return Target(view, tag)
    }

    private fun action(changed: String = "unknown", confirmed: String = "unknown") =
        JSONObject().put("method", "native").put("handlerDelivered", "unknown")
            .put("changeObserved", changed).put("nativeConfirmed", confirmed).toString()

    private fun evidence(value: Boolean) = if (value) "yes" else "no"

    private fun dispatch(op: String, ref: String, value: String): Any {
        authorized = null
        if (op !in RNBoxConnection.capabilities) refuse("UNSUPPORTED")
        if (op == "inspect") return inspect(root())
        if (op !in listOf("press", "fill", "owners", "react") || value.length > 2048) refuse("UNSUPPORTED")
        val address = JSONObject(ref)
        val (view, tag) = target(address)
        return when (op) {
            "press" -> {
                if (view !is ReactViewGroup || !view.isClickable || !view.hasOnClickListeners() || !view.callOnClick())
                    refuse("NOT_ACTIONABLE")
                action()
            }
            "fill" -> {
                if (view !is ReactEditText) refuse("NOT_ACTIONABLE")
                val editable = view.text ?: refuse("NOT_ACTIONABLE")
                val before = editable.toString()
                // Use the normal InputFilters and RN TextWatcher without focus or an IME.
                editable.replace(0, editable.length, value)
                val after = view.text.toString()
                action(evidence(after != before), evidence(after == value))
            }
            else -> {
                if (op == "owners") authorized = Authorization(tag, address, SystemClock.uptimeMillis())
                tag
            }
        }
    }

    private fun respond(promise: Promise, work: () -> Any) {
        try {
            promise.resolve(work())
        } catch (error: Refusal) {
            if (error.code == "NO_ROOT" || error.code == "AMBIGUOUS_ROOT") retire()
            promise.fail(error.code)
        } catch (_: Exception) {
            promise.fail("HOST_ERROR")
        }
    }

    @ReactMethod fun execute(op: String, ref: String, value: String, promise: Promise) {
        main.post { respond(promise) { dispatch(op, ref, value) } }
    }

    // JS calls owners separately after execute validated the address. Consume that grant
    // once, and re-resolve it on both sides of the asynchronous DevTools request.
    private data class Authorization(val tag: Int, val ref: JSONObject, val at: Long)
    private data class Pending(val id: String, val ref: JSONObject?, val promise: Promise, val timeout: Runnable)

    private fun finish(): Pending? {
        val current = pending ?: return null
        pending = null
        main.removeCallbacks(current.timeout)
        return current
    }

    @ReactMethod fun ready() { main.post { if (!closed) ready = true } }
    @ReactMethod fun diagnostic(json: String) {}

    @ReactMethod fun owners(tag: Int, id: String, timeoutMs: Int, promise: Promise) {
        main.post {
            val grant = authorized
            authorized = null
            if (closed) return@post promise.fail("DISCONNECTED")
            if (!ready) return@post promise.fail("UNAVAILABLE")
            if ("owners" !in RNBoxConnection.capabilities || id.isBlank() || id.length > 256 || timeoutMs !in 1..120000)
                return@post promise.fail("UNSUPPORTED")
            if (pending != null) return@post promise.fail("BUSY")
            val tags = JSONArray()
            val ref = if (tag == 0) null else {
                if (grant == null || grant.tag != tag || SystemClock.uptimeMillis() - grant.at > timeoutMs)
                    return@post promise.fail("STALE_REF")
                try {
                    tags.put(target(grant.ref).tag)
                } catch (error: Refusal) {
                    return@post promise.fail(error.code)
                } catch (_: Exception) {
                    return@post promise.fail("HOST_ERROR")
                }
                grant.ref
            }
            val timeout = Runnable { finish()?.promise?.fail("TIMEOUT") }
            pending = Pending(id, ref, promise, timeout)
            main.postDelayed(timeout, timeoutMs.toLong())
            try {
                val request = JSONObject().put("op", "owners").put("id", id)
                    .put("timeoutMs", timeoutMs).put("tags", tags)
                context.getJSModule(RNBoxDevTools::class.java).request(request.toString())
            } catch (_: Exception) {
                finish()?.promise?.fail("UNAVAILABLE")
            }
        }
    }

    @ReactMethod fun reply(json: String) {
        main.post {
            val request = pending ?: return@post
            if (json.length > 256 * 1024) return@post
            val result = try { JSONObject(json) } catch (_: Exception) { return@post }
            if (result.opt("id") != request.id) return@post
            finish()
            respond(request.promise) {
                if (closed) refuse("DISCONNECTED")
                request.ref?.let { target(it) }
                json
            }
        }
    }

    override fun invalidate() {
        closed = true
        context.removeLifecycleEventListener(this)
        main.post { retire() }
        super.invalidate()
    }
}
