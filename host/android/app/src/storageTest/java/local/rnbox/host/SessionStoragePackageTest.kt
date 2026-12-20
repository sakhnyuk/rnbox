package local.rnbox.host

import com.facebook.react.BaseReactPackage
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.JavaOnlyArray
import com.reactnativecommunity.asyncstorage.AsyncStoragePackage
import org.junit.Assert.*
import org.junit.Test

class SessionStoragePackageTest {
    @Test fun replacesExactlyOneAutolinkedPackage() {
        val source = listOf(AsyncStoragePackage())
        val storage = SessionStorage()
        val replacement = source.withSessionStorage(storage).single() as BaseReactPackage
        assertFalse(replacement is AsyncStoragePackage)
        val info = replacement.getReactModuleInfoProvider().getReactModuleInfos().values.single()
        assertEquals("RNCAsyncStorage", info.name)
        assertTrue(info.isTurboModule)
        assertThrows(IllegalStateException::class.java) { emptyList<ReactPackage>().withSessionStorage(storage) }
        assertThrows(IllegalStateException::class.java) { (source + source).withSessionStorage(storage) }
    }

    @Test fun rejectMalformedBatchesBeforeMutatingAnyKey() {
        val store = SessionStorage()
        store.multiSet(JavaOnlyArray.of(JavaOnlyArray.of("x", "keep")).storagePairs())
        for (invalid in listOf(JavaOnlyArray.of("y"), JavaOnlyArray.of("y", null), JavaOnlyArray.of("y", 1))) {
            val batch = JavaOnlyArray.of(JavaOnlyArray.of("x", "changed"), invalid)
            assertThrows(RuntimeException::class.java) { store.multiSet(batch.storagePairs()) }
        }
        assertThrows(IllegalArgumentException::class.java) {
            store.multiRemove(JavaOnlyArray.of("x", null).storageKeys())
        }
        assertEquals(listOf(listOf("x", "keep")), store.multiGet(listOf("x")))
    }
}
