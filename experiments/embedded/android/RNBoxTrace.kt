package rnbox.template

import android.os.SystemClock.elapsedRealtime
import android.util.JsonReader
import android.util.JsonToken
import com.facebook.react.bridge.*
import java.io.StringReader
import java.lang.ref.WeakReference
import java.util.Timer
import java.util.TimerTask
import java.util.UUID
import org.json.JSONObject

// Android JSONObject accepts duplicate names and coerces numbers and booleans.
// Accept only the bounded, exact JSON shapes sent by the private JS adapter.
private typealias Fields = Map<String, Any>

private fun JsonReader.fields(nested: Boolean): Fields {
    val result = mutableMapOf<String, Any>()
    beginObject()
    while (hasNext()) {
        val key = nextName()
        require(key !in result && result.size < 8)
        result[key] = when (peek()) {
            JsonToken.STRING -> nextString()
            JsonToken.NUMBER -> nextString().toLong().also { require(it in 0..9007199254740991L) }
            JsonToken.BEGIN_ARRAY -> {
                require(key == "extensions" && !nested)
                beginArray()
                val extensions = mutableSetOf<String>()
                while (hasNext()) {
                    require(peek() == JsonToken.STRING && extensions.size < 2 && extensions.add(nextString()))
                }
                endArray()
                extensions
            }
            JsonToken.BEGIN_OBJECT -> {
                require(!nested && key == "value")
                fields(true)
            }
            else -> error("Invalid type")
        }
    }
    endObject()
    return result
}

private fun parse(text: String): Fields {
    require(text.length <= 2048)
    return JsonReader(StringReader(text)).use {
        val fields = it.fields(false)
        require(it.peek() == JsonToken.END_DOCUMENT)
        fields
    }
}

private fun Fields.uuid(key: String): String = (get(key) as String).also {
    require(it.length == 36 && UUID.fromString(it).toString().equals(it, ignoreCase = true))
}
private fun Fields.budget() = (get("remainingMs") as Long).also { require(it in 1..300000L) }

internal class RNBoxTrace(private val context: ReactApplicationContext) {
    private val keys = setOf("captureId", "generation", "epoch")
    @Volatile private var key: Fields? = null
    private var expires = 0L
    @Volatile private var lease = 0L
    @Volatile private var closed = false
    private var timer: Timer? = null
    private var press = false
    private var transport = false
    private val nonces = mutableSetOf<String>()
    private var surface = 0L
    // NETWORK begin
    private val network = RNBoxNetwork(context, RNBoxConnection.policy.getValue("networkInspector"))
    // NETWORK end

    private fun pressAvailable(): Boolean {
        // PRESS begin
        return RNBoxPress.linked()
        // PRESS end
        // NO_PRESS begin
        return false
        // NO_PRESS end
    }

    private fun measures(): List<String> {
        // NETWORK begin
        return network.measures()
        // NETWORK end
        // NO_NETWORK begin
        return emptyList()
        // NO_NETWORK end
    }

    fun constants(values: MutableMap<String, Any>) {
        values["traceABI"] = 1
        values["tracePress"] = pressAvailable()
        values["traceMeasures"] = measures()
    }

    // PRESS begin
    // Only dereference the holder from its own JS thread. A late release
    // cannot remove a different generation's binding.
    private var bound: String? = null
    private var boundHolder: JavaScriptContextHolder? = null
    private fun bind(epoch: String, install: Boolean): Boolean {
        if (!context.isOnJSQueueThread) return false
        val holder = if (install) context.javaScriptContextHolder else boundHolder
        if (holder == null) return false
        return synchronized(holder) {
            val address = holder.get()
            if (address == 0L) return@synchronized !install
            if (!RNBoxPress.binding(address, epoch, install)) return@synchronized false
            boundHolder = if (install) holder else null
            true
        }
    }

