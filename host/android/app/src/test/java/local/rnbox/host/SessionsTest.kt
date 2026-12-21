package local.rnbox.host

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

internal fun jsonValue(value: Any): Any = when (value) {
    is JSONObject -> value.keys().asSequence().associateWith { jsonValue(value.get(it)) }
    is JSONArray -> (0 until value.length()).map { jsonValue(value.get(it)) }
    is Number -> value.toLong()
    else -> value
}

class SessionsTest {
    private class Read(val command: Command, val target: Any?) : WindowRead {
        lateinit var result: (Result<JSONObject>) -> Unit
        var deferStop = false
        var stopped = false
        var drained: () -> Unit = {}
        var validateWindow: () -> Unit = {}
        override fun start(verify: () -> Unit, complete: (Result<JSONObject>) -> Unit) {
            verify()
            result = complete
        }
        override fun validate() = validateWindow()
        fun finish() = result(Result.success(command.success().apply {
            if (command.op == "screenshot") put("png", "test")
        }))
        override fun stop(drained: () -> Unit) {
            assertFalse(stopped)
            stopped = true
            this.drained = drained
            if (!deferStop) drained()
        }
    }

    private class Fake(val storage: SessionStorage, val diagnostics: RuntimeDiagnostics) : SessionRuntime {
        fun write(value: String) = storage.multiSet(listOf("shared" to value))
        fun read() = storage.multiGet(listOf("shared")).single()[1]

        lateinit var ready: (String?) -> Unit
        override var failed = false
        var visible = false
        var disposed = false
        var deferDispose = false
        lateinit var finish: (Boolean) -> Unit

        override fun start(deadline: Long, complete: (String?) -> Unit) { ready = complete }
        var hideFailure: String? = null
        override fun temporaryHideFailure(): String? = hideFailure
        val reads = mutableListOf<Read>()
        override fun windowRead(command: Command, target: Any?) = Read(command, target).also(reads::add)

        override fun show(visible: Boolean) {
            check(!visible || !failed)
            this.visible = visible
        }
        override fun back() = visible
        override fun resume(active: Boolean) {}
        override fun dispose(done: (Boolean) -> Unit) {
            check(!disposed)
            assertThrows(IllegalStateException::class.java) { read() }
            assertThrows(IllegalStateException::class.java) { write("late") }
            disposed = true
            finish = done
            if (!deferDispose) done(true)
        }
        val sent = mutableListOf<JSONObject>()
        override val tools = DevToolsChannel { sent.add(JSONObject(it)) }
        fun answer(result: JSONObject, call: JSONObject = sent.last()) {
            tools.receive(JSONObject().put("id", call.get("id")).put("ok", true).put("result", result).toString())
        }
        var view = Any()
        var tag = 42
        var modify: (NodeState) -> NodeState = { it }
        var value = "Relay"
        var onRead = {}
        var onAction = {}
        val calls = mutableListOf<String?>()
        override fun nodes(): List<NativeNode> {
            onRead()
            return listOf(NativeNode(view, NodeState(tag, -1, "ReactEditText", "title", value, visible, true, false,
                tag, true, false).let(modify)))
        }

        override fun act(view: Any, text: String?): NativeAction {
            assertSame(this.view, view)
            calls.add(text)
            onAction()
            if (text == null) return NativeAction()
            val changed = text != value
            value = text
            return NativeAction(changed, true)
        }
    }

    private val examples = javaClass.getResourceAsStream("/android.jsonl")!!.bufferedReader().readLines()
    private var time = 0L
    private val timers = mutableSetOf<() -> Unit>()
    private val hosts = mutableListOf<Fake>()
    private val responses = mutableListOf<JSONObject>()
    private val events = mutableListOf<JSONObject>()
    private fun registry() = Sessions("h1", { time }, { _, task ->
        timers.add(task)
        return@Sessions { timers.remove(task) }
    }, { _, storage, diagnostics -> Fake(storage, diagnostics).also(hosts::add) },
        { responses.add(it) }, events::add)
    private val sessions = registry()

    private var serial = 0
    private fun send(op: String, id: String, gen: Int = 1, run: String = "h1") {
        val index = when (op) { "create" -> 1; "reset" -> 7; else -> 3 }
        val frame = JSONObject(examples[index])
        frame.getJSONObject("request").put("requestId", "cmd-${serial++}")
            .put("op", op).put("sessionId", id).put("generation", gen).put("hostRunId", run)
        sessions.accept(Command(frame.toString(), time))
    }

    private fun start(id: String, gen: Int = 1): Fake {
        send("create", id, gen)
        return hosts.last().also { it.ready(null) }
    }

