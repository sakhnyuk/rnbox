package local.rnbox.host

import android.os.Handler
import android.os.Looper
import com.facebook.react.BaseReactPackage
import com.facebook.react.bridge.JavaScriptModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.module.model.ReactModuleInfo
import com.facebook.react.module.model.ReactModuleInfoProvider

// The proxy uses this interface's simple name and method name as the callable JS address.
internal interface RNBoxDevTools : JavaScriptModule {
    fun request(json: String)
}

private const val NAME = "RNBoxDevToolsBridge"

internal class DevToolsPackage(
    private val channel: DevToolsChannel, private val diagnostics: RuntimeDiagnostics,
) : BaseReactPackage() {
    override fun getReactModuleInfoProvider() = ReactModuleInfoProvider {
        mapOf(NAME to ReactModuleInfo(NAME, RNBoxDevToolsBridge::class.java.name, false, false, false, false))
    }

    override fun getModule(name: String, reactContext: ReactApplicationContext) =
        if (name == NAME) RNBoxDevToolsBridge(reactContext, channel, diagnostics) else null
}

internal class RNBoxDevToolsBridge(
    context: ReactApplicationContext,
    private val channel: DevToolsChannel,
    private val diagnostics: RuntimeDiagnostics,
) : ReactContextBaseJavaModule(context) {
    private val main = Handler(Looper.getMainLooper())

    override fun getName() = NAME

    @ReactMethod
    fun ready() {
        main.post { channel.ready = true }
    }

    @ReactMethod
    fun diagnostic(json: String) {
        diagnostics.receive(json) { task -> main.post { task() } }
    }

    @ReactMethod
    fun reply(json: String) {
        if (json.length > MAX_REPLY_BYTES || json.toByteArray().size > MAX_REPLY_BYTES) return
        main.post { channel.receive(json) }
    }
}
