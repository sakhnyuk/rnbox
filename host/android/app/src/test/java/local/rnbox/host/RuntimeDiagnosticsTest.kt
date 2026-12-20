package local.rnbox.host

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class RuntimeDiagnosticsTest {
    private fun frames(name: String) = javaClass.getResourceAsStream("/$name.jsonl")!!.bufferedReader().readLines()
    private val js = frames("diagnostics-js")
    private val events = mutableListOf<JSONObject>()
    private val tasks = mutableListOf<() -> Unit>()
    private var writable = true
    private fun flush() = tasks.removeAt(0)()

    private fun runtime(reset: Boolean = false): RuntimeDiagnostics {
        val input = JSONObject(frames("android")[if (reset) 7 else 1])
        input.getJSONObject("request").put("sessionId", "a").put("requestId", if (reset) "r2" else "r1")
        return RuntimeDiagnostics(Command(input.toString(), 0)) {
            if (writable) events.add(it) else false
        }
    }

    @Test fun agreedFramesAndEarlyDeliveryWithoutReady() {
        val expected = frames("diagnostics-android").map { JSONObject(it) }
        val a = runtime()
        a.native("NATIVE_READY")
        a.receive("""{"source":"react","code":"REACT_COMMIT","stage":"render","commitSeq":1}""", tasks::add)
        flush()
        runtime(reset = true).native("NATIVE_LOAD_FAILED")
        assertEquals(expected.subList(1, 4).map(::jsonValue), events.map(::jsonValue))
        js.forEach { data -> a.receive(data, tasks::add) }
        a.native("NATIVE_FATAL")
        tasks.single()()
        assertEquals(js.map { jsonValue(JSONObject(it)) }, events.drop(3).dropLast(1).map { jsonValue(it.getJSONObject("diagnostic")) })
        assertEquals("NATIVE_FATAL", events.last().getJSONObject("diagnostic").getString("code"))
    }

    @Test fun invalidPayloadsAndSpoofedNativeOrAddressNeverLeaveTheRuntime() {
        val a = runtime()
        val invalid = listOf(
            "bad", "[".repeat(4000), " ".repeat(4096) + js.first(),
            js.first().replace("js", "native"), js.first().replace("JS_EXCEPTION", "NATIVE_FATAL"),
            js.first().replace("0123456789abcdef", "token-secret"),
            js.first().replace("true", "1"), js.first().replace(":123", ":0"),
            js.first().replace(":0", ":-1"), js.last().replace(":3", ":2147483648"),
            JSONObject(js.first()).apply { remove("bundleId") }.toString(),
            JSONObject(js.first()).put("frames", JSONArray()).toString(),
            JSONObject(js.first()).put("frames", JSONArray(List(9) { JSONObject().put("line", 1).put("column", 0) })).toString(),
            JSONObject(js.first()).put("frames", JSONArray().put(JSONObject().put("file", "secret").put("line", 1).put("column", 1))).toString(),
            JSONObject(js[1]).put("dropped", 0).toString(),
            JSONObject(js[1]).put("sessionId", "b").toString(),
            JSONObject(js[1]).put("message", "secret").toString(),
            JSONObject(js[1]).put("fatal", true).toString(),
            JSONObject(js[1]).put("logDropped", 0).toString(),
            JSONObject(js[2]).put("logDropped", 1).toString(),
            """{"source":"native","code":"NATIVE_READY","stage":"load"}""",
        )
        invalid.forEach { a.receive(it, tasks::add) }
        assertTrue(tasks.isEmpty())
        a.receive(js.first(), tasks::add)
        a.close()
        tasks.single()()
        assertTrue(events.isEmpty())
    }

    @Test fun oneBoundedBatchReportsQueueAndSocketLosses() {
        val a = runtime()
        repeat(100) { a.receive(js[2], tasks::add) }
        flush()
        assertEquals(32, events.size)
        assertEquals(68, events.first().getJSONObject("diagnostic").getInt("dropped"))
        writable = false
        a.receive(js[1], tasks::add)
        flush()
        writable = true
        a.native("NATIVE_FATAL")
        assertEquals(2, events.last().getJSONObject("diagnostic").getInt("dropped"))
        assertFalse(events.last().getJSONObject("diagnostic").has("logDropped"))
        assertTrue(events.all { it.toString().toByteArray().size <= 8192 })
    }

    @Test fun droppedLogsRemainSeparateFromUnknownLossEvenAcrossBackpressure() {
        val a = runtime()
        val log = JSONObject(js[1]).apply { remove("dropped"); remove("logDropped") }.toString()
        repeat(35) { a.receive(log, tasks::add) }
        flush()
        assertEquals(3, events.first().getJSONObject("diagnostic").getInt("logDropped"))
        assertTrue(events.none { it.getJSONObject("diagnostic").has("dropped") })
        writable = false
        a.receive(JSONObject(js[1]).put("logDropped", 5).toString(), tasks::add)
        flush()
        writable = true
        a.receive(log, tasks::add)
        flush()
        val event = events.last().getJSONObject("diagnostic")
        assertEquals(6, event.getInt("logDropped"))
        assertEquals(2, event.getInt("dropped"))
    }
}