    private fun error() = responses.last().getJSONObject("error").getString("code")
    private fun revision() = responses.last().getJSONObject("tree").getLong("revision")

    private fun action(op: String = "press", id: String = "a", generation: Int = 1,
                       node: String = "n1", revision: Long = 1, text: String = "",
                       owner: String = id, run: String = "h1", refGeneration: Int = generation): JSONObject {
        val frame = JSONObject(examples[3])
        val req = frame.getJSONObject("request").put("op", op).put("sessionId", id)
            .put("generation", generation).put("requestId", "action-${serial++}")
        req.put("ref", JSONObject().put("sessionId", owner).put("generation", refGeneration)
            .put("hostRunId", run).put("revision", revision).put("elementId", node))
        if (op == "fill") req.put("text", text)
        return frame
    }

    @Test fun diagnosticsBelongToTheAttemptEvenAcrossRejectedAndRetriedResets() {
        fun Fake.report() = diagnostics.native("NATIVE_RUNTIME_ERROR")
        val a = start("a")
        val b = start("b")
        send("reset", "a")
        val rejected = hosts.last()
        rejected.report()
        rejected.ready("failed")
        send("reset", "a")
        val replacement = hosts.last()
        rejected.report()
        a.report()
        b.report()
        replacement.report()
        a.deferDispose = true
        replacement.ready(null)
        a.report()
        a.finish(true)
        replacement.report()
        send("destroy", "a", 2)
        replacement.report()
        sessions.close()
        b.report()
        val reports = events.filter { it.getJSONObject("diagnostic").getString("code") == "NATIVE_RUNTIME_ERROR" }
        assertEquals(listOf("cmd-0", "cmd-1", "cmd-3"), events.filter {
            it.getJSONObject("diagnostic").getString("code") == "NATIVE_READY"
        }.map { it.getString("requestId") })
        assertEquals("cmd-2", events.single {
            it.getJSONObject("diagnostic").getString("code") == "NATIVE_LOAD_FAILED"
        }.getString("requestId"))
        assertEquals(listOf("cmd-2", "cmd-0", "cmd-1", "cmd-3", "cmd-3"), reports.map { it.getString("requestId") })
        assertEquals(listOf("a", "a", "b", "a", "a"), reports.map { it.getString("sessionId") })
        assertEquals(listOf(2, 1, 1, 2, 2), reports.map { it.getInt("generation") })
        assertTrue(events.all { it.getString("hostRunId") == "h1" })
    }

    @Test fun aRefMustBelongToThisRunAndSnapshot() {
        start("a")
        send("inspect", "a")
        for (frame in listOf(action(run = "other"), action(owner = "b"), action(refGeneration = 2),
                             action(revision = 2), action(node = "missing"))) {
            sessions.accept(Command(frame.toString(), time))
            assertEquals("STALE_REF", error())
        }
    }

    @Test fun replacedOrRecycledViewAtSamePositionInvalidatesRefBeforeNextInspect() {
        val a = start("a")
        send("inspect", "a")
        val old = a.view
        a.view = Any()
        sessions.accept(Command(action().toString(), time))
        assertEquals("STALE_REF", error())
        assertNotSame(old, a.view)
        send("inspect", "a")
        assertEquals(2L, revision())
        a.tag++
        sessions.accept(Command(action(node = "n2", revision = 2).toString(), time))
        assertEquals("STALE_REF", error())
        assertTrue(a.calls.isEmpty())
    }

    @Test fun actionsDoNotAcquireWindowOrRepeatAndRejectChangedState() {
        val a = start("a")
        val b = start("b")
        send("show", "b")
        send("inspect", "a")
        val press = Command(action().toString(), time)
        sessions.accept(press)
        val evidence = responses.last().getJSONObject("action")
        assertEquals("unknown", evidence.getString("handlerDelivered"))
        assertEquals("unknown", evidence.getString("changeObserved"))
        assertEquals("unknown", evidence.getString("nativeConfirmed"))
        sessions.accept(press)
        assertEquals("DUPLICATE_REQUEST", error())
        sessions.accept(Command(action(op = "fill", text = "").toString(), time))
        assertEquals("", a.value)
        sessions.accept(Command(action().toString(), time))
        assertEquals("STALE_REF", error())
        assertEquals(listOf(null, ""), a.calls)
        assertTrue(b.visible && b.calls.isEmpty() && !a.visible)
        send("inspect", "a")
        assertEquals("", responses.last().getJSONObject("tree").getJSONArray("nodes").getJSONObject(0).getString("text"))
    }

