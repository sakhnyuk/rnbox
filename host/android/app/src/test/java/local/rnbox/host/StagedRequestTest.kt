package local.rnbox.host

import java.io.File
import okhttp3.Request
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class StagedRequestTest {
    private val link = "rnbox://connect?port=1234&token=" + "a".repeat(64)

    @Test fun privateLinkIsConsumedOnce() {
        val file = File.createTempFile("rnbox-", ".once")
        file.writeText(link)
        val request = requireNotNull(stagedRequest(file))
        assertEquals("http://10.0.2.2:1234/host", request.url.toString())
        val header = "X-RNBox-Resources"
        assertNotNull(request.header(header))
        assertEquals(connectionRequest(link)!!.headers(header), request.headers(header))
        assertDeclaration(request, hello("h1"), SESSION_ASYNC_STORAGE, BuildConfig.RNBOX_MMKV)
        assertFalse(file.exists())
        assertNull(stagedRequest(file))
    }

    @Test fun manualAndGeneratedHostsDeclareOnlyLinkedStorage() {
        for (storage in listOf(false, true)) for (mmkv in listOf(false, true)) {
            val resources = HostResources(storage, mmkv)
            val request = requireNotNull(connectionRequest(link, resources))
            for (key in listOf("", "b".repeat(64))) {
                assertDeclaration(request, hello("h1", key, resources = resources), storage, mmkv)
            }
        }
    }

    private fun assertDeclaration(request: Request, hello: JSONObject, storage: Boolean, mmkv: Boolean) {
        val fields = request.headers("X-RNBox-Resources").single().split(';')
        assertEquals("1", fields.first())
        assertEquals(6, fields.size)
        assertEquals(setOf(
            "cookies=shared", "network=shared", "files=shared",
            if (mmkv) "mmkv=shared" else "mmkv=unsupported",
            if (storage) "asyncStorage=isolated" else "asyncStorage=unsupported",
        ), fields.drop(1).toSet())
        val shared = if (mmkv) listOf("cookies", "network", "files", "mmkv") else listOf("cookies", "network", "files")
        assertEquals(shared, jsonValue(hello.getJSONArray("sharedResources")))
        assertFalse(hello.has("resources"))
    }

    @Test fun invalidAndExpiredLinksAreDiscarded() {
        for (value in listOf("", link, link + "&extra=1", "x".repeat(513))) {
            val file = File.createTempFile("rnbox-", ".once")
            file.writeText(value)
            if (value == link) assertTrue(file.setLastModified(System.currentTimeMillis() - 65000))
            assertNull(stagedRequest(file))
            assertFalse(file.exists())
        }
    }
}
