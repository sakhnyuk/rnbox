package local.rnbox.host

import android.app.ActivityManager
import android.app.Application
import android.os.Build
import android.os.Process
import com.facebook.react.ReactActivityDelegate

internal typealias HostApplication = APP_NAMESPACE.MainApplication
internal typealias BuildConfig = APP_NAMESPACE.BuildConfig

abstract class SessionActivity : APP_NAMESPACE.MainActivity() {
    override fun createReactActivityDelegate(): ReactActivityDelegate = SessionDelegate(this)
}

internal fun Application.isSessionProcess(): Boolean {
    val name = if (Build.VERSION.SDK_INT >= 28) Application.getProcessName() else {
        val processes = getSystemService(ActivityManager::class.java)?.runningAppProcesses
        checkNotNull(processes?.singleOrNull { it.pid == Process.myPid() }?.processName)
    }
    return name == "$packageName:injected"
}