    @Synchronized private fun release(epoch: String) {
        if (bound == epoch && bind(epoch, false)) {
            bound = null
            boundHolder = null
        }
    }

    private var armed: Pair<Fields, Check>? = null
    private var serial = 0L

    private var attached = false

    @Synchronized fun attach() { attached = true }

    @Synchronized fun retire() {
        attached = false
        surface++
        armed = null
    }

    internal class Check(owner: RNBoxTrace, val epoch: String, val nonce: String,
                         private val surface: Long, private val serial: Long, private val deadline: Long) {
        private val owner = WeakReference(owner)
        private val consumed = java.util.concurrent.atomic.AtomicBoolean()
        fun valid(): Boolean {
            val current = owner.get() ?: return false
            return synchronized(current) {
                current.press && current.surface == surface && current.serial == serial &&
                    current.live(epoch) && elapsedRealtime() < deadline
            }
        }
        fun consume() = consumed.compareAndSet(false, true) && valid()
    }

    // arm runs synchronously on JS. The deadline covers both native queues.
    private fun arm(fields: Fields, now: Long): String {
        require(press && attached && fields.keys == keys + setOf("nonce", "remainingMs") && matches(fields))
        val nonce = fields.uuid("nonce")
        val deadline = minOf(expires, now + fields.budget().also { require(it <= 120000) })
        require(elapsedRealtime() < deadline && nonces.size < 1024 && nonces.add(nonce))
        armed = fields to Check(this, fields.uuid("epoch"), nonce, surface, ++serial, deadline)
        return "true"
    }

    @Synchronized fun ticket(value: String): Check? {
        val pending = armed ?: return null
        return try {
            val fields = parse(value)
            if (pending.first != fields) return null
            armed = null
            pending.second.takeIf { it.valid() }
        } catch (_: Exception) { null }
    }
    // PRESS end

    fun live(epoch: String): Boolean = key?.get("epoch") == epoch && !closed &&
        elapsedRealtime() < lease && context.hasActiveReactInstance()

    private fun matches(fields: Fields) = key?.all { (k, v) -> fields[k] == v } == true && live(fields.uuid("epoch"))

    private fun revoke() {
        key = null
        press = false
        transport = false
        nonces.clear()
        timer?.cancel()
        timer = null
        // NETWORK begin
        network.clear()
        // NETWORK end
        // PRESS begin
        armed = null
        bound?.let { epoch ->
            if (context.isOnJSQueueThread) release(epoch)
            else context.runOnJSQueueThread { release(epoch) }
        }
        // PRESS end
    }

    @Synchronized fun invalidate() {
        closed = true
        revoke()
    }

    @Synchronized private fun sweep(epoch: String) {
        if (key?.get("epoch") != epoch) return
        // PRESS begin
        if (armed?.second?.valid() == false) armed = null
        // PRESS end
        if (!live(epoch)) revoke()
        // NETWORK begin
        else network.sweep()
        // NETWORK end
    }

    private fun activate(q: Fields, now: Long): String {
        require(key == null && q.keys == setOf("op", "captureId", "generation", "extensions", "remainingMs"))
        val capture = q.uuid("captureId")
        val generation = q.getValue("generation") as Long
        val budget = q.budget()
        val requested = q.getValue("extensions") as Set<*>
        require(generation > 0 && requested.isNotEmpty() && requested.all { it == "correlation" || it == "transport" })
        val epoch = UUID.randomUUID().toString()
        require("correlation" !in requested || pressAvailable())
        require("transport" !in requested || measures().isNotEmpty())
        key = mapOf("captureId" to capture, "generation" to generation, "epoch" to epoch)
        expires = now + budget
        lease = minOf(expires, now + 2000)
        try {
            // PRESS begin
            bound?.let { release(it) }
            if ("correlation" in requested) {
                require(bind(epoch, true))
                bound = epoch
                press = true
            }
            // PRESS end
            transport = "transport" in requested
            require(live(epoch))
            timer = Timer("RNBox expiry", true).also {
                it.schedule(object : TimerTask() { override fun run() = sweep(epoch) }, 100L, 100L)
            }
            return JSONObject().put("epoch", epoch).toString()
        } catch (e: Throwable) {
            revoke()
            throw e
        }
    }

