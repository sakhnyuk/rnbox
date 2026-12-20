package local.rnbox.host

import android.content.Intent
import java.io.File
import okhttp3.Request

internal fun injectedRequest(uri: String?, file: File): Request? {
    if (uri != "rnbox-injected://connect" || !file.isFile) return null
    val age = System.currentTimeMillis() - file.lastModified()
    val link = try {
        if (age in 0L..60000L && file.length() in 1L..512L) file.readText() else null
    } catch (_: java.io.IOException) {
        null
    }
    if (!file.delete() || link == null) return null
    return connectionRequest(link)
}

internal fun Intent.takeRequest(cache: File): Request? {
    val uri = dataString
    data = null
    if (action != Intent.ACTION_VIEW || !com.relaytasks.BuildConfig.DEBUG) return null
    return injectedRequest(uri, File(cache, "rnbox-connect.once"))
}
