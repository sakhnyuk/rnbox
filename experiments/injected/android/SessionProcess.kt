package local.rnbox.host

import android.app.ActivityManager
import android.app.Application
import android.os.Build
import android.os.Process
import com.facebook.react.modules.network.OkHttpClientProvider

internal typealias HostApplication = com.relaytasks.MainApplication

internal fun Application.isSessionProcess(): Boolean {
    val name = if (Build.VERSION.SDK_INT >= 28) Application.getProcessName() else {
        val processes = getSystemService(ActivityManager::class.java)?.runningAppProcesses
        checkNotNull(processes?.singleOrNull { it.pid == Process.myPid() }?.processName)
    }
    return name == "$packageName:injected"
}

internal fun Application.prepareSessions() {
    cacheDir.listFiles()?.filter { it.name.startsWith("rnbox-") && it.name.endsWith(".bundle") }
        ?.forEach { it.delete() }
    OkHttpClientProvider.setOkHttpClientFactory { OkHttpClientProvider.createClientBuilder().build() }
}
