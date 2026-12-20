package local.rnbox.host

import org.json.JSONObject

internal interface SessionRuntime {
    val tools: DevToolsChannel
    val failureReason: String? get() = null
    val failed: Boolean
    fun start(deadline: Long, complete: (error: String?) -> Unit)
    fun nodes(): List<NativeNode>
    fun act(view: Any, text: String?): NativeAction?
    fun show(visible: Boolean)
    fun temporaryHideFailure(): String? = "Temporary hide unavailable"
    fun windowRead(command: Command, target: Any?): WindowRead? = null
    fun dispose(done: (Boolean) -> Unit = {})
    fun back(): Boolean
    fun resume(active: Boolean)
}

// One registry per connection. All commands, completions and timeouts run on the main looper.
internal class Sessions(
    private val run: String,
    private val now: () -> Long,
    private val schedule: (delay: Long, task: () -> Unit) -> (() -> Unit),
    private val create: (BundleSpec, SessionStorage, RuntimeDiagnostics) -> SessionRuntime,
    private val reply: (JSONObject) -> Unit,
    private val diagnostic: (JSONObject) -> Boolean,
) {
    private inner class Session(
        id: String, val runtime: SessionRuntime, val storage: SessionStorage, val diagnostics: RuntimeDiagnostics,
    ) {
        val commands = SurfaceCommands(runtime, now, schedule, { owner == id }, reply)

        fun dispose() {
            diagnostics.close()
            commands.retire(notify = false)
            storage.close()
            runtime.dispose()
        }
    }

    private class Change(val command: Command, var candidate: Session?) {
        var cancelTimer: () -> Unit = {}
        var committed = false
    }

    private val sessions = mutableMapOf<String, Session>()
    private val generations = mutableMapOf<String, Long>()
    private val pending = mutableMapOf<String, Change>()
    private val uncertain = mutableSetOf<String>()
    private val seen = mutableSetOf<String>()
    private val captures = mutableMapOf<String, Pair<String, Long>>()
    private var capture: Capture? = null
    private var cancellation: Command? = null
    private var owner: String? = null
    private var closed = false

    fun accept(c: Command) {
        if (closed) return
        val session = sessions[c.id]
        val current = generations[c.id] ?: 0
        val valid = if (c.op == "create") {
            session == null && c.generation == current + 1
        } else {
            session != null && c.generation == current
        }
        when {
            c.run != run -> reply(c.failure("STALE_SESSION", "Wrong host run"))
            c.id in uncertain -> reply(c.failure("SESSION_BUSY", "Lifecycle outcome unknown"))
            !valid -> reply(c.failure("STALE_SESSION", "Wrong generation"))
            !seen.add(c.requestId) -> reply(c.failure("DUPLICATE_REQUEST", "Request ID already used"))
            now() >= c.deadline -> reply(c.failure("TIMEOUT", "Deadline exceeded"))
            c.id in pending -> reply(c.failure("SESSION_BUSY", "Lifecycle change pending"))
            c.op == "cancelCapture" -> cancelCapture(c)
            capture != null && (c.id == owner || c.op == "show" || c.op == "hide") ->
                reply(c.failure("WINDOW_BUSY", "Window capture in progress"))
            c.op == "frame" || c.op == "screenshot" -> capture(c, session!!)
            c.op == "create" || c.op == "reset" -> {
                val spec = try {
                    c.bundle()
                } catch (_: Exception) {
                    return reply(c.failure("HOST_ERROR", "Invalid runtime descriptor"))
                }
                val storage = session?.storage?.snapshot() ?: SessionStorage()
                val diagnostics = RuntimeDiagnostics(c, diagnostic)
                val candidate = Session(c.id, create(spec, storage, diagnostics), storage, diagnostics)
                val change = begin(c, candidate)
                candidate.runtime.start(c.deadline) { error ->
                    if (pending[c.id] !== change || change.committed) return@start
                    when {
                        now() >= c.deadline -> expire(change)
                        error != null -> {
                            diagnostics.native("NATIVE_LOAD_FAILED")
                            finish(change, c.failure("HOST_ERROR", error))
                        }
                        else -> commit(change)
                    }
                }
            }
            c.op == "destroy" -> commit(begin(c, null))
            c.op == "show" && owner != null && owner != c.id ->
                reply(c.failure("WINDOW_BUSY", "Another session owns the window"))
            c.op == "show" && session!!.runtime.failed ->
                reply(c.failure("HOST_ERROR", session.runtime.failureReason ?: "React instance failed, reset the session"))
            c.op == "show" || c.op == "hide" -> {
                val visible = c.op == "show"
                if (c.temporary && owner == c.id) {
                    val reason = try {
                        session!!.runtime.temporaryHideFailure()
                    } catch (_: Exception) { "Cannot verify focused window" }
                    if (reason != null) return reply(c.failure("WINDOW_BUSY", reason))
                }
                if (visible && owner != c.id) session!!.commands.beforeShow()
                if (now() >= c.deadline) return reply(c.failure("TIMEOUT", "Deadline exceeded before switching window"))
                session!!.runtime.show(visible)
                if (visible) owner = c.id else if (owner == c.id) owner = null
                reply(c.success())
            }
            else -> session!!.commands.accept(c)
        }
    }

    private fun capture(c: Command, session: Session) {
        if (owner != c.id) return reply(c.failure("WINDOW_BUSY", "Capture requires the window owner"))
        val commands = session.commands
        if (commands.busy) return reply(c.failure("SESSION_BUSY", "Surface command in progress"))
        captures[c.requestId] = c.id to c.generation
        val job = Capture(c, session.runtime, commands.tree, commands.afterShow,
            if (c.op == "screenshot") commands.inspectedCommit else null,
            owns = {
                !closed && capture?.command === c && owner == c.id &&
                    sessions[c.id] === session && generations[c.id] == c.generation
            }, now, schedule) { response ->
            if (!closed && capture?.command === c) {
                capture = null
                val abort = cancellation
                cancellation = null
                reply(response)
                if (!closed && abort != null) reply(abort.success())
            }
        }
        capture = job
        job.start()
    }

    private fun cancelCapture(c: Command) {
        val job = capture
        when {
            captures[c.captureId] != (c.id to c.generation) ->
                reply(c.failure("NOT_FOUND", "Unknown capture for this generation"))
            job == null || job.command.requestId != c.captureId -> reply(c.success())
            cancellation != null -> reply(c.failure("SESSION_BUSY", "Cancellation in progress"))
            else -> {
                cancellation = c
                job.cancel("CANCELLED", "Capture cancelled")
            }
        }
    }

    private fun begin(c: Command, candidate: Session?): Change {
        val change = Change(c, candidate)
        pending[c.id] = change
        sessions[c.id]?.commands?.retire(notify = true)
        change.cancelTimer = schedule(c.deadline - now()) { expire(change) }
        return change
    }

    // Swap only after the replacement mounted. Once committed, wait for the old host's teardown.
    private fun commit(change: Change) {
        val c = change.command
        val old = sessions[c.id]
        val next = change.candidate
        if (old != null) {
            if (next == null) old.storage.close()
            else if (!old.storage.retireFor(next.storage)) {
                return finish(change, c.failure("HOST_ERROR", "AsyncStorage changed during reset"))
            }
            old.diagnostics.close()
            sessions.remove(c.id)
        }
        change.committed = true
        change.candidate = null
        if (owner == c.id) {
            old!!.runtime.show(false)
            if (next == null) owner = null else next.runtime.show(true)
        }
        if (next != null) {
            next.diagnostics.native("NATIVE_READY")
            generations[c.id] = if (c.op == "reset") c.generation + 1 else c.generation
            sessions[c.id] = next
        }
        if (old == null) return finish(change, c.success())
        old.runtime.dispose { success ->
            if (pending[c.id] !== change) return@dispose
            when {
                now() >= c.deadline -> expire(change)
                success -> finish(change, c.success())
                else -> {
                    uncertain.add(c.id)
                    finish(change, c.failure("HOST_ERROR", "Teardown failed", unknown = true))
                }
            }
        }
    }

    private fun expire(change: Change) {
        val c = change.command
        if (pending[c.id] !== change) return
        if (change.committed) uncertain.add(c.id)
        else change.candidate?.diagnostics?.native("NATIVE_LOAD_FAILED")
        finish(change, c.failure("TIMEOUT", "Deadline exceeded", unknown = change.committed))
    }

    private fun finish(change: Change, response: JSONObject) {
        pending.remove(change.command.id)
        change.cancelTimer()
        change.candidate?.dispose()
        reply(response)
    }

    fun back(): Boolean = sessions[owner]?.runtime?.back() == true

    fun resume(active: Boolean) {
        if (!active) capture?.cancel("WINDOW_BUSY", "Activity paused")
        sessions.values.forEach { it.runtime.resume(active) }
        pending.values.forEach { it.candidate?.runtime?.resume(active) }
    }

    fun close() {
        closed = true
        capture?.cancel("CANCELLED", "Connection closed")
        capture = null
        cancellation = null
        captures.clear()
        val changes = pending.values.toList()
        pending.clear()
        changes.forEach {
            it.cancelTimer()
            it.candidate?.dispose()
        }
        sessions.values.forEach { it.dispose() }
        sessions.clear()
        owner = null
    }
}
