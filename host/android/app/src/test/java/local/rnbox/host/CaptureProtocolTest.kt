package local.rnbox.host

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class CaptureProtocolTest {
    private fun parse(op: String, vararg args: Pair<String, Any>) {
        val request = JSONObject().put("op", op).put("version", 1).put("hostRunId", "h").put("requestId", "c")
            .put("sessionId", "a").put("generation", 1).put("timeoutMs", 1000)
        for ((name, value) in args) request.put(name, value)
        Command(JSONObject().put("request", request).toString(), 0)
    }

    @Test fun acceptsWindowCommands() {
        parse("hide", "temporary" to true)
        parse("frame")
        parse("screenshot", "revision" to 1)
        parse("cancelCapture", "captureId" to "r")
    }

    @Test fun agreedTranscriptAndCapabilities() {
        val frames = javaClass.getResourceAsStream("/screen-android.jsonl")!!.bufferedReader().readLines()
        val capabilities = hello("h1", capture = true).getJSONArray("capabilities")
        for (op in listOf("frame", "screenshot", "cancelCapture")) {
            assertTrue((0 until capabilities.length()).any { capabilities.get(it) == op })
        }
        for (i in 1 until frames.size step 2) {
            val command = Command(frames[i], 0)
            val expected = JSONObject(frames[i + 1])
            val response = when {
                !expected.getBoolean("ok") -> command.failure("CANCELLED", "Capture cancelled")
                command.op == "screenshot" -> {
                    val width = if (command.ref == null) 2 else 1
                    val bounds = WindowGeometry(45, 90, 2, 1, Crop(0, 0, width, 1), 2f, "light")
                    command.success().put("image", bounds.image(command, "16")).put("png", expected.getString("png"))
                }
                command.op == "inspect" -> command.success().put("tree", expected.get("tree"))
                else -> command.success()
            }
            assertEquals(command.op, jsonValue(expected), jsonValue(response))
        }
    }

    @Test fun rejectsOtherSessionAndRevisionInCaptureRef() {
        val ref = JSONObject().put("hostRunId", "h").put("sessionId", "a").put("generation", 1)
            .put("revision", 1).put("elementId", "n1")
        parse("screenshot", "revision" to 1, "ref" to ref)
        for ((key, value) in listOf("hostRunId" to "x", "sessionId" to "b", "generation" to 2, "revision" to 2)) {
            val changed = JSONObject(ref.toString()).put(key, value)
            assertThrows(IllegalArgumentException::class.java) { parse("screenshot", "revision" to 1, "ref" to changed) }
        }
        assertThrows(IllegalArgumentException::class.java) { parse("cancelCapture", "captureId" to "c") }
    }

    @Test fun rejectsUnknownOptionsAndInvalidTypes() {
        assertThrows(IllegalArgumentException::class.java) { parse("hide", "temporary" to false) }
        assertThrows(IllegalArgumentException::class.java) { parse("show", "temporary" to true) }
        assertThrows(IllegalArgumentException::class.java) { parse("frame", "revision" to 1) }
        assertThrows(IllegalArgumentException::class.java) { parse("screenshot", "revision" to 0) }
        assertThrows(IllegalArgumentException::class.java) { parse("screenshot", "revision" to 1, "out" to "/tmp/img") }
        assertThrows(IllegalArgumentException::class.java) { parse("cancelCapture", "captureId" to " ") }
    }
}