    @Test fun inspectCannotReturnSuccessAfterExpensiveTraversalExceedsDeadline() {
        val a = start("a")
        send("inspect", "a")
        val initial = responses.last().getJSONObject("tree")
        a.value = "Transient"
        a.onRead = { time += 10000 }
        send("inspect", "a")
        assertFalse(responses.last().getBoolean("ok"))
        assertEquals("TIMEOUT", error())
        a.value = "Relay"
        a.onRead = {}
        send("inspect", "a")
        assertEquals(jsonValue(initial), jsonValue(responses.last().getJSONObject("tree")))
        sessions.accept(Command(action().toString(), time))
        assertEquals(1, a.calls.size)
    }

    @Test fun actionChecksDeadlineAfterLookupAndReportsUncertainLateDelivery() {
        val a = start("a")
        send("inspect", "a")
        a.onRead = { time += 10000 }
        sessions.accept(Command(action().toString(), time))
        assertEquals("TIMEOUT", error())
        assertEquals("rejected", responses.last().getJSONObject("error").getString("outcome"))
        assertTrue(a.calls.isEmpty())
        a.onRead = {}
        a.onAction = { time += 10000 }
        sessions.accept(Command(action().toString(), time))
        assertEquals("TIMEOUT", error())
        assertEquals("unknown", responses.last().getJSONObject("error").getString("outcome"))
        assertEquals(1, a.calls.size)
    }

    @Test fun hiddenWindowAllowsInputOnlyWhenTheSessionTargetIsVerified() {
        val a = start("a")
        send("inspect", "a")
        val changes = listOf<(NodeState) -> NodeState>(
            { it.copy(secure = true) }, { it.copy(enabled = false) }, { it.copy(sessionVisible = false) },
            { it.copy(occluded = true) }, { it.copy(occluded = null) }, { it.copy(fabricTag = null) },
        )
        for ((i, modify) in changes.withIndex()) {
            a.modify = modify
            sessions.accept(Command(action(node = "n${i+1}", revision = i+1L).toString(), time))
            assertEquals("STALE_REF", error())
            send("inspect", "a")
            if (i == 0) assertFalse(responses.last().toString().contains("Relay"))
            sessions.accept(Command(action(node = "n${i+2}", revision = i+2L).toString(), time))
            assertEquals("UNSUPPORTED", error())
        }
        assertTrue(a.calls.isEmpty())
    }

    @Test fun actionFramesAreStrict() {
        val extra = action()
        extra.getJSONObject("request").put("text", "unexpected")
        assertThrows(IllegalArgumentException::class.java) { Command(extra.toString(), 0) }
        val badRef = action()
        badRef.getJSONObject("request").getJSONObject("ref").put("revision", 0)
        assertThrows(IllegalArgumentException::class.java) { Command(badRef.toString(), 0) }
        val badText = action(op = "fill")
        badText.getJSONObject("request").put("text", 1)
        assertThrows(ClassCastException::class.java) { Command(badText.toString(), 0) }
    }

    @Test fun agreedTranscript() {
        val expected = JSONObject(examples.first())
        val capabilities = expected.getJSONArray("capabilities")
        for (op in listOf("react", "profile", "network", "trace", "back", "diagnostics")) capabilities.put(op)
        assertEquals(jsonValue(expected), jsonValue(hello("h1", resources = HostResources(asyncStorage = true, mmkv = false))))
        for (i in 1 until examples.size step 2) {
            sessions.accept(Command(examples[i], time))
            if (i == 1 || i == 7) hosts.last().ready(null)
            val actual = JSONObject(responses.last().toString())
            actual.optJSONObject("tree")?.let { tree ->
                assertEquals("no", tree.remove("windowVisible"))
                val node = tree.getJSONArray("nodes").getJSONObject(0)
                assertEquals("visible", node.remove("sessionVisibility"))
                assertEquals(42, node.remove("fabricTag"))
                for (key in listOf("sources", "secure", "occluded", "accessible", "enabled")) node.remove(key)
            }
            actual.optJSONObject("action")?.let { it.remove("sources"); it.remove("reasons") }
            assertEquals(jsonValue(JSONObject(examples[i + 1])), jsonValue(actual))
        }
        assertTrue(timers.isEmpty())
    }

