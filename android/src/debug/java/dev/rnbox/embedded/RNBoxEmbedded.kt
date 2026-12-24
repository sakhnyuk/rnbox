package dev.rnbox.embedded

import android.os.Handler
import android.os.Looper
import android.os.SystemClock.elapsedRealtime
import com.facebook.react.bridge.*
import java.util.ArrayDeque

// All mutable command state lives on the UI queue. Metro polls and the native
// networking queue fence can invalidate work without waiting for a UI turn.
internal class RNBoxEmbedded(private val context: ReactApplicationContext) :
    ReactContextBaseJavaModule(context), LifecycleEventListener {
    private val runtime = uuid()
    private val views = Views(context, runtime)
    private val main = Handler(Looper.getMainLooper())
    private val link = Metro(context, runtime, ::receive, ::reset)
    private val trace = RNBoxTrace(context, link) { event -> main.post {
        if (event["scope"] == binding?.scope() && link.live()) {
            try { emit(event) } catch (_: Exception) { link.disconnect("disconnect") }
        }
    } }
    private var attached = false
    @Volatile private var closed = false
    private var receivePromise: Promise? = null
    private val events = ArrayDeque<String>()
    private var binding: Obj? = null
    private var ready: Obj? = null
    private val seen = mutableSetOf<String>()
    private var pending: Work? = null

    private class Work(val id: String, val command: Obj, val until: Long, val binding: Obj) {
        val op = command.str("op")
        var phase = "dispatch"
        var sentWrite = false
        var native: Obj? = null
        var dispatchObserved = false
        var tag: Int? = null
        var timeout: Runnable? = null
    }

    override fun getName() = NAME
    override fun initialize() {
        super.initialize()
        context.addLifecycleEventListener(this)
    }

    private fun onMain(promise: Promise, block: () -> Unit) {
        main.post {
            try {
                checkWire(!closed, "DISCONNECTED")
                block()
            } catch (e: Exception) {
                val code = (e as? Refusal)?.code ?: "BAD_RESPONSE"
                promise.reject(code, code)
                link.disconnect("disconnect")
            }
        }
    }

    @ReactMethod fun attach(json: String, promise: Promise) = onMain(promise) {
        val attach = parse(json, 512)
        attach.exact("version", "packageVersion", "projectId")
        attach.version()
        checkWire(attach.str("packageVersion") == BuildConfig.PACKAGE_VERSION, "VERSION_MISMATCH")
        checkWire(!attached, "BUSY")
        attached = true
        link.attach(attach.hex("projectId"))
        promise.resolve(obj("version" to VERSION, "packageVersion" to BuildConfig.PACKAGE_VERSION,
            "runtime" to runtime).toString())
    }

    @ReactMethod fun next(id: String, promise: Promise) = onMain(promise) {
        checkWire(attached && id == runtime && receivePromise == null, "STALE_TARGET")
        if (events.isEmpty()) receivePromise = promise else promise.resolve(events.removeFirst())
    }

    private fun emit(event: Obj) {
        val text = event.toString()
        checkWire(events.size < 64 && text.toByteArray().size <= FRAME, "TOO_LARGE")
        val promise = receivePromise
        receivePromise = null
        if (promise == null) events.addLast(text) else promise.resolve(text)
    }

    private fun reset(reason: String) {
        val old = binding
        binding = null
        ready = null
        pending?.timeout?.let { main.removeCallbacks(it) }
        pending = null
        trace.reset()
        views.retire()
        seen.clear()
        if (old != null) {
            events.clear()
            if (!closed) emit(obj("type" to "invalidate", "scope" to old.scope(), "reason" to reason))
        }
    }

    private fun receive(frame: Obj, received: Long) {
        if (closed || !link.live()) return
        try {
            frame.version()
            val current = frame.child("binding")
            if (frame.str("type") == "connected") {
                checkWire(binding == null)
                binding = current
                emit(obj("type" to "configure", "scope" to current.scope(), "platform" to "android"))
                return
            }
            checkWire(current == binding, "STALE_TARGET")
            when (frame.str("type")) {
                "cancel" -> pending?.takeIf { it.id == frame.id("id") }?.let { cancel(it) }
                "request" -> request(frame, received)
                else -> refuse("INVALID_REQUEST")
            }
        } catch (_: Exception) { link.disconnect("disconnect") }
    }

    @ReactMethod fun ready(json: String, promise: Promise) = onMain(promise) {
        val payload = parse(json)
        val current = binding
        if (current != null && payload["scope"] == current.scope()) {
            checkWire(payload.str("type") == "ready")
            checkWire(payload.keySet() - setOf("networkSources", "networkInspector", "bundleRevision") ==
                setOf("type", "scope", "capabilities", "missing", "unavailable"))
            if (payload.has("bundleRevision")) payload.id("bundleRevision")
            val caps = payload.names("capabilities")
            val coverage = caps + payload.names("unavailable") + payload.names("missing")
            checkWire(coverage.size == coverage.distinct().size && coverage.toSet() == operations - nativeOps)
            checkWire(("network" in caps) == payload.has("networkSources"))
            if (payload.has("networkSources")) {
                val sources = payload.child("networkSources")
                sources.exact("xhr", "fetch")
                val states = listOf(sources.str("xhr"), sources.str("fetch"))
                checkWire("ready" in states && states.all { it in setOf("ready", "unavailable", "missing") })
            }
            checkWire(!payload.has("networkInspector") || "network" in caps)
            val result = obj("type" to "ready", "version" to VERSION, "binding" to current)
            for (key in listOf("capabilities", "missing", "unavailable", "networkSources",
                "networkInspector", "bundleRevision")) payload[key]?.let { result.add(key, it) }
            nativeOps.forEach { result.array("capabilities").add(it) }
            trace.configure(current.scope(), result)
            ready = result
            link.send(result.bytes(), ready = true)
            pending?.let { work ->
                if (!supported(work, result)) fail(work, "UNAVAILABLE")
            }
        }
        promise.resolve(null)
    }

    private fun supported(work: Work, live: Obj): Boolean {
        val caps = live.names("capabilities")
        if (work.op == "networkInspector") return "network" in caps && live.has("networkInspector")
        if (work.command.has("ticket")) {
            val proof = live.getAsJsonObject("networkInspector")?.getAsJsonObject("extensions")
                ?.getAsJsonObject("correlation") ?: return false
            return proof.bool("ready") && "press" in proof.names("measures")
        }
        return work.op in caps
    }

    private fun request(frame: Obj, received: Long) {
        frame.exact("version", "type", "binding", "command", "id", "timeoutMs")
        val id = frame.id("id")
        checkWire(ready != null && pending == null && seen.size < 65536 && seen.add(id))
        val work = Work(id, frame.child("command"), received + frame.num("timeoutMs", 1L..120000), binding!!)
        pending = work
        val command = work.command
        try {
            val op = if (work.op == "networkInspector") "network" else work.op
            val live = ready!!
            if (!supported(work, live))
                refuse(if (op in live.names("unavailable")) "UNAVAILABLE" else "UNSUPPORTED")
            val timeout = Runnable { if (pending === work) fail(work, "TIMEOUT") }
            work.timeout = timeout
            main.postDelayed(timeout, remaining(work))
            when (work.op) {
                "inspect" -> {
                    command.exact("op")
                    finish(work, views.inspect())
                }
                "fill", "press" -> {
                    if (command.has("ticket")) {
                        checkWire(op == "press")
                        command.exact("op", "ref", "ticket")
                        val tag = views.target(command.child("ref")).tag
                        val budget = remaining(work)
                        val raw = command.child("ticket")
                        checkWire(raw.num("remainingMs") <= frame.num("timeoutMs"))
                        val ticket = trace.prepare(raw, id, tag, budget)
                        work.phase = "preparePress"
                        work.tag = tag
                        event(work, obj("ticket" to ticket, "tag" to tag, "remainingMs" to budget))
                    } else {
                        if (op == "fill") command.exact("op", "ref", "value") else command.exact("op", "ref")
                        finish(work, views.mutate(command, { beforeWrite(work) }))
                    }
                }
                else -> dispatch(work)
            }
        } catch (e: Exception) { fail(work, (e as? Refusal)?.code ?: "HOST_ERROR") }
    }

    private fun remaining(work: Work): Long {
        checkWire(!closed && link.eligible(work.id, work.binding) && work === pending && binding === work.binding, "STALE_TARGET")
        return (work.until - elapsedRealtime()).also { checkWire(it > 0, "TIMEOUT") }
    }

    private fun beforeWrite(work: Work) {
        remaining(work)
        checkWire(supported(work, ready!!), "UNAVAILABLE")
        work.sentWrite = true
    }

    private fun event(work: Work, data: Obj) {
        data.addProperty("type", work.phase)
        data.addProperty("id", work.id)
        data.add("scope", work.binding.scope())
        emit(data)
    }

    private fun dispatch(work: Work) {
        val c = work.command
        val command = c.deepCopy()
        var write = false
        when (work.op) {
            "owners", "react" -> {
                if (work.op == "owners" || c.has("ref")) {
                    c.exact("op", "ref")
                    work.tag = views.target(c.child("ref")).tag
                    command.remove("ref")
                } else c.exact("op")
            }
            "profile", "network" -> {
                c.exact("op", "mode")
                val modes = if (work.op == "profile") setOf("read", "start", "stop") else setOf("read", "clear")
                checkWire(c.str("mode") in modes)
                write = c.str("mode") != "read"
                if (work.op == "network" && write) trace.stop()
            }
            "logs", "errors" -> {
                checkWire((c.keySet() - setOf("since", "historyId")) == setOf("op"))
                if (c.has("since")) c.num("since", 0L..MAX_SAFE)
                if (c.has("historyId")) c.id("historyId")
            }
            "networkInspector" -> {
                c.bytes(16384)
                trace.validate(c, work.id)
                write = c.str("action") in setOf("start", "clear", "stop")
            }
            else -> refuse("UNSUPPORTED")
        }
        event(work, obj("command" to command, "tag" to work.tag, "remainingMs" to remaining(work)))
        work.sentWrite = write
    }

    @ReactMethod fun reply(json: String, promise: Promise) = onMain(promise) {
        val w = pending
        if (w == null) {
            promise.resolve(null)
            return@onMain
        }
        val reply = try {
            parse(json, if (w.op == "networkInspector") INSPECTOR else FRAME)
        } catch (error: Exception) {
            fail(w, (error as? Refusal)?.code ?: "BAD_RESPONSE")
            promise.resolve(null)
            return@onMain
        }
        if (w.phase != "install" && reply["scope"] == w.binding.scope() && reply.str("id") == w.id &&
            reply.str("phase") == w.phase && reply.str("type") == "reply") {
            try {
                remaining(w)
                if (!reply.bool("ok")) {
                    if (w.phase == "dispatch" && reply.str("outcome") == "rejected") w.sentWrite = false
                    fail(w, reply.str("code"))
                } else {
                    val result = reply.child("result")
                    when (w.phase) {
                        "preparePress" -> press(w, result)
                        "settlePress" -> {
                            val action = w.native!!
                            if (result.bool("delivered")) {
                                checkWire(w.dispatchObserved && action.str("nativeConfirmed") == "yes")
                                action.addProperty("handlerDelivered", "yes")
                                action.addProperty("actionId", w.command.child("ticket").id("actionId"))
                            }
                            finish(w, action)
                        }
                        else -> {
                            w.tag?.let { checkWire(views.target(w.command.child("ref")).tag == it, "STALE_REF") }
                            if (w.op == "networkInspector") trace.completed(w.command, result, w.id)
                            finish(w, result)
                        }
                    }
                }
            } catch (e: Exception) { fail(w, (e as? Refusal)?.code ?: "BAD_RESPONSE") }
        }
        promise.resolve(null)
    }

    private fun press(w: Work, result: Obj) {
        checkWire(result.bool("armed"), "UNAVAILABLE")
        val ticket = w.command.child("ticket")
        w.phase = "install"
        trace.install { installed ->
            if (pending !== w) return@install
            try {
                checkWire(installed, "UNAVAILABLE")
                val action = views.mutate(w.command, { beforeWrite(w) }) { trace.press(it, w.tag!!) }
                w.native = action
                fun settle(confirmed: Boolean) {
                    if (pending !== w) return
                    try {
                        remaining(w)
                        w.dispatchObserved = confirmed
                        w.phase = "settlePress"
                        event(w, obj("nonce" to ticket.id("nonce"), "nativeConfirmed" to confirmed))
                    } catch (e: Exception) { fail(w, (e as? Refusal)?.code ?: "HOST_ERROR") }
                }
                if (action.str("nativeConfirmed") == "yes") trace.awaitDispatch(::settle)
                else settle(false)
            } catch (e: Exception) { fail(w, (e as? Refusal)?.code ?: "HOST_ERROR") }
        }
    }

    @ReactMethod fun transport(json: String, promise: Promise) {
        try {
            checkWire(!closed && link.live(), "DISCONNECTED")
            trace.transport(parse(json, 2048))
            promise.resolve(null)
        } catch (_: Exception) { promise.reject("UNAVAILABLE", "UNAVAILABLE") }
    }

    private fun clear(w: Work) {
        pending = null
        w.timeout?.let { main.removeCallbacks(it) }
        if (w.command.has("ticket")) trace.release()
    }

    private fun cancel(w: Work) {
        clear(w)
        if (w.op == "networkInspector" && w.command.str("action") == "start") trace.cancelStart(w.id)
        try { emit(obj("type" to "cancel", "id" to w.id, "scope" to w.binding.scope())) }
        catch (_: Exception) { link.disconnect("disconnect") }
    }

    private fun respond(w: Work, fields: Obj) {
        fields.addProperty("type", "response")
        fields.addProperty("version", VERSION)
        fields.add("binding", w.binding)
        fields.addProperty("id", w.id)
        link.send(fields.bytes(if (w.op == "networkInspector") INSPECTOR else FRAME))
    }

    private fun finish(w: Work, result: Obj) {
        remaining(w)
        respond(w, obj("ok" to true, "result" to result))
        clear(w)
    }

    private fun fail(w: Work, code: String) {
        if (pending !== w) return
        cancel(w)
        respond(w, obj("ok" to false, "code" to code, "outcome" to if (w.sentWrite) "unknown" else "rejected"))
    }

    override fun onHostPause() = link.pause()
    override fun onHostDestroy() = link.pause()
    override fun onHostResume() { if (attached) link.resume() }
    override fun invalidate() {
        closed = true
        context.removeLifecycleEventListener(this)
        link.close()
        main.post {
            events.clear()
            receivePromise?.reject("DISCONNECTED", "DISCONNECTED")
            receivePromise = null
        }
        super.invalidate()
    }
}
