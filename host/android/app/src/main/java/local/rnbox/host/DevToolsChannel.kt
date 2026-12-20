package local.rnbox.host

import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject

internal const val MAX_REPLY_BYTES = 256 * 1024
internal data class ToolReply(val result: JSONObject? = null, val code: String = "HOST_ERROR", val reason: String = "Invalid DevTools response")

// Owned by one ReactHost. Every phase has its own random ID, even for the same action.
internal class DevToolsChannel(private val send: (String) -> Unit) {
    private var closed = false
    var ready = false
        set(value) { field = value && !closed }

    fun close() {
        closed = true
        ready = false
        pending.clear()
    }

    fun fail() {
        val callbacks = pending.values.toList()
        close()
        callbacks.forEach { it(null) }
    }

    private val pending = mutableMapOf<String, (JSONObject?) -> Unit>()

    fun request(op: String, options: JSONObject, remaining: Long, complete: (ToolReply) -> Unit): () -> Unit {
        check(ready && remaining > 0)
        val id = UUID.randomUUID().toString()
        val json = JSONObject().put("id", id).put("op", op).put("timeoutMs", remaining)
        options.keys().forEach { json.put(it, options.get(it)) }
        pending[id] = { frame ->
            val reply = try {
                if (frame == null) ToolReply(reason = "React instance failed") else parseReply(frame, op, options)
            } catch (_: Exception) {
                ToolReply()
            }
            complete(reply)
        }
        try {
            send(json.toString())
        } catch (error: Exception) {
            pending.remove(id)
            throw error
        }
        return { pending.remove(id) }
    }

    fun receive(raw: String) {
        if (pending.isEmpty() || raw.length > MAX_REPLY_BYTES || raw.toByteArray().size > MAX_REPLY_BYTES) return
        val frame = try {
            JSONObject(raw)
        } catch (_: Exception) {
            return
        } catch (_: StackOverflowError) {
            return
        }
        val id = frame.opt("id") as? String ?: return
        pending.remove(id)?.invoke(frame)
    }
}

private fun parseReply(frame: JSONObject, op: String, options: JSONObject): ToolReply {
    if (frame.get("ok") == false) {
        val code = frame.get("code") as String
        require(frame.length() == 4 && frame.get("reason") is String)
        require(code in listOf("UNSUPPORTED", "NOT_FOUND", "AMBIGUOUS", "STALE_REF", "SESSION_BUSY", "TIMEOUT", "HOST_ERROR"))
        // Never echo exceptions from the app.
        return ToolReply(code = code, reason = "DevTools rejected $op ($code)")
    }
    require(frame.length() == 3 && frame.get("ok") == true)
    val result = frame.getJSONObject("result")
    checkResult(op, result)
    when (op) {
        "owners" -> {
            val tags = options.getJSONArray("tags")
            val expected = (0 until tags.length()).map { tags.getInt(it) }.toMutableSet()
            val owners = result.getJSONArray("owners")
            for (i in 0 until owners.length()) require(expected.remove(owners.getJSONObject(i).getInt("tag")))
        }
        "trace" -> require(result.get("recordingId") == options.get("recordingId"))
    }
    return ToolReply(result)
}

// The server also validates the public v1 schema. Reject unexpected data before
// relaying anything from the app, including opaque dictionaries and network payloads.
private typealias Check = (Any) -> Unit

private fun fields(vararg entries: Pair<String, Check>): Check {
    val spec = entries.associate { it.first.removeSuffix("?") to it.second }
    val required = entries.filterNot { it.first.endsWith("?") }.map { it.first }
    return { value ->
        val obj = value as JSONObject
        require(required.all { obj.has(it) })
        obj.keys().forEach { key -> spec.getValue(key)(obj.get(key)) }
    }
}

private fun array(limit: Int, item: Check): Check = { value ->
    val list = value as JSONArray
    require(list.length() <= limit)
    for (i in 0 until list.length()) item(list.get(i))
}

private fun oneOf(vararg allowed: String): Check = { require(it is String && it in allowed) }
private fun integer(min: Long, max: Long = 9007199254740991): Check = {
    require((it is Int || it is Long) && (it as Number).toLong() in min..max)
}
private val count = integer(0)
private val positive = integer(1)
private val tag = integer(1, Int.MAX_VALUE.toLong())
private val number: Check = { require(it is Number && it.toDouble().isFinite() && it.toDouble() >= 0) }
private val bool: Check = { require(it is Boolean) }
private val name: Check = { require(it is String && it.isNotBlank() && it.length <= 256) }
private val scalar: Check = { require(it is String && it.length <= 256) }
private val invalidPath = Regex("""^(?:/|\w+:)|(?:^|/)\.\.(?:/|$)|[\\?#]""")
private val source = fields("file" to { require(it is String && it.length in 1..512 && !invalidPath.containsMatchIn(it)) },
    "line" to positive, "column" to positive)
private val component = arrayOf("name" to name, "source?" to source)
private val values = array(64, fields("name" to name, "value" to scalar))
private val changes = array(64, fields("name" to name, "before" to scalar, "after" to scalar))
private val profile = fields("source" to oneOf("react"), "active" to bool, "timing" to bool, "commits" to count,
    "inclusiveMs?" to number, "scanMs" to number, "dropped" to count, "omitted" to count, "reason?" to name,
    "top" to array(10, fields(*component, "renders" to count, "inclusiveMs" to number, "selfMs" to number)))
