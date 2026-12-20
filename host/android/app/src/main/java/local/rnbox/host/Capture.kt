package local.rnbox.host

import org.json.JSONArray
import org.json.JSONObject

internal class CaptureFailure(val code: String, val reason: String) : RuntimeException(reason)

internal fun unsupported(reason: String): Nothing = throw CaptureFailure("UNSUPPORTED", reason)

// All callbacks are on the main looper. stop must drain any in-flight window read
// before acknowledging cancellation, even when the outer deadline already expired.
internal interface WindowRead {
    fun start(verify: () -> Unit, complete: (Result<JSONObject>) -> Unit)
    fun validate()
    fun stop(drained: () -> Unit)
}

internal class Capture(
    val command: Command,
    private val runtime: SessionRuntime,
    private val snapshot: NativeTree,
    private val afterShow: Boolean,
    inspectedCommit: Long?,
    private val owns: () -> Boolean,
    private val now: () -> Long,
    private val schedule: (Long, () -> Unit) -> (() -> Unit),
    private val complete: (JSONObject) -> Unit,
) {
    private var stopping = false
    private var cancelTimer: () -> Unit = {}
    private var cancelCall: () -> Unit = {}
    private var reader: WindowRead? = null
    private var commit = inspectedCommit
    private val hook = runtime.tools.ready
    private val ref = command.ref
    private var target: Any? = null
    private var frame = snapshot
    private var initial = true

    fun start() {
        cancelTimer = schedule((command.deadline - now()).coerceAtLeast(0)) {
            cancel("TIMEOUT", "Timed out waiting for a stable window")
        }
        guarded {
            if (ref != null && (ref.run != command.run || ref.id != command.id || ref.generation != command.generation))
                stale()
            verify()
            readCommit {
                verify()
                val source = runtime.windowRead(command, target) ?: unsupported("Window capture unavailable")
                reader = source
                source.start(::verify) { result ->
                    guarded {
                        val response = result.getOrThrow()
                        readCommit {
                            verify()
                            source.validate()
                            deadline()
                            finish(response)
                        }
                    }
                }
            }
        }
    }

    private fun stale(): Nothing = if (ref != null)
        throw CaptureFailure("STALE_REF", "Component changed, inspect again after show")
    else throw CaptureFailure("STALE_TREE", "Surface changed during capture")

    private fun deadline() {
        if (now() >= command.deadline) throw CaptureFailure("TIMEOUT", "Window capture deadline exceeded")
    }

    private fun verify() {
        deadline()
        if (stopping || !owns()) throw CaptureFailure("WINDOW_BUSY", "Window owner changed")
        if (runtime.failed) throw CaptureFailure("HOST_ERROR", "React instance failed")
        val nodes = runtime.nodes()
        if (nodes.isEmpty() || !nodes.first().state.visible) unsupported("Session root is not visible")
        if (nodes.any { it.state.secure }) unsupported("Protected input on session surface")
        if (initial && command.op == "frame") frame = snapshot.prepare(nodes)
        if (initial && command.revision != null && frame.revision != command.revision) stale()
        if (!frame.matches(nodes)) {
            if (!initial || ref == null || !afterShow || !snapshot.matchesAfterShow(nodes)) stale()
            // Only window visibility changed. Subsequent checks use the exact visible tree.
            frame = snapshot.prepare(nodes)
        }
        if (initial && ref != null) {
            val node = snapshot.resolve(ref) ?: stale()
            if (!node.state.sessionVisible || node.state.occluded == true || node.state.fabricTag == null)
                unsupported("Component is not visibly mounted")
            target = node.identity.get() ?: stale()
        }
        initial = false
        deadline()
    }

    private fun readCommit(next: () -> Unit) {
        if (hook != runtime.tools.ready) stale()
        if (!hook) {
            if (commit != null) stale()
            return next()
        }
        val remaining = command.deadline - now()
        if (remaining <= 0) throw CaptureFailure("TIMEOUT", "React commit deadline exceeded")
        cancelCall = runtime.tools.request("owners", JSONObject().put("tags", JSONArray()), remaining) { answer ->
            guarded {
                val current = answer.result?.getLong("commitSeq")
                    ?: throw CaptureFailure(answer.code, "Cannot confirm React commit")
                if (commit != null && current != commit) stale()
                commit = current
                next()
            }
        }
    }

    private fun guarded(block: () -> Unit) {
        if (stopping) return
        try {
            block()
        } catch (e: CaptureFailure) {
            cancel(e.code, e.reason)
        } catch (_: Exception) {
            cancel("HOST_ERROR", "Cannot validate session window")
        }
    }

    fun cancel(code: String, reason: String) = finish(command.failure(code, reason))

    private fun finish(response: JSONObject) {
        if (stopping) return
        stopping = true
        cancelTimer()
        cancelCall()
        val source = reader
        if (source == null) complete(response) else source.stop { complete(response) }
    }
}
