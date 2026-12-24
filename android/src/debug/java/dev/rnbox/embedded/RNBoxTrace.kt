package dev.rnbox.embedded

import android.os.Handler
import android.os.Looper
import android.os.SystemClock.elapsedRealtime
import android.view.View
import com.facebook.react.bridge.ReactApplicationContext
import java.lang.ref.WeakReference
import java.util.concurrent.atomic.AtomicBoolean

internal class RNBoxTrace(
    private val context: ReactApplicationContext,
    private val link: Metro,
    private val emit: (Obj) -> Unit,
) {
    private val main = Handler(Looper.getMainLooper())
    @Volatile private var scope: Obj? = null
    private val network = RNBoxNetwork(context)
    private var supportsPress = false
    private var available = emptySet<String>()
    private var extensions = emptyList<String>()
    private val nonces = mutableSetOf<String>()
    @Volatile private var expires = 0L
    @Volatile private var traceId: String? = null
    @Volatile private var armed: Check? = null
    private var settlement: ((Boolean) -> Unit)? = null
    private val missingDispatch = Runnable { settle(false) }

    // A new source map revision is not a new recording. Keep all live attempts.
    @Synchronized fun configure(scope: Obj, ready: Obj) {
        if (this.scope != scope) reset()
        this.scope = scope
        val info = ready.getAsJsonObject("networkInspector")
        val ext = info?.getAsJsonObject("extensions") ?: Obj()
        val xhr = ready.getAsJsonObject("networkSources")?.str("xhr") == "ready"
        val react = "react" in ready.names("capabilities")
        supportsPress = false
        if (ext.has("correlation") && ext.child("correlation").bool("ready")) {
            val correlation = ext.child("correlation")
            val measures = correlation.names("measures")
            supportsPress = xhr && react && "press" in measures && RNBoxPress.linked()
            if (!xhr) ext.remove("correlation")
            else if (!supportsPress && ("press" in measures || !react)) {
                // Keep ordinary XHR attribution even without a pinned Fabric hook.
                correlation.add("sources", com.google.gson.JsonArray().apply { add("xhr") })
                correlation.add("measures", com.google.gson.JsonArray().apply {
                    add("send")
                    if ("loadend" in measures) add("loadend")
                })
            }
        }
        if (ext.has("transport") && ext.child("transport").bool("ready")) {
            val request = ext.child("transport")
            val measures = network.measures()
            if (!xhr || request.names("sources") != listOf("okhttp") ||
                measures.isEmpty() || !measures.containsAll(request.names("measures"))) {
                ext.add("transport", obj("ready" to false, "reason" to "unsupported"))
            }
        }
        available = ext.keySet().filter { ext.child(it).bool("ready") }.toSet()
        if (!supportsPress) release()
        if (!available.containsAll(extensions)) stop()
    }

    @Synchronized fun reset() {
        stop()
        scope = null
        supportsPress = false
        available = emptySet()
    }

    @Synchronized fun cancelStart(id: String) {
        if (traceId == id) stop()
    }

    @Synchronized fun stop() {
        expires = 0
        traceId = null
        extensions = emptyList()
        main.removeCallbacks(drain)
        network.clear()
        release()
        nonces.clear()
    }

    @Synchronized fun validate(c: Obj, id: String) {
        when (c.str("action")) {
            "start" -> {
                checkWire(elapsedRealtime() >= expires, "SESSION_BUSY")
                val requested = c.names("extensions", 2)
                checkWire(requested.isNotEmpty() && available.containsAll(requested), "UNSUPPORTED")
                val duration = if (c.has("durationMs")) c.num("durationMs", 1L..300000) else 60000
                // JS may issue its first request before the start reply reaches the UI queue.
                stop()
                extensions = requested
                traceId = id
                expires = elapsedRealtime() + duration
                main.postDelayed(drain, if ("transport" in requested) 100 else duration)
            }
            "stop" -> {
                if (c.has("traceId")) checkWire(c.id("traceId") == traceId, "NOT_FOUND")
                stop()
            }
            "clear" -> stop()
            "get", "list" -> Unit
            else -> refuse("INVALID_REQUEST")
        }
    }

    fun completed(c: Obj, result: Obj, id: String) {
        checkWire(result.str("action") == c.str("action"), "BAD_RESPONSE")
        result.num("generation")
        if (c.has("generation")) checkWire(c.num("generation") == result.num("generation"), "BAD_RESPONSE")
        if (c.str("action") == "start") checkWire(result.id("traceId") == id, "BAD_RESPONSE")
        if (c.has("traceId")) checkWire(c.id("traceId") == result.id("traceId"), "BAD_RESPONSE")
    }

    private val drain = object : Runnable {
        override fun run() {
            synchronized(this@RNBoxTrace) {
                if (elapsedRealtime() >= expires) return stop()
                try {
                    if ("transport" !in extensions) {
                        main.postDelayed(this, (expires - elapsedRealtime()).coerceAtLeast(1))
                        return
                    }
                    val records = network.drain(32)
                    if (records != "[]") {
                        val rows = parse("{\"rows\":$records}", INSPECTOR).array("rows")
                        for (row in rows) emit(obj("type" to "transportComplete", "scope" to scope, "data" to row))
                    }
                    main.postDelayed(this, 100)
                } catch (_: Exception) { stop() }
            }
        }
    }

    fun live(value: String) = traceId == value && elapsedRealtime() < expires &&
        link.live() && context.hasActiveReactInstance()

    // Execute directly in the promise method. Reposting even one of these markers
    // could move it past the stock NetworkingModule.sendRequest on this queue.
    @Synchronized fun transport(frame: Obj) {
        frame.exact("scope", "type", "data")
        checkWire("transport" in extensions && scope == frame["scope"] &&
            context.isOnNativeModulesQueueThread, "UNAVAILABLE")
        val d = frame.child("data")
        val attempt = d.num("attempt")
        val value = d.id("traceId")
        checkWire(live(value), "STALE_TARGET")
        when (frame.str("type")) {
            "open" -> {
                d.exact("traceId", "attempt", "remainingMs")
                val ms = d.num("remainingMs", 1L..300000)
                checkWire(network.open(this, value, attempt, minOf(expires, elapsedRealtime() + ms)), "UNAVAILABLE")
            }
            "confirm" -> {
                d.exact("traceId", "attempt", "rid")
                network.confirm(attempt, d.num("rid", 0L..MAX_SAFE))
            }
            "revoke" -> {
                d.exact("traceId", "attempt")
                network.revoke(attempt)
            }
            else -> refuse("INVALID_REQUEST")
        }
    }

    class Check(owner: RNBoxTrace, val id: String, val nonce: String, val tag: Int, val deadline: Long) {
        private val ref = WeakReference(owner)
        private val consumed = AtomicBoolean()
        val epoch = uuid()
        fun valid() = ref.get()?.let { trace ->
            trace.armed === this && elapsedRealtime() < minOf(deadline, trace.expires) &&
                trace.scope?.let { trace.link.eligible(id, it) } == true
        } == true
        fun consume(): Boolean {
            if (!consumed.compareAndSet(false, true) || !valid()) return false
            val trace = ref.get() ?: return false
            // Fabric materializes this exact payload immediately before invoking
            // its JS handler. Queue behind that turn so JS can finish the handler
            // before settlePress checks the private ticket.
            return trace.context.runOnJSQueueThread {
                trace.main.post { if (trace.armed === this) trace.settle(valid()) }
            }
        }
    }

    fun prepare(t: Obj, id: String, tag: Int, ms: Long): Obj {
        t.exact("traceId", "actionId", "nonce", "remainingMs")
        checkWire(supportsPress && "correlation" in extensions && live(t.id("traceId")), "SECURE")
        val nonce = t.id("nonce")
        checkWire(setOf(id, nonce, t.id("actionId"), t.id("traceId")).size == 4 &&
            nonces.size < 400 && nonces.add(nonce), "SECURE")
        val now = elapsedRealtime()
        val budget = minOf(ms, t.num("remainingMs", 1L..120000), expires - now)
        checkWire(budget > 0, "EXPIRED")
        armed = Check(this, id, nonce, tag, now + budget)
        return t.deepCopy().apply { addProperty("remainingMs", budget) }
    }

    private fun bind(check: Check, install: Boolean): Boolean = try {
        val holder = context.javaScriptContextHolder
        holder != null && context.isOnJSQueueThread && synchronized(holder) {
            val ptr = holder.get()
            ptr != 0L && RNBoxPress.binding(ptr, check.epoch, install)
        }
    } catch (_: Exception) { false } catch (_: LinkageError) { false }

    fun install(done: (Boolean) -> Unit) {
        val check = armed ?: refuse("STALE_TARGET")
        checkWire(context.runOnJSQueueThread {
            val ok = check.valid() && bind(check, true)
            main.post { done(ok && check.valid()) }
        }, "UNAVAILABLE")
    }

    fun press(view: View, tag: Int): Int {
        val check = armed ?: refuse("STALE_TARGET")
        checkWire(check.valid() && tag == check.tag && tag == view.id, "STALE_REF")
        return RNBoxPress.press(view, check)
    }

    fun awaitDispatch(done: (Boolean) -> Unit) {
        val check = armed ?: refuse("STALE_TARGET")
        settlement = done
        // A dropped Fabric event has no materialization callback. Reserve time
        // for a negative settlement and the ordinary press result.
        val budget = (check.deadline - elapsedRealtime()).coerceAtLeast(0)
        main.postDelayed(missingDispatch, minOf(1000L, budget / 2))
    }

    private fun settle(observed: Boolean) {
        val done = settlement ?: return
        settlement = null
        main.removeCallbacks(missingDispatch)
        done(observed)
    }

    fun release() {
        val check = armed ?: return
        armed = null
        settlement = null
        main.removeCallbacks(missingDispatch)
        if (context.hasActiveReactInstance()) context.runOnJSQueueThread { bind(check, false) }
    }
}
