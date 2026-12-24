package dev.rnbox.embedded

import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okio.BufferedSink
import java.io.IOException
import java.net.InetAddress
import java.net.Proxy
import java.net.URI
import java.util.concurrent.TimeUnit.SECONDS

// Check the original authority before HttpUrl has a chance to canonicalize it.
internal class Origin private constructor(val host: String, val port: Int) {
    val authority = (if (host == "10.0.2.2") "127.0.0.1" else host) + ":" + port

    companion object {
        fun from(bundle: String?, emulator: Boolean): Origin? {
            if (bundle == null || bundle.length > 16384) return null
            val uri = try { URI(bundle) } catch (_: Exception) { return null }
            val port = uri.port
            if (uri.scheme != "http" || uri.rawFragment != null || port !in 1..65535 ||
                uri.rawAuthority != "${uri.host}:$port") return null
            val host = when (uri.host) {
                "localhost", "127.0.0.1" -> "127.0.0.1"
                "[::1]" -> "[::1]"
                "10.0.2.2" -> if (emulator) "10.0.2.2" else return null
                else -> return null
            }
            return Origin(host, port)
        }
    }
}

internal class Status(val code: Int) : IOException()

// Completely independent of React Native's application client and its observers.
internal class Channel(private val origin: Origin) {
    private val dispatcher = Dispatcher()
    private val client by lazy { buildClient() }

    private fun buildClient() = OkHttpClient.Builder()
        .dispatcher(dispatcher)
        .proxy(Proxy.NO_PROXY)
        .dns(object : Dns {
            override fun lookup(hostname: String): List<InetAddress> {
                if (hostname != origin.host.removeSurrounding("[", "]")) throw IOException()
                return listOf(InetAddress.getByName(hostname))
            }
        })
        .protocols(listOf(Protocol.HTTP_1_1))
        .cookieJar(CookieJar.NO_COOKIES)
        .authenticator(Authenticator.NONE)
        .proxyAuthenticator(Authenticator.NONE)
        .followRedirects(false).followSslRedirects(false)
        .retryOnConnectionFailure(false)
        .connectTimeout(5, SECONDS).writeTimeout(5, SECONDS).readTimeout(15, SECONDS)
        .build()

    fun cancel() = dispatcher.cancelAll()

    fun post(bytes: ByteArray, poll: Boolean = false): Obj? {
        checkWire(bytes.size in 1..FRAME, "TOO_LARGE")
        val body = object : RequestBody() {
            override fun contentType() = "application/json".toMediaType()
            override fun contentLength() = bytes.size.toLong()
            override fun isOneShot() = true
            override fun writeTo(sink: BufferedSink) { sink.write(bytes) }
        }
        val request = Request.Builder().url("http://${origin.host}:${origin.port}/__rnbox/v7")
            .header("Host", origin.authority)
            // Metro can close the idle reply socket while the other socket polls.
            // Open a fresh loopback connection instead of retrying a one-shot POST.
            .header("Connection", "close")
            .header("Accept-Encoding", "identity")
            .header("X-RNBox-Native", VERSION.toString())
            .post(body).build()
        val call = client.newCall(request)
        call.timeout().timeout(if (poll) 20 else 10, SECONDS)
        call.execute().use { response ->
            if (response.code == 204) return null
            if (response.code != 200) throw Status(response.code)
            checkWire(response.header("Content-Type") == "application/json" && response.header("Content-Encoding") == null)
            val data = response.body ?: refuse("BAD_RESPONSE")
            checkWire(data.contentLength() <= FRAME, "TOO_LARGE")
            val source = data.source()
            source.timeout().deadline(5, SECONDS)
            checkWire(!source.request(FRAME + 1L), "TOO_LARGE")
            return parse(source.readByteArray().decodeToString(throwOnInvalidSequence = true))
        }
    }
}