    @Test fun threeIndependentRuntimesAndOneWindow() {
        send("inspect", "a")
        assertEquals("STALE_SESSION", error())
        val a = start("a")
        val b = start("any/../id")
        val c = start("session-🌐")
        send("show", "a")
        send("show", "session-🌐")
        assertEquals("WINDOW_BUSY", error())
        send("hide", "session-🌐")
        send("destroy", "any/../id")
        assertTrue(a.visible && b.disposed && !c.disposed)
        send("inspect", "session-🌐")
        assertEquals(1L, revision())
        send("inspect", "session-🌐")
        assertEquals(1L, revision())
        send("create", "any/../id")
        assertEquals("STALE_SESSION", error())
        start("any/../id", 2)
        send("hide", "a")
        send("show", "session-🌐")
        assertTrue(!a.visible && c.visible && sessions.back())
        send("destroy", "session-🌐")
        assertFalse(sessions.back())
        send("show", "a")
        assertTrue(a.visible)
    }

    @Test fun sameKeyInThreeSessionsSurvivesClearDestroyAndReuseOfMiddleId() {
        val a = start("a")
        val b = start("b")
        val c = start("c")
        a.write("A")
        b.write("B")
        c.write("C")
        b.storage.clear()
        assertNull(b.read())
        b.write("B2")
        send("destroy", "b")
        val fresh = start("b", 2)
        assertThrows(IllegalStateException::class.java) { b.write("late") }
        assertNull(fresh.read())
        assertEquals("A", a.read())
        assertEquals("C", c.read())
    }

    @Test fun candidateWritesArePrivateUntilCommitAndOldAccessEndsBeforeTeardown() {
        val old = start("a")
        old.write("before")
        old.deferDispose = true
        send("reset", "a")
        val candidate = hosts.last()
        assertEquals("before", candidate.read())
        candidate.write("after")
        assertEquals("before", old.read())
        candidate.ready(null)
        assertThrows(IllegalStateException::class.java) { old.write("late") }
        old.finish(false)
        assertEquals("unknown", responses.last().getJSONObject("error").getString("outcome"))
        assertEquals("after", candidate.read())
        sessions.close()
        assertThrows(IllegalStateException::class.java) { candidate.read() }
    }

    @Test fun concurrentOldWriteRejectsResetWithoutChangingWindowOrGeneration() {
        val old = start("a")
        old.write("before")
        send("show", "a")
        send("reset", "a")
        val candidate = hosts.last()
        candidate.write("candidate")
        old.write("confirmed")
        candidate.ready(null)
        assertEquals("HOST_ERROR", error())
        assertEquals("rejected", responses.last().getJSONObject("error").getString("outcome"))
        assertTrue(old.visible && !old.disposed && candidate.disposed)
        assertEquals("confirmed", old.read())
        send("reset", "a", 1)
        val retry = hosts.last()
        retry.ready(null)
        assertEquals(2L, responses.last().getLong("nextGeneration"))
        assertEquals("confirmed", retry.read())
    }

    @Test fun failureTimeoutAndDisconnectDiscardCandidates() {
        val old = start("a")
        old.write("keep")
        send("reset", "a")
        hosts.last().storage.clear()
        hosts.last().ready("failure")
        assertEquals("keep", old.read())
        send("reset", "a")
        hosts.last().write("expired")
        time = 60000
        timers.single()()
        assertEquals("keep", old.read())
        send("reset", "a")
        hosts.last().write("pending")
        sessions.close()
        assertTrue(hosts.all { it.disposed })
        val fresh = registry()
        fresh.accept(Command(examples[1], time))
        assertNull(hosts.last().read())
        fresh.close()
    }

    @Test fun resetPreservesWindowAndRejectsStaleCommands() {
        val old = start("x")
        send("show", "x")
        send("reset", "x")
        send("destroy", "x")
        assertEquals("SESSION_BUSY", error())
        val replacement = hosts.last()
        assertTrue(old.visible && !replacement.visible)
        replacement.ready(null)
        assertTrue(replacement.visible && old.disposed)
        send("destroy", "x", 1)
        assertEquals("STALE_SESSION", error())
        send("destroy", "x", 2, "another")
        assertEquals("STALE_SESSION", error())
        assertFalse(replacement.disposed)
        send("inspect", "x", 2)
        assertEquals(1L, revision())
    }

    @Test fun failedAndExpiredAttemptsCannotReplaceNeighborOrRetry() {
        val a = start("a")
        send("reset", "a")
        hosts.last().ready("bundle failed")
        assertEquals("HOST_ERROR", error())
        assertTrue(hosts.last().disposed && !a.disposed)
        send("reset", "a")
        val expired = hosts.last()
        time = 60000
        timers.single()()
        assertEquals("TIMEOUT", error())
        assertTrue(expired.disposed && !a.disposed)
        send("reset", "a")
        val count = responses.size
        expired.ready(null)
        assertEquals(count, responses.size)
        hosts.last().ready(null)
        assertTrue(a.disposed)
        send("create", "b")
        val late = hosts.last()
        sessions.close()
        late.ready(null)
        assertEquals(count + 1, responses.size)
        assertTrue(hosts.all { it.disposed } && timers.isEmpty())
    }

