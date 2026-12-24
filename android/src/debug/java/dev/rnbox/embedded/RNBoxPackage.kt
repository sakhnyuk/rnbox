package dev.rnbox.embedded

import com.facebook.react.BaseReactPackage
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.module.model.ReactModuleInfo
import com.facebook.react.module.model.ReactModuleInfoProvider

class RNBoxPackage : BaseReactPackage() {
    override fun getReactModuleInfoProvider() = ReactModuleInfoProvider {
        mapOf(NAME to ReactModuleInfo(NAME, RNBoxEmbedded::class.java.name, false, false, false, false))
    }

    override fun getModule(name: String, reactContext: ReactApplicationContext): com.facebook.react.bridge.NativeModule? =
        if (name == NAME) RNBoxEmbedded(reactContext) else null
}

internal const val NAME = "RNBoxEmbedded"
