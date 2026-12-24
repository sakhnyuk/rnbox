package dev.rnbox.embedded

import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock.elapsedRealtime
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.common.LifecycleState
import java.lang.ref.WeakReference
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.Semaphore

// The UI queue owns lifecycle and binding changes. Polling must remain independent
// of replies so cancellation can reach a running command.
internal class Metro(
    private val context: ReactApplicationContext,
    private val runtime: String,
    private val receive: (Obj, Long) -> Unit,
    private val reset: (String) -> Unit,
) {
    companion object {
        private val instance = uuid()
        private var owner = WeakReference<Metro>(null)
    }

    private class Link(val origin: Origin) {
        val channel = Channel(origin)
        @Volatile var binding: Obj? = null
        @Volatile var stopped = false
        val cancelled = ConcurrentHashMap.newKeySet<String>()
        var polling = false
        var outstanding = 0
    }

    private val main = Handler(Looper.getMainLooper())
    private val reader = Executors.newSingleThreadExecutor()
    private val writer = Executors.newSingleThreadExecutor()
    private val connect = Runnable { connect() }
    private lateinit var project: String
    private var active = false
    private var backoff = 250L
    @Volatile private var closed = false
    @Volatile private var current: Link? = null

    fun attach(projectId: String) {
        project = projectId
        owner.get()?.close()
        owner = WeakReference(this)
        if (context.lifecycleState == LifecycleState.RESUMED) resume()
    }

    fun resume() {
        if (closed || active) return
        active = true
        backoff = 250
        main.post(connect)
    }

    fun pause() {
        active = false
        disconnect("disconnect")
    }

    fun close() {
        closed = true
        main.post {
            active = false
            disconnect("reload")
            reader.shutdownNow()
            writer.shutdown()
        }
    }

    private fun valid(link: Link) = !closed && !link.stopped && current === link
    fun live() = current?.let { valid(it) && it.binding != null } == true
    fun eligible(id: String, scope: Obj): Boolean {
        val link = current ?: return false
        return valid(link) && id !in link.cancelled && link.binding?.get("connectionId") == scope["connectionId"]
    }

    private fun retry() {
        if (active && !closed) {
            main.postDelayed(connect, backoff)
            backoff = minOf(8000L, backoff * 2)
        }
    }

    fun disconnect(reason: String, reconnect: Boolean = true) {
        main.removeCallbacks(connect)
        val link = current
        current = null
        if (link != null) {
            link.stopped = true
            link.channel.cancel()
            reset(reason)
            link.binding?.let { binding ->
                writer.execute { runCatching {
                    link.channel.post(obj("type" to "disconnect", "version" to VERSION, "binding" to binding).bytes())
                } }
            }
        }
        if (reconnect) retry()
    }

    private fun failed(link: Link, error: Exception) {
        link.stopped = true
        val retry = error is java.io.IOException && (error !is Status || error.code == 409 || error.code >= 500)
        main.post { if (current === link) disconnect("disconnect", retry) }
    }

    // Match AndroidInfoHelpers in stock React Native.
    private val emulator = Build.FINGERPRINT.contains("generic") || Build.FINGERPRINT.startsWith("google/sdk_gphone")
    private fun source() = try { context.sourceURL } catch (_: Exception) { null }

    private fun deliver(link: Link, frame: Obj, received: Long) {
        if (!valid(link)) return
        val origin = Origin.from(source(), emulator)
        if (origin?.host != link.origin.host || origin.port != link.origin.port) return disconnect("disconnect")
        receive(frame, received)
    }

    private fun connect() {
        if (!active || closed || current != null || context.lifecycleState != LifecycleState.RESUMED) return
        val url = source()
        if (url.isNullOrEmpty()) return retry()
        val origin = Origin.from(url, emulator) ?: return
        val hello = obj("type" to "hello", "version" to VERSION, "projectId" to project,
            "platform" to "android", "appId" to context.packageName, "instanceId" to instance,
            "runtime" to runtime, "packageVersion" to BuildConfig.PACKAGE_VERSION,
            "probeVersion" to BuildConfig.PACKAGE_VERSION)
        val link = Link(origin)
        current = link
        reader.execute {
            try {
                if (!valid(link)) return@execute
                val frame = link.channel.post(hello.bytes()) ?: refuse("BAD_RESPONSE")
                val binding = connected(frame, project, runtime)
                main.post {
                    if (valid(link)) {
                        link.binding = binding
                        deliver(link, frame, elapsedRealtime())
                    }
                }
            } catch (e: Exception) { failed(link, e) }
        }
    }

    fun send(bytes: ByteArray, ready: Boolean = false) {
        val link = current ?: return
        if (!valid(link)) return
        if (++link.outstanding > 32) return disconnect("disconnect")
        writer.execute {
            try {
                if (!valid(link)) return@execute
                try {
                    checkWire(link.channel.post(bytes) == null, "BAD_RESPONSE")
                } catch (error: Status) {
                    if (ready || error.code != 409) throw error
                }
                main.post {
                    link.outstanding--
                    if (ready && valid(link) && !link.polling) {
                        link.polling = true
                        backoff = 250
                        poll(link)
                    }
                }
            } catch (e: Exception) { failed(link, e) }
        }
    }

    private fun poll(link: Link) {
        val poll = obj("type" to "poll", "version" to VERSION, "binding" to link.binding).bytes()
        reader.execute {
            val slots = Semaphore(32)
            try {
                while (valid(link)) {
                    val frame = link.channel.post(poll, poll = true) ?: continue
                    val received = elapsedRealtime()
                    frame.version()
                    checkWire(frame.child("binding") == link.binding && slots.tryAcquire())
                    val cancel = if (frame.str("type") == "cancel") {
                        frame.exact("type", "version", "binding", "id")
                        frame.id("id").also { link.cancelled.add(it) }
                    } else null
                    main.post {
                        try { deliver(link, frame, received) }
                        finally {
                            // Keep every queued cancellation until its UI turn. Several
                            // requests can time out while the UI thread is blocked.
                            if (cancel != null) link.cancelled.remove(cancel)
                            slots.release()
                        }
                    }
                }
            } catch (e: Exception) { failed(link, e) }
        }
    }
}