    @Test fun teardownTimeoutIsUnknownAndLateCompletionIsIgnored() {
        val a = start("a")
        a.deferDispose = true
        send("destroy", "a")
        time = 10000
        timers.single()()
        assertEquals("unknown", responses.last().getJSONObject("error").getString("outcome"))
        a.finish(true)
        assertEquals(2, responses.size)
        send("inspect", "a")
        assertEquals("SESSION_BUSY", error())
        send("create", "a", 2)
        assertEquals("SESSION_BUSY", error())
    }

    @Test fun envelopeDeadlineAndRuntimeValidation() {
        val create = Command(examples[1], 0)
        time = 60000
        sessions.accept(create)
        assertEquals("TIMEOUT", error())
        sessions.accept(create)
        assertEquals("DUPLICATE_REQUEST", error())
        val bad = JSONObject(examples[1])
        bad.getJSONObject("request").put("requestId", "missing")
        bad.remove("runtime")
        sessions.accept(Command(bad.toString(), time))
        assertEquals("HOST_ERROR", error())
        assertTrue(hosts.isEmpty())
    }

    @Test fun failedSurfaceCannotAcquireWindow() {
        val bad = start("bad")
        val other = start("other")
        bad.failed = true
        send("show", "bad")
        assertEquals("HOST_ERROR", error())
        send("show", "other")
        assertTrue(other.visible)
    }

    @Test fun completionChecksDeadlineEvenWhenTimerIsDelayed() {
        send("create", "a")
        val late = hosts.single()
        time = 60001
        late.ready(null)
        assertEquals("TIMEOUT", error())
        assertTrue(late.disposed)
        val retry = start("a")
        late.ready(null)
        assertFalse(retry.disposed)
        assertEquals(2, responses.size)
    }

    @Test fun independentPendingCreatesAndLateTeardownOnClose() {
        send("create", "a")
        send("create", "b")
        val (a, b) = hosts
        b.ready(null)
        send("show", "b")
        a.ready(null)
        a.deferDispose = true
        send("reset", "a")
        hosts.last().ready(null)
        send("inspect", "b")
        assertEquals(1L, revision())
        sessions.close()
        val count = responses.size
        a.finish(true)
        assertEquals(count, responses.size)
        assertTrue(hosts.all { it.disposed } && timers.isEmpty())
    }

    private fun request(op: String, id: String = "a", vararg extra: Pair<String, Any>): JSONObject {
        val frame = JSONObject(examples[3])
        val req = frame.getJSONObject("request").put("op", op).put("sessionId", id).put("requestId", "tool-${serial++}")
        for ((key, value) in extra) req.put(key, value)
        return frame
    }

    private fun submit(frame: JSONObject) = sessions.accept(Command(frame.toString(), time))

    private fun owners(tag: Int = 42, seq: Int = 1) = JSONObject().put("commitSeq", seq).put("omitted", 0)
        .put("route", JSONObject().put("source", "react").put("name", "Form"))
        .put("owners", JSONArray().put(JSONObject().put("tag", tag)
            .put("components", JSONArray().put(JSONObject().put("name", "FormInput")))))

    @Test fun fatalRuntimeFailureRetiresPendingReadsImmediately() {
        val a = start("a")
        a.tools.ready = true
        submit(request("inspect", "a", "react" to true))
        val count = responses.size
        a.failed = true
        a.tools.fail()
        assertEquals("HOST_ERROR", error())
        assertTrue(timers.isEmpty())
        a.tools.ready = true
        assertFalse(a.tools.ready)
        a.answer(owners())
        assertEquals(count + 1, responses.size)
    }

    @Test fun missingOwnerIsNotAttributedToReact() {
        val a = start("a")
        a.tools.ready = true
        for (tag in listOf(42, null)) {
            a.modify = { it.copy(fabricTag = tag) }
            submit(request("inspect", "a", "react" to true))
            a.answer(owners().put("owners", JSONArray()))
            val node = responses.last().getJSONObject("tree").getJSONArray("nodes").getJSONObject(0)
            assertFalse(node.has("react"))
            assertFalse(node.optJSONObject("sources")?.has("react") == true)
            assertEquals(if (tag == null) "No mounted Fabric component" else "No owner returned",
                node.getJSONObject("reasons").getString("react"))
        }
    }

