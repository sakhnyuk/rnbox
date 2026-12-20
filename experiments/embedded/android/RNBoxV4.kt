package rnbox.template

import com.facebook.react.bridge.*
 // NETWORK begin
import com.facebook.react.modules.network.NetworkingModule
 // NETWORK end

internal class RNBoxV4(private val context: ReactApplicationContext) {
    fun constants(values: MutableMap<String, Any>) {
        values["traceABI"] = 1
        values["tracePress"] = false
        values["traceMeasures"] = emptyList<String>()
    }

    fun command(command: String): String = "false"
    // NETWORK begin
    fun forward(permit: String, method: String, url: String, id: Double, headers: ReadableArray?,
                data: ReadableMap?, responseType: String, incremental: Boolean, timeout: Double, credentials: Boolean) {
        val module = checkNotNull(context.getNativeModule(NetworkingModule::class.java))
        module.sendRequest(method, url, id, headers, data, responseType, incremental, timeout, credentials)
    }
    // NETWORK end
    fun invalidate() {}
}
