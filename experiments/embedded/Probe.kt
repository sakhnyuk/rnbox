package com.relaytasks

import android.os.Handler
import android.os.Looper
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
import com.facebook.react.module.model.ReactModuleInfo
import com.facebook.react.module.model.ReactModuleInfoProvider
import java.lang.ref.WeakReference
import java.util.UUID
import java.util.WeakHashMap
import org.json.JSONArray
import org.json.JSONObject

private const val NAME = "RNBoxDevToolsBridge"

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

class ProbePackage : BaseReactPackage() {
    override fun getReactModuleInfoProvider() = ReactModuleInfoProvider {
        mapOf(NAME to ReactModuleInfo(NAME, Probe::class.java.name, false, false, false, false))
    }

    override fun getModule(name: String, context: ReactApplicationContext) =
        if (name == NAME) Probe(context) else null
}

interface RNBoxDevTools : JavaScriptModule {
    fun request(json: String)
}

class Probe(private val context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
    private val runtime = UUID.randomUUID().toString()
    private val main = Handler(Looper.getMainLooper())
    private var authorized: WeakReference<View>? = null
    private data class Request(val view: View, val tag: Int, val testID: String?, val promise: Promise)
    private var pending: Request? = null
    private var expired = false
    private val timeout = Runnable {
        // Legacy replies all use "probe". A late reply cannot be distinguished after a timeout.
        expired = true
        finish()?.promise?.reject("TIMEOUT", "TIMEOUT")
    }

    override fun getName() = NAME
    private val identities = WeakHashMap<View, String>()
    private fun identity(view: View) = identities.getOrPut(view) { UUID.randomUUID().toString() }

    override fun getConstants() = mutableMapOf<String, Any>(
        "runtime" to runtime, "token" to PROBE_TOKEN, "serverToken" to SERVER_TOKEN, "port" to PROBE_PORT
    )
    @ReactMethod fun ready() {}
    @ReactMethod fun diagnostic(json: String) {}
    private fun finish(): Request? {
        main.removeCallbacks(timeout)
        return pending.also { pending = null }
    }

    private fun eligible(request: Request): Boolean {
        val view = request.view
        if (!view.isAttachedToWindow || view.id != request.tag || id(view) != request.testID ||
            view.rootView !== context.currentActivity?.window?.peekDecorView()) return false
        var blocked = false
        walk(view) { if (it is TextView && it.isPassword()) blocked = true }
        return !blocked
    }

    @ReactMethod fun owners(tag: Int, promise: Promise) {
        main.post {
            val view = authorized?.get()
            authorized = null
            if (expired) return@post promise.reject("UNAVAILABLE", "UNAVAILABLE")
            if (pending != null) return@post promise.reject("BUSY", "BUSY")
            if (view == null) return@post promise.reject("STALE_REF", "STALE_REF")
            val request = Request(view, tag, id(view), promise)
            if (!eligible(request)) return@post promise.reject("STALE_REF", "STALE_REF")
            pending = request
            main.postDelayed(timeout, 1000)
            try {
                context.getJSModule(RNBoxDevTools::class.java).request(
                    """{"id":"probe","op":"owners","tags":[$tag],"timeoutMs":1000}"""
                )
            } catch (_: Exception) {
                expired = true
                finish()?.promise?.reject("UNAVAILABLE", "UNAVAILABLE")
            }
        }
    }

    @ReactMethod fun reply(json: String) {
        main.post {
            if (pending == null || json.length > 256 * 1024) return@post
            val result = try { JSONObject(json) } catch (_: Exception) { return@post }
            if (result.opt("id") != "probe") return@post
            val request = finish() ?: return@post
            if (eligible(request)) request.promise.resolve(json)
            else request.promise.reject("STALE_REF", "STALE_REF")
        }
    }

    override fun invalidate() {
        main.post {
            expired = true
            authorized = null
            finish()?.promise?.reject("DISCONNECTED", "DISCONNECTED")
        }
        super.invalidate()
    }

    private fun walk(v: View, visit: (View) -> Unit) {
        visit(v)
        if (v is ViewGroup) for (i in 0 until v.childCount) walk(v.getChildAt(i), visit)
    }

    private fun id(v: View) = v.getTag(R.id.react_test_id) as? String

    @ReactMethod fun execute(op: String, ref: String, value: String, promise: Promise) {
        context.runOnUiQueueThread {
            try {
                authorized = null
                check(context.hasActiveReactInstance()) { "DISCONNECTED" }
                val roots = mutableListOf<ReactRootView>()
                context.currentActivity?.window?.decorView?.let { decor ->
                    walk(decor) { if (it is ReactRootView) roots.add(it) }
                }
                check(roots.isNotEmpty()) { "NO_ROOT" }
                check(roots.size == 1) { "AMBIGUOUS_ROOT" }
                val root = roots.single()
                val views = mutableListOf<View>()
                walk(root) { views.add(it) }
                val blocked = mutableSetOf<View>()
                for (v in views) if (v is TextView && v.isPassword()) {
                    var current: View? = v
                    while (current != null && blocked.add(current)) {
                        if (current === root) break
                        current = current.parent as? View
                    }
                }
                if (op == "inspect") {
                    val nodes = JSONArray()
                    for (v in views) {
                        val node = JSONObject().put("tag", v.id).put("testID", id(v))
                            .put("parent", (v.parent as? View)?.id).put("type", v.javaClass.simpleName)
                            .put("element", identity(v))
                        if (v is TextView && v !in blocked && v.length() <= 2048)
                            node.put("text", v.text.toString())
                        nodes.put(node)
                    }
                    promise.resolve(nodes.toString())
                    return@runOnUiQueueThread
                }
                val target = JSONObject(ref)
                check(target.getString("runtime") == runtime) { "STALE_REF" }
                val view = views.singleOrNull { identities[it] == target.getString("element") }
                check(view != null && view.id == target.getInt("tag") &&
                    id(view) == target.getString("testID")) { "STALE_REF" }
                check(views.count { id(it) == id(view) } == 1) { "AMBIGUOUS" }
                check(view !in blocked) { "SECURE" }
                when (op) {
                    "owners" -> {
                        authorized = WeakReference(view)
                        promise.resolve(view.id)
                    }
                    "press" -> {
                        check(view.isEnabled && view.callOnClick()) { "NOT_ACTIONABLE" }
                        promise.resolve(true)
                    }
                    "fill" -> {
                        check(view is EditText && view.isEnabled) { "NOT_ACTIONABLE" }
                        view.text.replace(0, view.length(), value)
                        promise.resolve(true)
                    }
                    else -> error("UNSUPPORTED")
                }
            } catch (e: Exception) {
                val code = e.message?.takeIf { it in setOf("DISCONNECTED", "NO_ROOT", "AMBIGUOUS_ROOT",
                    "STALE_REF", "AMBIGUOUS", "SECURE", "NOT_ACTIONABLE", "UNSUPPORTED") } ?: "HOST_ERROR"
                promise.reject(code, code)
            }
        }
    }
}
