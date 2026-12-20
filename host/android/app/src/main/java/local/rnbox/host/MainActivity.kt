package local.rnbox.host

import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.Gravity
import android.view.View
import android.widget.FrameLayout
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import java.net.Proxy
import java.util.UUID
import java.util.concurrent.TimeUnit
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import org.json.JSONObject

class MainActivity : SessionActivity() {
    private val main = Handler(Looper.getMainLooper())
    private val client = OkHttpClient.Builder()
        .proxy(Proxy.NO_PROXY)
        .retryOnConnectionFailure(false)
        .followRedirects(false)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .pingInterval(15, TimeUnit.SECONDS)
        .build()
    private lateinit var stage: FrameLayout
    private lateinit var status: TextView
    private var connection: Connection? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        // Fragments are tied to this run's ReactHosts. Never restore them from another run.
        val request = takeRequest(intent)
        super.onCreate(null)
        status = TextView(this).apply {
            gravity = Gravity.CENTER
            text = "RNBox · Откройте ссылку из rnbox start"
        }
        stage = FrameLayout(this).apply {
            id = View.generateViewId()
            addView(status)
        }
        setContentView(stage)
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (connection?.sessions?.back() != true) moveTaskToBack(true)
            }
        })
        connect(request)
    }

    override fun onNewIntent(intent: Intent) {
        val request = takeRequest(intent)
        super.onNewIntent(intent)
        connect(request)
    }

    private fun takeRequest(intent: Intent): Request? {
        val uri = intent.dataString
        intent.data = null
        intent.removeExtra("rnboxConnect")
        if (!BuildConfig.DEBUG || intent.action != Intent.ACTION_VIEW) return null
        if (uri == null) return stagedRequest(java.io.File(cacheDir, "rnbox-connect.once"))
        return if (packageName == "local.rnbox.host") connectionRequest(uri) else null
    }

    private fun connect(request: Request?) {
        if (request == null) return
        connection?.close()
        status.text = "RNBox · Подключение…"
        val next = Connection()
        connection = next
        next.open(request)
    }

    override fun onResume() {
        super.onResume()
        connection?.sessions?.resume(true)
    }

    override fun onPause() {
        connection?.sessions?.resume(false)
        super.onPause()
    }

    override fun onDestroy() {
        connection?.close()
        client.dispatcher.cancelAll()
        client.connectionPool.evictAll()
        super.onDestroy()
    }

    private inner class Connection : WebSocketListener() {
        private val run = UUID.randomUUID().toString()
        private lateinit var socket: WebSocket
        val sessions = Sessions(
            run, SystemClock::elapsedRealtime,
            schedule = { delay, task ->
                val timeout = Runnable(task)
                main.postDelayed(timeout, delay)
                val cancel: () -> Unit = { main.removeCallbacks(timeout) }
                cancel
            },
            create = { spec, storage, diagnostics ->
                AndroidRuntime(this@MainActivity, (application as HostApplication).services, stage, status, client, spec, storage, diagnostics)
            },
            reply = ::send,
            diagnostic = { frame ->
                // Leave the outgoing queue available for command replies and screenshots.
                val critical = frame.getJSONObject("diagnostic").getString("source") == "native"
                val limit = if (critical) 13 * 1024 * 1024 else 256 * 1024
                if (connection !== this || socket.queueSize() >= limit) false
                else {
                    val text = frame.toString()
                    text.length <= 8192 && text.toByteArray().size <= 8192 && socket.send(text)
                }
            },
        )

        fun open(request: Request) {
            socket = client.newWebSocket(request, this)
        }

        private fun send(frame: JSONObject) {
            if (connection !== this) return
            // Android JSONObject escapes slashes. Canonical Base64 needs no
            // escaping and stays inside the agreed text-frame budget.
            val png = frame.remove("png") as? String
            val message = if (png == null) frame.toString() else {
                val envelope = frame.toString().dropLast(1)
                if (png.length > MAX_BASE64 || envelope.length > 1024 * 1024 ||
                    socket.queueSize() + png.length + envelope.length * 4L + 16 > MAX_MESSAGE) return close()
                envelope + ",\"png\":\"" + png + "\"}"
            }
            if (!socket.send(message)) close()
        }

        override fun onOpen(webSocket: WebSocket, response: Response) {
            main.post {
                if (connection !== this) return@post
                status.text = "RNBox · Подключено"
                send(hello(run, BuildConfig.RNBOX_BUILD_KEY, capture = Build.VERSION.SDK_INT >= 29))
            }
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            val received = SystemClock.elapsedRealtime()
            val command = try {
                Command(text, received)
            } catch (_: Exception) {
                return disconnect()
            }
            main.post { if (connection === this) sessions.accept(command) }
        }

        override fun onMessage(webSocket: WebSocket, bytes: ByteString) = disconnect()
        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = disconnect()
        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) = disconnect()
        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = disconnect()

        private fun disconnect() {
            main.post { close() }
        }

        fun close() {
            if (connection !== this) return
            connection = null
            sessions.close()
            if (!socket.close(1000, null)) socket.cancel()
            status.visibility = View.VISIBLE
            status.text = "RNBox · Соединение закрыто"
        }
    }
}
