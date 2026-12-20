package local.rnbox.host

import android.app.Application
import android.content.res.Configuration

@Suppress("UNUSED_PARAMETER")
internal object ApplicationEvents {
    fun create(app: Application) = Unit
    fun configuration(app: Application, config: Configuration) = Unit
}
