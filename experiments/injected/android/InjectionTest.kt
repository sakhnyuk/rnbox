package local.rnbox.host

import com.facebook.react.ReactActivityDelegate
import com.relaytasks.Startup
import org.junit.Assert.*
import org.junit.Test

class InjectionTest {
    @Test fun probeNeedsBothApplicationAndActivityInThisProcess() {
        val startup = Startup()
        assertNull(startup.echo("a"))
        startup.applicationReady = true
        assertNull(startup.echo("a"))
        startup.activityReady = true
        assertEquals("relay:a", startup.echo("a"))
        assertNull(Startup().apply { activityReady = true }.echo("b"))
    }

    @Test fun sessionWindowUsesRelayActivityAndOwnsCallbacksWithoutASingleton() {
        assertEquals(com.relaytasks.MainActivity::class.java, MainActivity::class.java.superclass)
        val delegate = SessionDelegate::class.java
        val callbacks = ReactActivityDelegate::class.java.declaredMethods.filter {
            it.name.startsWith("on") || it.name == "requestPermissions" || it.name == "getCurrentReactContext"
        }
        assertTrue(callbacks.any { it.name == "onResume" })
        for (method in callbacks) {
            delegate.getDeclaredMethod(method.name, *method.parameterTypes)
        }
    }

    @Test fun publicLinkOnlyWakesPrivateOneShotHandshake() {
        val file = java.io.File.createTempFile("connect", ".once")
        val token = "ac".repeat(32)
        val wake = "rnbox-injected://connect"
        val link = "rnbox://connect?port=43100&token=$token"
        try {
            file.writeText(link)
            assertNull(injectedRequest("$wake?token=$token", file))
            assertNull(injectedRequest(null, file))
            val request = injectedRequest(wake, file)
            assertEquals("http://10.0.2.2:43100/host", request?.url.toString())
            assertEquals("Bearer $token", request?.header("Authorization"))
            assertNull(injectedRequest(wake, file))
            file.writeText(link)
            assertTrue(file.setLastModified(1000))
            assertNull(injectedRequest(wake, file))
            assertFalse(file.exists())
            file.writeText(link + "#")
            assertNull(injectedRequest(wake, file))
            assertFalse(file.exists())
        } finally {
            file.delete()
        }
    }
}
