package local.rnbox.host

import org.json.JSONObject

private val diagnosticId = Regex("[a-zA-Z0-9_.:-]{1,128}")
private const val MAX_SIGNAL = 4096
private const val MAX_PENDING = 32

// Owned by one attempt, not just by a generation. A rejected reset can be
// followed by another attempt with the very same target generation.
internal class RuntimeDiagnostics(command: Command, private val deliver: (JSONObject) -> Boolean) {
    private val run = command.run
    private val id = command.id
    private val generation = if (command.op == "reset") command.generation + 1 else command.generation
    private val requestId = command.requestId
    private val pending = ArrayDeque<JSONObject>()
    private var closed = !listOf(run, id, requestId).all { diagnosticId.matches(it) } || generation !in 1..Int.MAX_VALUE
    private var dropped = 0L
    private var logDropped = 0L

    // Both counters can be present on a log. Never reclassify an unknown
    // upstream loss just because its carrier happens to be console.log.
    private fun lost(event: JSONObject) = synchronized(pending) {
        val log = event.getString("code") == "CONSOLE_LOG"
        dropped += event.optInt("dropped", 0).toLong() + if (log) 0 else 1
        if (log) logDropped += event.optInt("logDropped", 0).toLong() + 1
    }

    // Native module thread. Bound the queue before posting to the main looper.
    // One runnable drains a batch instead of posting once per log entry.
    fun receive(raw: String, post: (() -> Unit) -> Unit) {
        if (raw.length > MAX_SIGNAL || raw.toByteArray().size > MAX_SIGNAL) return
        val signal = jsDiagnostic(raw) ?: return
        synchronized(pending) {
            if (closed) return
            if (pending.size >= MAX_PENDING) {
                lost(signal)
                return
            }
            pending.addLast(signal)
            if (pending.size > 1) return
        }
        post(::drain)
    }

    // Only the main looper can send frames or retire a runtime. A failure
    // callback can overtake the drain runnable, so flush before reporting it.
    private fun drain() {
        val batch = synchronized(pending) {
            if (closed || pending.isEmpty()) return
            pending.toList().also { pending.clear() }
        }
        batch.forEach(::emit)
    }

    fun close() = synchronized(pending) {
        closed = true
        pending.clear()
    }

    fun native(code: String) {
        drain()
        val stage = if (code == "NATIVE_READY" || code == "NATIVE_LOAD_FAILED") "load" else "runtime"
        emit(JSONObject().put("source", "native").put("stage", stage).put("code", code))
    }

    private fun emit(event: JSONObject) {
        fun append(name: String, count: Long) {
            if (count != 0L) event.put(name, minOf(Int.MAX_VALUE.toLong(), event.optInt(name, 0) + count).toInt())
        }
        synchronized(pending) {
            if (closed) return
            append("dropped", dropped)
            dropped = 0
            if (event.getString("code") == "CONSOLE_LOG") {
                append("logDropped", logDropped)
                logDropped = 0
            }
        }
        val frame = JSONObject().put("version", 1).put("hostRunId", run).put("sessionId", id)
            .put("generation", generation).put("requestId", requestId).put("diagnostic", event)
        if (!deliver(frame)) lost(event)
    }
}
