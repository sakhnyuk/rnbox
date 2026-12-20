package local.rnbox.host

import com.facebook.react.ReactPackage

internal const val SESSION_ASYNC_STORAGE = false

// Built only for hosts whose verified autolinking graph has no AsyncStorage.
@Suppress("UNUSED_PARAMETER")
internal fun List<ReactPackage>.withSessionStorage(storage: SessionStorage): List<ReactPackage> = this