    @Test fun ownersAreBoundToTheRuntimeAndSnapshotNotJustTheTag() {
        val a = start("a")
        val b = start("b")
        a.tools.ready = true
        b.tools.ready = true
        for (id in listOf("a", "b")) submit(request("inspect", id, "react" to true))
        val count = responses.size
        assertEquals(42, a.sent.single().getJSONArray("tags").getInt(0))
        b.answer(owners(), a.sent.single())
        assertEquals(count, responses.size)
        a.answer(owners())
        a.answer(owners())
        assertEquals(count + 1, responses.size)
        val tree = responses.last().getJSONObject("tree")
        assertEquals("Form", tree.getJSONObject("route").get("name"))
        assertEquals("FormInput", tree.getJSONArray("nodes").getJSONObject(0).getJSONObject("react")
            .getJSONArray("components").getJSONObject(0).get("name"))
        b.view = Any()
        b.answer(owners())
        assertEquals("STALE_TREE", error())
        assertTrue(timers.isEmpty())
    }

    @Test fun lateOwnersNeitherConsumeARevisionNorReplaceReferences() {
        val a = start("a")
        a.tools.ready = true
        send("inspect", "a")
        a.value = "Transient"
        submit(request("inspect", "a", "react" to true))
        time += 10000
        a.answer(owners())
        assertEquals("TIMEOUT", error())
        a.value = "Relay"
        send("inspect", "a")
        assertEquals(1L, revision())
        assertEquals("n1", responses.last().getJSONObject("tree").getJSONArray("nodes").getJSONObject(0).get("elementId"))
    }

    @Test fun secureNodesCannotBeInspectedThroughReactOrFilled() {
        val a = start("a")
        a.modify = { it.copy(secure = true, editable = true) }
        a.tools.ready = true
        submit(request("inspect", "a", "react" to true))
        assertEquals(0, a.sent.single().getJSONArray("tags").length())
        a.answer(owners())
        val tree = responses.last().getJSONObject("tree")
        assertFalse(tree.toString().contains("Relay"))
        assertFalse(tree.toString().contains("FormInput"))
        assertTrue(tree.has("reactReason"))
        val fill = action(op = "fill", text = "sensitive")
        submit(fill)
        assertEquals("UNSUPPORTED", error())
        submit(request("react", "a", "ref" to fill.getJSONObject("request").get("ref")))
        assertEquals("UNSUPPORTED", error())
        assertEquals(1, a.sent.size)
        assertTrue(a.calls.isEmpty())
    }

    @Test fun actionUsesSeparateIdsAndNeverSendsTextOrClaimsAnUnseenHandler() {
        val a = start("a")
        a.tools.ready = true
        send("inspect", "a")
        submit(action(op = "fill", text = "private"))
        val first = a.sent.single()
        assertFalse(first.toString().contains("private"))
        assertEquals("beginAction", first.get("op"))
        submit(action())
        assertEquals("SESSION_BUSY", error())
        a.answer(JSONObject().put("armed", true))
        assertEquals(listOf("private"), a.calls)
        val second = a.sent.last()
        assertEquals("endAction", second.get("op"))
        assertNotEquals(first.get("id"), second.get("id"))
        assertEquals(first.get("actionId"), second.get("actionId"))
        a.answer(JSONObject().put("armed", true), first)
        a.answer(JSONObject().put("source", "react").put("handlerDelivered", "unknown").put("reason", "Not observed"))
        val evidence = responses.last().getJSONObject("action")
        assertEquals("unknown", evidence.get("handlerDelivered"))
        assertEquals("yes", evidence.get("changeObserved"))
        assertEquals("yes", evidence.get("nativeConfirmed"))
        assertEquals(1, a.calls.size)
        assertTrue(timers.isEmpty())
    }

    @Test fun changedTargetBeforeDispatchEndsObservationWithoutInput() {
        val a = start("a")
        a.tools.ready = true
        send("inspect", "a")
        submit(action())
        a.modify = { it.copy(occluded = true) }
        a.answer(JSONObject().put("armed", true))
        assertEquals("STALE_REF", error())
        assertEquals("endAction", a.sent.last().get("op"))
        assertTrue(a.sent.last().getBoolean("cancel"))
        assertTrue(a.calls.isEmpty())
    }

