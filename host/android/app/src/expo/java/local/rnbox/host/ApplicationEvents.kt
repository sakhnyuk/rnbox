package local.rnbox.host

import android.app.Application
import android.content.res.Configuration
import expo.modules.ApplicationLifecycleDispatcher

internal object ApplicationEvents {
    fun create(app: Application) = ApplicationLifecycleDispatcher.onApplicationCreate(app)
    fun configuration(app: Application, config: Configuration) =
        ApplicationLifecycleDispatcher.onConfigurationChanged(app, config)
}
