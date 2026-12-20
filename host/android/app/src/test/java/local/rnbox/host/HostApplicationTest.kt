package local.rnbox.host

import com.facebook.react.ReactApplication
import java.util.concurrent.CountDownLatch
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import org.junit.Assert.*
import org.junit.Test

class HostApplicationTest {
    @Test fun screensCanAccessReactApplicationFromItsDebugToolbar() {
        assertTrue(ReactApplication::class.java.isAssignableFrom(HostApplication::class.java))
    }

    @Test fun jsQueuesSelectOnlyTheirOwnHostAcrossResetAndLateTeardown() {
        val hosts = SessionHosts<Any>()
        val first = Any()
        val neighbor = Any()
        val replacement = Any()
        var thread = "ui"
        hosts.load(first, { thread == "first" }) {
            thread = "first"
            assertSame(first, hosts.current)
        }
        hosts.load(neighbor, { thread == "neighbor" }) {}
        hosts.load(replacement, { thread == "replacement" }) {}
        thread = "ui"
        assertNull(hosts.current)
        thread = "first"
        assertSame(first, hosts.current)
        hosts.release(first)
        assertNull(hosts.current)
        thread = "replacement"
        hosts.release(first)
        assertSame(replacement, hosts.current)
        thread = "neighbor"
        assertSame(neighbor, hosts.current)
        hosts.release(neighbor)
        assertNull(hosts.current)
    }

    @Test fun failedStartAndAmbiguousQueueCannotExposeAnotherHost() {
        val hosts = SessionHosts<Any>()
        val first = Any()
        val failed = Any()
        hosts.load(first, { true }) {}
        assertThrows(IllegalStateException::class.java) {
            hosts.load(failed, { true }) {
                assertNull(hosts.current)
                error("bundle load failed")
            }
        }
        assertSame(first, hosts.current)
        hosts.release(failed)
        hosts.release(first)
        assertNull(hosts.current)
    }

    @Test fun lookupDoesNotWaitForOtherQueuesToFinishLoading() {
        val hosts = SessionHosts<Any>()
        val entered = CountDownLatch(2)
        val finish = CountDownLatch(1)
        val loads = List(2) {
            FutureTask {
                val host = Any()
                val thread = Thread.currentThread()
                hosts.load(host, { Thread.currentThread() === thread }) {
                    entered.countDown()
                    assertTrue(finish.await(5, TimeUnit.SECONDS))
                    assertSame(host, hosts.current)
                }
                hosts.release(host)
                assertNull(hosts.current)
            }.also { Thread(it).start() }
        }
        try {
            assertTrue(entered.await(5, TimeUnit.SECONDS))
            assertNull(hosts.current)
        } finally {
            finish.countDown()
            loads.forEach { it.get(5, TimeUnit.SECONDS) }
        }
    }
}