    @Test fun resetDestroyTimeoutAndCloseRetireDeferredActions() {
        for (stop in listOf("reset", "destroy", "timeout", "close")) {
            val a = start(stop)
            a.tools.ready = true
            send("inspect", stop)
            submit(action(id = stop))
            val call = a.sent.single()
            when (stop) {
                "timeout" -> { time += 10000; timers.single()() }
                "close" -> sessions.close()
                else -> {
                    send(stop, stop)
                    if (stop == "reset") hosts.last().ready(null)
                }
            }
            val count = responses.size
            a.answer(JSONObject().put("armed", true), call)
            assertTrue(a.calls.isEmpty())
            assertEquals(count, responses.size)
            assertTrue(timers.isEmpty())
        }
    }

    @Test fun backRechecksTheWindowAfterArming() {
        val a = start("a")
        val b = start("b")
        a.tools.ready = true
        send("back", "a")
        assertEquals("UNSUPPORTED", error())
        send("show", "a")
        send("back", "a")
        send("hide", "a")
        send("show", "b")
        a.answer(JSONObject().put("armed", true))
        assertEquals("UNSUPPORTED", error())
        assertTrue(b.visible && !a.visible)
        send("back", "b")
        assertEquals("unknown", responses.last().getJSONObject("action").get("handlerDelivered"))
    }

    @Test fun toolsValidateOptionsAndFilterUnexpectedData() {
        val a = start("a")
        submit(request("network", "a", "mode" to "read"))
        assertEquals("UNSUPPORTED", error())
        a.tools.ready = true
        for (frame in listOf(request("network", "a", "mode" to "stop"), request("profile", "a", "mode" to "clear"),
            request("inspect", "a", "react" to "true"), request("react", "a", "tag" to 42),
            request("trace", "a", "mode" to "read", "actionId" to "a"))) {
            assertThrows(Exception::class.java) { submit(frame) }
        }
        submit(request("network", "a", "mode" to "read"))
        val network = JSONObject().put("source", "xhr").put("pendingRequests", 1).put("dropped", 0)
            .put("requests", JSONArray().put(JSONObject().put("id", 1).put("method", "GET").put("state", "pending")
                .put("ms", 1).put("url", "secret")))
        a.answer(network)
        assertEquals("HOST_ERROR", error())
        assertFalse(responses.last().toString().contains("secret"))
        network.getJSONArray("requests").getJSONObject(0).remove("url")
        submit(request("network", "a", "mode" to "read"))
        a.answer(network)
        assertEquals(1, responses.last().getJSONObject("network").getInt("pendingRequests"))
    }

    private fun shot(component: Boolean = false): JSONObject {
        val frame = request("screenshot", "a", "revision" to 1)
        if (component) frame.getJSONObject("request").put("ref", action().getJSONObject("request").get("ref"))
        return frame
    }

    @Test fun temporaryHideRefusesBeforeLosingFocusAndLeavesManualHideAvailable() {
        val a = start("a")
        send("show", "a")
        a.hideFailure = "Active editor"
        submit(request("hide", "a", "temporary" to true))
        assertEquals("WINDOW_BUSY", error())
        assertTrue(a.visible)
        send("hide", "a")
        assertFalse(a.visible)
    }

    @Test fun hiddenRefOnlySurvivesShowIfItIsTheSameView() {
        val a = start("a")
        val b = start("b")
        send("inspect", "a")
        send("show", "b")
        submit(shot(true))
        assertEquals("WINDOW_BUSY", error())
        assertTrue(a.reads.isEmpty() && b.reads.isEmpty())
        send("hide", "b")
        send("show", "a")
        submit(shot(true))
        val read = a.reads.single()
        assertSame(a.view, read.target)
        read.finish()
        assertTrue(responses.last().has("png"))
        a.view = Any()
        submit(shot(true))
        assertEquals("STALE_REF", error())
        assertEquals(1, a.reads.size)
    }

    @Test fun staleOrProtectedPixelsAreDiscardedBeforePublication() {
        val a = start("a")
        send("show", "a")
        send("inspect", "a")
        submit(shot())
        a.modify = { it.copy(secure = true) }
        a.reads.single().finish()
        assertEquals("UNSUPPORTED", error())
        submit(shot(true))
        assertEquals(1, a.reads.size)
        a.modify = { it }
        submit(shot())
        a.value = "other"
        a.reads.last().finish()
        assertEquals("STALE_TREE", error())
        assertFalse(responses.any { it.has("png") })
        assertTrue(timers.isEmpty())
    }

    @Test fun windowOcclusionAtPublicationDiscardsTheResult() {
        val a = start("a")
        send("show", "a")
        send("inspect", "a")
        submit(shot(true))
        val read = a.reads.single()
        read.validateWindow = { unsupported("Dialog") }
        read.finish()
        assertEquals("UNSUPPORTED", error())
        assertFalse(responses.last().has("png"))
        assertTrue(read.stopped)
    }

