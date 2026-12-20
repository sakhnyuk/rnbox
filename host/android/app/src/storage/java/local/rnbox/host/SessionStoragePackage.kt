package local.rnbox.host

import com.facebook.react.BaseReactPackage
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Callback
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReadableArray
import com.facebook.react.module.model.ReactModuleInfo
import com.facebook.react.module.model.ReactModuleInfoProvider
import com.reactnativecommunity.asyncstorage.AsyncStoragePackage
import com.reactnativecommunity.asyncstorage.NativeAsyncStorageModuleSpec

internal const val SESSION_ASYNC_STORAGE = true

internal fun List<ReactPackage>.withSessionStorage(storage: SessionStorage): List<ReactPackage> {
    // Keep autolinked codegen, but never instantiate the process-wide RKStorage module.
    check(count { it is AsyncStoragePackage } == 1)
    return map { if (it is AsyncStoragePackage) SessionStoragePackage(storage) else it }
}

private class SessionStoragePackage(private val storage: SessionStorage) : BaseReactPackage() {
    override fun getModule(name: String, reactContext: ReactApplicationContext): NativeModule? =
        if (name == NativeAsyncStorageModuleSpec.NAME) SessionStorageModule(reactContext, storage) else null

    override fun getReactModuleInfoProvider() = ReactModuleInfoProvider {
        val name = NativeAsyncStorageModuleSpec.NAME
        mapOf(name to ReactModuleInfo(
            name, SessionStorageModule::class.java.name,
            canOverrideExistingModule = false, needsEagerInit = false, isCxxModule = false, isTurboModule = true,
        ))
    }
}

private class SessionStorageModule(
    context: ReactApplicationContext,
    private val storage: SessionStorage,
) : NativeAsyncStorageModuleSpec(context) {
    override fun multiGet(keys: ReadableArray, callback: Callback) =
        respond(callback) { storage.multiGet(keys.storageKeys()) }

    override fun getAllKeys(callback: Callback) = respond(callback) { storage.getAllKeys() }

    override fun multiSet(kvPairs: ReadableArray, callback: Callback) =
        write(callback) { storage.multiSet(kvPairs.storagePairs()) }

    override fun multiMerge(kvPairs: ReadableArray, callback: Callback) =
        write(callback) { storage.multiMerge(kvPairs.storagePairs()) }

    override fun multiRemove(keys: ReadableArray, callback: Callback) =
        write(callback) { storage.multiRemove(keys.storageKeys()) }

    override fun clear(callback: Callback) = write(callback) { storage.clear() }

    private inline fun write(callback: Callback, operation: () -> Unit) = respond(callback) {
        operation()
        null
    }

    // RN dispatches these methods on the native modules queue. Invoke JS outside the store lock.
    private inline fun respond(callback: Callback, operation: () -> List<*>?) {
        val result = try {
            operation()?.let { Arguments.makeNativeArray(it) }
        } catch (e: Exception) {
            val message = when (e) {
                is IllegalStateException -> "AsyncStorage session closed"
                is org.json.JSONException -> "AsyncStorage merge requires JSON objects"
                else -> "Invalid AsyncStorage arguments"
            }
            callback(Arguments.createMap().apply { putString("message", message) })
            return
        }
        if (result == null) callback() else callback(null, result)
    }
}

internal fun ReadableArray.storageKeys() = List(size()) { requireNotNull(getString(it)) }

internal fun ReadableArray.storagePairs() = List(size()) {
    val pair = requireNotNull(getArray(it))
    require(pair.size() == 2)
    requireNotNull(pair.getString(0)) to requireNotNull(pair.getString(1))
}
