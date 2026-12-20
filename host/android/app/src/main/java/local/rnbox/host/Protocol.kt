package local.rnbox.host

import java.net.URI
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject

private const val EMULATOR_HOST = "10.0.2.2"
private val link = Regex("rnbox://connect[?]port=([0-9]{1,5})&token=([0-9a-f]{64})")

// Keep the authenticated Upgrade and the strict v1 hello on the same declaration.
internal class HostResources(asyncStorage: Boolean, mmkv: Boolean) {
    private val states = mapOf(
        "cookies" to "shared",
        "network" to "shared",
        "files" to "shared",
        "mmkv" to if (mmkv) "shared" else "unsupported",
        "asyncStorage" to if (asyncStorage) "isolated" else "unsupported",
    )
    val header = states.entries.joinToString(";", prefix = "1;") { (name, state) -> "$name=$state" }
    val shared = states.filterValues { it == "shared" }.keys
}

private val buildResources = HostResources(SESSION_ASYNC_STORAGE, BuildConfig.RNBOX_MMKV)

internal fun connectionRequest(uri: String, resources: HostResources = buildResources): Request? {
    val match = link.matchEntire(uri) ?: return null
    val port = match.groupValues[1].toInt()
    if (port !in 1..65535) return null
    return Request.Builder()
        .url("ws://$EMULATOR_HOST:$port/host")
        .header("Authorization", "Bearer " + match.groupValues[2])
        .header("X-RNBox-Resources", resources.header)
        .build()
}

internal fun hello(
    run: String, buildKey: String = "", capture: Boolean = false, resources: HostResources = buildResources,
): JSONObject = JSONObject()
    .put("version", 1)
    .put("hostRunId", run)
    .put("platform", "android")
    .put("capabilities", JSONArray(listOf("create", "inspect", "show", "hide", "reset", "destroy", "press", "fill",
        "react", "profile", "network", "trace", "back", "diagnostics")).apply {
        if (capture) put("screenshot").put("frame").put("cancelCapture")
    })
    .put("sharedResources", JSONArray(resources.shared))
    .apply { if (buildKey.isNotEmpty()) put("buildKey", buildKey) }

internal class BundleSpec(val url: String, val component: String) {
    val uri = URI(url)

    init {
        require(uri.scheme == "http" && uri.port in 1..65535)
        require(url == "http://$EMULATOR_HOST:${uri.port}/index.bundle?platform=android&dev=true&minify=false&lazy=false")
    }
}

private fun JSONObject.id(key: String): String = (get(key) as String).also { require(it.isNotBlank()) }

private fun JSONObject.name(key: String) = id(key).also { require(it.length <= 256) }

private fun JSONObject.positive(key: String): Long {
    val value = get(key)
    require(value is Int || value is Long)
    return (value as Number).toLong().also { require(it in 1..9007199254740991L) }
}

internal class ElementRef(ref: JSONObject) {
    val run = ref.id("hostRunId")
    val id = ref.id("sessionId")
    val generation = ref.positive("generation")
    val revision = ref.positive("revision")
    val elementId = ref.id("elementId")

    init {
        require(ref.length() == 5)
    }
}

internal class Command(message: String, receivedAt: Long) {
    private val frame = JSONObject(message)
    private val request = frame.getJSONObject("request")
    val run = request.id("hostRunId")
    val id = request.id("sessionId")
    val generation = request.positive("generation")
    val requestId = request.id("requestId")
    val op = request.id("op")
    val ref = when {
        op == "press" || op == "fill" -> ElementRef(request.getJSONObject("ref"))
        (op == "react" || op == "screenshot") && request.has("ref") -> ElementRef(request.getJSONObject("ref"))
        else -> null
    }
    val revision = if (op == "screenshot") request.positive("revision") else null
    val captureId = if (op == "cancelCapture") request.id("captureId") else null
    val temporary = op == "hide" && request.has("temporary")
    val text = if (op == "fill") request.get("text") as String else null
    val owners = op == "inspect" && request.has("react")
    val options = JSONObject()
    val deadline = receivedAt + request.positive("timeoutMs").also { require(it <= Int.MAX_VALUE) }

    init {
        require(request.positive("version") == 1L)
        when (op) {
            "create" -> {
                request.id("project")
                request.id("name")
                require(request.length() == 9)
            }
            "reset", "destroy", "show", "frame", "back" -> require(request.length() == 7)
            "hide" -> require(if (temporary) request.length() == 8 && request.get("temporary") == true else request.length() == 7)
            "screenshot" -> {
                require(request.length() == if (ref == null) 8 else 9)
                require(ref == null || (ref.revision == revision && ref.run == run && ref.id == id && ref.generation == generation))
            }
            "cancelCapture" -> require(request.length() == 8 && requestId != captureId)
            "inspect" -> require(if (owners) request.length() == 8 && request.get("react") == true else request.length() == 7)
            "react" -> {
                if (request.has("component")) options.put("component", request.name("component"))
                require(request.length() == (if (ref == null) 7 else 8) + options.length())
            }
            "profile", "network", "trace" -> {
                val mode = request.id("mode")
                require(if (op == "network") mode in listOf("read", "clear") else mode in listOf("start", "read", "stop"))
                options.put("mode", mode)
                if (op == "trace") {
                    options.put("recordingId", request.name("recordingId"))
                    options.put("actionId", request.name("actionId"))
                }
                require(request.length() == 7 + options.length())
            }
            "press" -> require(request.length() == 8)
            "fill" -> require(request.length() == 9)
            else -> error("Unsupported protocol operation")
        }
        if (op != "create" && op != "reset") require(frame.length() == 1)
    }

    fun bundle(): BundleSpec {
        val runtime = frame.getJSONObject("runtime")
        require(frame.length() == 2 && runtime.length() == 2)
        return BundleSpec(runtime.id("bundleUrl"), runtime.id("componentName"))
    }

    private fun envelope() = JSONObject()
        .put("version", 1).put("hostRunId", run).put("requestId", requestId)
        .put("sessionId", id).put("generation", generation).put("op", op)

    fun success(): JSONObject = envelope().put("ok", true).apply {
        if (op == "cancelCapture") put("captureId", captureId)
        if (op == "reset") put("nextGeneration", generation + 1)
    }

    fun failure(code: String, reason: String, unknown: Boolean = false): JSONObject =
        envelope().put("ok", false).put("error", JSONObject()
            .put("code", code).put("reason", reason)
            .put("outcome", if (unknown) "unknown" else "rejected"))
}
