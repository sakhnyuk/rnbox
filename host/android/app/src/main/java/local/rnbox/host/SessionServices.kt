package local.rnbox.host

import android.app.Application
import com.facebook.react.ReactHost
import com.facebook.react.ReactPackage
import com.facebook.react.modules.network.OkHttpClientProvider
import java.io.File
import java.io.IOException
import okhttp3.Request

internal class SessionServices(val packages: () -> List<ReactPackage>) {
    val hosts = SessionHosts<ReactHost>()
}

internal fun Application.prepareSessions() {
    cacheDir.listFiles()?.filter { it.name.startsWith("rnbox-") && it.name.endsWith(".bundle") }
        ?.forEach { it.delete() }
    // Independent NetworkingModules cannot share an HTTP disk cache directory.
    OkHttpClientProvider.setOkHttpClientFactory { OkHttpClientProvider.createClientBuilder().build() }
}

// The CLI writes the complete link privately before signalling the Activity.
// Never connect if deletion failed, even when the link itself is valid.
internal fun stagedRequest(file: File): Request? {
    if (!file.isFile) return null
    val link = try {
        val age = System.currentTimeMillis() - file.lastModified()
        if (age in 0L..60000L && file.length() in 1L..512L) file.readText() else null
    } catch (_: IOException) {
        null
    }
    if (!file.delete() || link == null) return null
    return connectionRequest(link)
}