    @Test fun changedReactCommitInvalidatesEvenTheSameNativeTree() {
        val a = start("a")
        a.tools.ready = true
        send("show", "a")
        submit(request("inspect", "a", "react" to true))
        a.answer(owners(seq = 10))
        submit(shot())
        a.answer(owners(seq = 10).put("owners", JSONArray()))
        a.reads.single().finish()
        a.answer(owners(seq = 11).put("owners", JSONArray()))
        assertEquals("STALE_TREE", error())
        assertTrue(a.reads.single().stopped)
        assertFalse(responses.any { it.has("png") })
        assertTrue(timers.isEmpty())
    }

    @Test fun abortIsAddressedAndDoesNotConfirmUntilCopyDrains() {
        val a = start("a")
        start("b")
        send("show", "a")
        send("inspect", "a")
        submit(shot())
        val read = a.reads.single()
        read.deferStop = true
        val id = read.command.requestId
        submit(request("cancelCapture", "b", "captureId" to id))
        assertEquals("NOT_FOUND", error())
        assertFalse(read.stopped)
        for (op in listOf("hide", "reset", "destroy", "frame", "back")) {
            send(op, "a")
            assertEquals("WINDOW_BUSY", error())
        }
        val count = responses.size
        submit(request("cancelCapture", "a", "captureId" to id))
        assertTrue(read.stopped)
        read.finish()
        assertEquals(count, responses.size)
        read.drained()
        assertEquals("CANCELLED", responses[count].getJSONObject("error").get("code"))
        assertEquals(id, responses[count+1].getString("captureId"))
        submit(request("cancelCapture", "a", "captureId" to id))
        assertEquals(id, responses.last().getString("captureId"))
        assertTrue(a.visible)
        send("frame", "a")
        a.reads.last().finish()
        assertTrue(responses.last().getBoolean("ok"))
        assertFalse(responses.any { it.has("png") })
        assertTrue(timers.isEmpty())
    }

    @Test fun timeoutPauseAndCloseRetireReadsEvenIfCallbacksArriveLate() {
        val a = start("a")
        send("show", "a")
        send("frame", "a")
        val old = a.reads.single()
        time = old.command.deadline
        timers.single().invoke()
        assertEquals("TIMEOUT", error())
        send("frame", "a")
        sessions.resume(false)
        assertEquals("WINDOW_BUSY", error())
        sessions.resume(true)
        send("frame", "a")
        val count = responses.size
        sessions.close()
        a.reads.forEach { assertTrue(it.stopped); it.finish() }
        assertEquals(count, responses.size)
        assertTrue(timers.isEmpty())
    }

    @Test fun frameCancellationRetiresPendingReactReadAndKeepsNextGenerationSafe() {
        val a = start("a")
        a.tools.ready = true
        send("show", "a")
        val frame = request("frame")
        submit(frame)
        val id = frame.getJSONObject("request").getString("requestId")
        submit(request("cancelCapture", "a", "captureId" to id))
        val count = responses.size
        a.answer(owners().put("owners", JSONArray()))
        assertEquals(count, responses.size)
        assertTrue(a.reads.isEmpty())
        send("reset", "a")
        hosts.last().ready(null)
        submit(request("cancelCapture", "a", "captureId" to id))
        assertEquals("STALE_SESSION", error())
        assertTrue(hosts.last().visible && timers.isEmpty())
    }

    @Test fun emulatorOnly() {
        val token = "a".repeat(64)
        val uri = "rnbox://connect?port=49152&token=$token"
        val request = connectionRequest(uri)!!
        assertEquals("http://10.0.2.2:49152/host", request.url.toString())
        assertEquals("Bearer $token", request.header("Authorization"))
        assertNull(connectionRequest(uri + "&host=evil"))
        assertNull(connectionRequest(uri.replace("49152", "65536")))
        val spec = Command(examples[1], 0).bundle()
        assertEquals(50101, spec.uri.port)
        assertEquals("Relay", spec.component)
        assertThrows(IllegalArgumentException::class.java) {
            BundleSpec(spec.url.replace("platform=android", "platform=ios"), "Relay")
        }
        for (host in listOf("127.0.0.1", "localhost", "10.0.2.2@evil", "10.0.2.2.example")) {
            assertThrows(IllegalArgumentException::class.java) {
                BundleSpec(spec.url.replace("10.0.2.2", host), "Relay")
            }
        }
    }
}
