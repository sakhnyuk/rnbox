package local.rnbox.host

import org.json.JSONArray
import org.json.JSONObject

// One instance per generation. The registry retires every operation on the main
// looper before a lifecycle transition can replace this runtime or its storage.
internal class SurfaceCommands(
    private val runtime: SessionRuntime,
    private val now: () -> Long,
    private val schedule: (Long, () -> Unit) -> (() -> Unit),
    private val ownsWindow: () -> Boolean,
    private val reply: (JSONObject) -> Unit,
) {
    var tree = NativeTree()
        private set
    val busy get() = active.isNotEmpty()
    private var hidden: NativeTree? = null
    val afterShow get() = hidden === tree
    var inspectedCommit: Long? = null
        private set

    fun beforeShow() {
        hidden = tree.takeIf { it.revision > 0 && runCatching { it.matches(runtime.nodes()) }.getOrDefault(false) }
    }

    private val active = mutableSetOf<Operation>()
    private var lastCommit = 0L

    fun accept(c: Command) {
        hidden = null
        val ref = c.ref
        if (ref != null && (ref.run != c.run || ref.id != c.id || ref.generation != c.generation)) {
            return reply(c.failure("STALE_REF", "Reference belongs to a different session"))
        }
        val operation = Operation(c)
        if (active.size >= 16 || (operation.action && active.any { it.action })) {
            return reply(c.failure("SESSION_BUSY", "Session command in progress"))
        }
        active.add(operation)
        operation.start()
    }

    fun retire(notify: Boolean) {
        for (operation in active.toList()) operation.cancel(notify)
    }

    private inner class Operation(val c: Command) {
        val action = c.op == "press" || c.op == "fill" || c.op == "back"
        private var dispatched = false
        private var observation: JSONObject? = null
        private var cancelTimer: () -> Unit = {}
        private var cancelCall: () -> Unit = {}

        fun start() {
            cancelTimer = schedule(c.deadline - now()) { fail("TIMEOUT", "Deadline exceeded") }
            guard {
                when {
                    c.op == "inspect" -> inspect()
                    action -> act()
                    else -> read()
                }
            }
        }

        private fun guard(block: () -> Unit) {
            if (this !in active) return
            try {
                when {
                    now() >= c.deadline -> fail("TIMEOUT", "Deadline exceeded")
                    runtime.failed -> fail("HOST_ERROR", runtime.failureReason ?: "React instance failed")
                    else -> block()
                }
            } catch (_: Exception) {
                fail("HOST_ERROR", "Cannot complete surface operation")
            }
        }

        fun cancel(notify: Boolean) {
            finish(if (notify) c.failure("STALE_SESSION", "Lifecycle change started", dispatched) else null)
        }

        private fun fail(code: String, message: String) = finish(c.failure(code, message, dispatched))

        private fun finish(response: JSONObject?) {
            if (!active.remove(this)) return
            cancelCall()
            cancelTimer()
            // If validation failed between arming and input, release only this action.
            // If JS is unavailable the beginAction TTL expires independently.
            val remaining = c.deadline - now()
            if (observation != null && remaining > 0 && !runtime.failed) {
                runCatching { runtime.tools.request("endAction", observation!!.put("cancel", true), remaining) {}.invoke() }
            }
            if (response != null) reply(response)
        }

        private fun call(op: String, options: JSONObject, then: (ToolReply) -> Unit) {
            val remaining = c.deadline - now()
            if (remaining <= 0) return fail("TIMEOUT", "Deadline exceeded")
            if (!runtime.tools.ready) return fail("UNSUPPORTED", "React DevTools unavailable")
            cancelCall = runtime.tools.request(op, options, remaining) { response ->
                guard { then(response) }
            }
        }

        private fun inspect() {
            val previous = tree
            val nodes = runtime.nodes()
            if (now() >= c.deadline) return fail("TIMEOUT", "Deadline exceeded")
            val candidate = tree.prepare(nodes)
            fun publish(result: JSONObject?, reason: String?) {
                val snapshot = candidate.json(result, reason)
                // Include encoding in the deadline. Bound the final native payload as well.
                if (snapshot.toString().toByteArray().size > 4 * 1024 * 1024) {
                    return fail("HOST_ERROR", "Native snapshot exceeds size limit")
                }
                guard {
                    tree = candidate
                    inspectedCommit = result?.getLong("commitSeq")
                    if (result != null) lastCommit = result.getLong("commitSeq")
                    finish(c.success().put("tree", snapshot))
                }
            }
            if (!c.owners) return publish(null, null)
            if (!runtime.tools.ready) return publish(null, "React DevTools unavailable")
            val tags = JSONArray(candidate.tags().take(512))
            call("owners", JSONObject().put("tags", tags)) { response ->
                val result = response.result
                if (tree !== previous || !candidate.matches(runtime.nodes()) ||
                    (result != null && result.getLong("commitSeq") < lastCommit)) {
                    return@call fail("STALE_TREE", "Surface changed during React inspection")
                }
                publish(result, if (result == null) response.reason else null)
            }
        }

        // Rewalk and invoke on the same main-loop turn. Never dispatch by traversal index.
        private fun target(): NativeNode? {
            val ref = checkNotNull(c.ref)
            val current = runtime.nodes()
            if (now() >= c.deadline) {
                fail("TIMEOUT", "Deadline exceeded")
                return null
            }
            tree = tree.prepare(current)
            val node = tree.resolve(ref)
            when {
                node == null -> fail("STALE_REF", "Inspect the session again")
                node.state.secure -> fail("UNSUPPORTED", "Protected input")
                node.state.fabricTag == null -> fail("UNSUPPORTED", "No verified Fabric view")
                else -> return node
            }
            return null
        }

        private fun read() {
            val options = c.options
            if (c.ref != null) options.put("tag", (target() ?: return).state.fabricTag)
            val mutates = options.optString("mode", "read") != "read"
            if (runtime.tools.ready && mutates && now() < c.deadline) dispatched = true
            call(c.op, options) { response ->
                val result = response.result ?: return@call fail(response.code, response.reason)
                if (c.ref != null && target() == null) return@call
                guard {
                    if (c.op == "react") {
                        val seq = result.getLong("commitSeq")
                        if (seq < lastCommit) return@guard fail("STALE_TREE", "Older React commit")
                        lastCommit = seq
                    }
                    finish(c.success().put(c.op, result))
                }
            }
        }

        private fun act() {
            if (c.op == "back" && !ownsWindow()) return fail("UNSUPPORTED", "Back requires the window owner")
            val node = if (c.ref != null) target() ?: return else null
            node?.state?.rejection()?.let { return fail("UNSUPPORTED", it) }
            if (!runtime.tools.ready || c.requestId.length > 256) return dispatch(node)
            val options = JSONObject().put("actionId", c.requestId).put("kind", c.op).put("tag", node?.state?.fabricTag)
            observation = options
            call("beginAction", options) { response ->
                val result = response.result ?: return@call fail(response.code, response.reason)
                if (!result.getBoolean("armed")) observation = null
                val verified = if (c.ref != null) target() ?: return@call else null
                dispatch(verified)
            }
        }

        private fun dispatch(node: NativeNode?) {
            if (c.op == "back" && !ownsWindow()) return fail("UNSUPPORTED", "Window ownership changed")
            val view = node?.identity?.get()
            if (node != null && view == null) return fail("STALE_REF", "View retired")
            val before = if (view == null) tree.prepare(runtime.nodes()) else tree
            guard {
                dispatched = true
                val input = if (view != null) runtime.act(view, c.text) else if (runtime.back()) NativeAction() else null
                if (input == null) {
                    dispatched = false
                    return@guard fail("UNSUPPORTED", "Native action unavailable")
                }
                val options = observation
                if (options == null) return@guard guard { finish(c.success().put("action", input.json())) }
                observation = null
                call("endAction", options) { response ->
                    // A changed native snapshot is independent evidence. Never infer handler delivery.
                    val changed = input.changed ?: if (before.revision > 0 && !before.matches(runtime.nodes())) true else null
                    guard { finish(c.success().put("action", input.copy(changed = changed).json(response.result))) }
                }
            }
        }
    }
}
