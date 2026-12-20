package com.relaytasks

import com.facebook.react.BaseReactPackage
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.module.model.ReactModuleInfo
import com.facebook.react.module.model.ReactModuleInfoProvider

private const val NAME = "InjectedProbe"

// Owned and registered by the control app. Only the app's startup hooks set these flags.
internal class Startup {
    @Volatile var applicationReady = false
    @Volatile var activityReady = false

    fun echo(value: String): String? =
        if (applicationReady && activityReady) "relay:$value" else null
}

internal class InjectedProbePackage : BaseReactPackage() {
    override fun getReactModuleInfoProvider() = ReactModuleInfoProvider {
        mapOf(NAME to ReactModuleInfo(NAME, InjectedProbe::class.java.name, false, false, false, false))
    }

    override fun getModule(name: String, reactContext: ReactApplicationContext) =
        if (name == NAME) InjectedProbe(reactContext) else null
}

internal class InjectedProbe(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
    override fun getName() = NAME

    @ReactMethod
    fun echo(value: String, promise: Promise) {
        val app = reactApplicationContext.applicationContext as MainApplication
        val result = app.startup.echo(value)
        if (result == null) promise.reject("E_NOT_INITIALIZED", "Relay startup incomplete")
        else promise.resolve(result)
    }
}
