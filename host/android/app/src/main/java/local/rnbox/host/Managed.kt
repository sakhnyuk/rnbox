package local.rnbox.host

import android.app.Application
import androidx.appcompat.app.AppCompatActivity
import com.facebook.react.PackageList
import com.facebook.react.ReactApplication
import com.facebook.react.ReactHost
import com.facebook.react.ReactNativeApplicationEntryPoint.loadReactNative

abstract class SessionActivity : AppCompatActivity()

class HostApplication : Application(), ReactApplication {
    internal val services = SessionServices { PackageList(this).packages }
    override val reactHost: ReactHost? get() = services.hosts.current

    override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
        super.onConfigurationChanged(newConfig)
        ApplicationEvents.configuration(this, newConfig)
    }

    override fun onCreate() {
        super.onCreate()
        loadReactNative(this)
        ApplicationEvents.create(this)
        prepareSessions()
    }
}