    @Synchronized fun command(command: String): String = try {
        val now = elapsedRealtime()
        require(!closed && context.isOnJSQueueThread && context.hasActiveReactInstance())
        val q = parse(command)
        if (key != null && now >= lease) revoke()
        when (q["op"]) {
            "activate" -> activate(q, now)
            "close" -> {
                require(q.keys == keys + "op" && matches(q))
                revoke()
                "true"
            }
            "renew" -> {
                require(q.keys == keys + setOf("op", "remainingMs") && matches(q))
                expires = minOf(expires, now + q.budget())
                lease = minOf(expires, now + 2000)
                "true"
            }
            // PRESS begin
            "arm" -> {
                require(q.keys == setOf("op", "value"))
                @Suppress("UNCHECKED_CAST")
                arm(q.getValue("value") as Fields, now)
            }
            // PRESS end
            // NETWORK begin
            "drain" -> {
                require(transport && q.keys == keys + setOf("op", "limit") && matches(q))
                val limit = q.getValue("limit") as Long
                require(limit in 1..32L)
                network.drain(limit.toInt())
            }
            "revoke" -> {
                require(transport && q.keys == setOf("op", "value"))
                @Suppress("UNCHECKED_CAST")
                val value = q.getValue("value") as Fields
                require(value.keys == keys + "attempt" && matches(value) && (value.getValue("attempt") as Long) > 0)
                network.revoke(value).toString()
            }
            // NETWORK end
            else -> "false"
        }
    } catch (_: Exception) { "false" } catch (_: LinkageError) { "false" }

    // NETWORK begin
    private fun Double.unsigned(max: Long = 9007199254740991L) =
        this >= 0.0 && this <= max.toDouble() && toLong().toDouble() == this

    private fun attemptScope(captureId: String, generation: Double, epoch: String, attempt: Double): Fields? {
        val current = key ?: return null
        if (!transport || !live(epoch) || current["captureId"] != captureId ||
            (current["generation"] as Long).toDouble() != generation || !attempt.unsigned() || attempt < 1) return null
        return current
    }

    @Synchronized fun open(captureId: String, generation: Double, epoch: String, attempt: Double,
                           routeIndex: Double, remainingMs: Double): Boolean {
        val now = elapsedRealtime()
        if (!context.isOnJSQueueThread || !routeIndex.unsigned(31) ||
            !remainingMs.unsigned(300000) || remainingMs < 1) return false
        val current = attemptScope(captureId, generation, epoch, attempt) ?: return false
        val fields = current + mapOf("attempt" to attempt.toLong(), "routeIndex" to routeIndex.toLong(),
            "remainingMs" to remainingMs.toLong())
        return try {
            network.open(this, fields, minOf(expires, now + remainingMs.toLong()))
        } catch (_: Exception) { false } catch (_: LinkageError) { false }
    }

    @Synchronized fun confirm(captureId: String, generation: Double, epoch: String, attempt: Double, rid: Double) {
        if (!context.isOnNativeModulesQueueThread || !rid.unsigned() ||
            attemptScope(captureId, generation, epoch, attempt) == null) return
        network.confirm(attempt.toLong(), rid.toLong())
    }

    fun forward(permit: String, method: String, url: String, id: Double, headers: ReadableArray?,
                data: ReadableMap?, responseType: String, incremental: Boolean, timeout: Double, credentials: Boolean) {
        val value = try { parse(permit) } catch (_: Exception) { null }
        network.forward(value, method, url, id, headers, data, responseType, incremental, timeout, credentials)
    }
    // NETWORK end
}