private val method = oneOf("GET", "HEAD", "POST", "PUT", "DELETE", "PATCH", "OPTIONS", "OTHER")
private val state = oneOf("pending", "done", "error", "abort", "timeout")
private val status = integer(0, 599)
private val summary = arrayOf("seq" to count, "ms" to number, "durationMs?" to number)
private val schemas = mapOf(
    "owners" to fields("commitSeq" to count, "omitted" to count, "reason?" to name,
        "route?" to fields("source" to oneOf("react", "native", "fabric"), "name?" to name, "reason?" to name),
        "owners" to array(512, fields("tag" to tag, "components" to array(32, fields(*component)), "reason?" to name))),
    "react" to fields("source" to oneOf("react"), "commitSeq" to count, "omitted" to count, "reason?" to name,
        "commits?" to array(100, fields(*summary)),
        "components" to array(512, fields(*component, "id" to positive, "parentId?" to positive, "fabricTag?" to tag,
            "props?" to values, "styles?" to values, "hooks?" to values, "context?" to values, "changes?" to changes,
            "baseline?" to bool, "reason?" to name))),
    "profile" to profile,
    "network" to fields("source" to oneOf("xhr"), "dropped" to count, "pendingRequests" to count, "reason?" to name,
        "requests" to array(100, fields("id" to positive, "method" to method, "state" to state, "status?" to status,
            "ms" to number, "durationMs?" to number, "source?" to source, "actionId?" to name))),
    "trace" to fields("source" to oneOf("react"), "recordingId" to name, "profile" to profile, "pendingRequests" to count,
        "pendingHandlers" to count, "dropped" to count, "omitted" to count, "reason?" to name,
        "events" to array(200, fields(*summary, "type" to oneOf("action", "handler", "dispatch", "request", "response", "commit"),
            "actionId?" to name, "kind?" to oneOf("press", "fill", "back"), "tag?" to tag, "source?" to source,
            "requestId?" to positive, "method?" to method, "status?" to status, "state?" to state,
            "commitSeq?" to count, "omitted?" to count, "components?" to array(40, fields(*component,
                "id" to positive, "phase" to oneOf("mount", "update", "unmount"), "changes?" to changes))))),
    "beginAction" to fields("armed" to bool, "reason?" to name),
    "endAction" to fields("source" to oneOf("react"), "handlerDelivered" to oneOf("yes", "no", "unknown"), "reason?" to name),
)

private fun checkResult(op: String, result: JSONObject) {
    schemas.getValue(op)(result)
    val timing = when (op) {
        "profile" -> result
        "trace" -> result.getJSONObject("profile")
        else -> null
    }
    if (timing?.opt("timing") == false) {
        require(timing.has("reason") && !timing.has("inclusiveMs") && timing.getJSONArray("top").length() == 0)
    }
    result.optJSONObject("route")?.let { require(it.has("name") || it.has("reason")) }
}

// Same numeric limits and closed set of JS sources as jsSignalSchema.
// No application strings, runtime address, native events or mapped filenames.
private val diagnosticSchemas = run {
    val version: Check = { require(it is String && it.matches(Regex("[a-f0-9]{1,64}"))) }
    val bundle: Check = { require(it is String && it.matches(Regex("[a-f0-9]{16,64}"))) }
    val coordinates = arrayOf("bundleId?" to bundle,
        "frames?" to array(8, fields("line" to tag, "column" to integer(0, Int.MAX_VALUE.toLong()))))
    fun event(source: String, stage: String, vararg extra: Pair<String, Check>) =
        fields("source" to oneOf(source), "stage" to oneOf(stage), "code" to name, "dropped?" to tag, *extra)
    val js = event("js", "runtime", "fatal?" to bool, *coordinates)
    val react = event("react", "render", "fatal?" to bool, *coordinates)
    val console = event("console", "runtime", *coordinates)
    mapOf(
        "JS_EXCEPTION" to js, "JS_REJECTION" to js,
        "JS_COVERAGE_INCOMPLETE" to event("js", "runtime"),
        "REACT_ERROR" to react, "REACT_WARNING" to react,
        "REACT_COMMIT" to event("react", "render", "commitSeq" to tag, "revisionId?" to version),
        "HMR_APPLIED" to event("hmr", "hmr", "revisionId" to version),
        "HMR_ERROR" to event("hmr", "hmr", *coordinates),
        "CONSOLE_LOG" to event("console", "runtime", "logDropped?" to tag, *coordinates),
        "CONSOLE_WARNING" to console, "CONSOLE_ERROR" to console,
    )
}

internal fun jsDiagnostic(raw: String): JSONObject? = try {
    JSONObject(raw).also { signal ->
        diagnosticSchemas.getValue(signal.get("code") as String)(signal)
        if (signal.has("frames")) require(signal.has("bundleId") && signal.getJSONArray("frames").length() > 0)
    }
} catch (_: Exception) {
    null
} catch (_: StackOverflowError) {
    null
}
