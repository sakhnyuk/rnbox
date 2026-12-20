package local.rnbox.host

import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.json.JSONException
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class SessionStorageTest {
    private val store = SessionStorage()

    @Test fun batchesPreserveOrderDuplicatesAndMissingValues() {
        store.multiSet(listOf("a" to "one", "b" to "", "a" to "last"))
        assertEquals(
            listOf(listOf("a", "last"), listOf("?", null), listOf("b", ""), listOf("a", "last")),
            store.multiGet(listOf("a", "?", "b", "a")),
        )
        store.multiRemove(listOf("b", "b", "?"))
        assertEquals(listOf("a"), store.getAllKeys())
        store.clear()
        assertTrue(store.getAllKeys().isEmpty())
    }

    @Test fun recursiveMergeReplacesArraysAndKeepsNull() {
        store.multiMerge(listOf(
            "x" to """{"child":{"a":1,"b":[0,1]},"z":"old"}""",
            "x" to """{"child":{"b":[2],"c":true},"z":null}""",
            "raw" to "not JSON",
        ))
        val values = store.multiGet(listOf("x", "raw"))
        val result = JSONObject(values[0][1]!!)
        val child = result.getJSONObject("child")
        assertEquals(1, child.getInt("a"))
        assertEquals("[2]", child.getJSONArray("b").toString())
        assertTrue(child.getBoolean("c"))
        assertEquals(JSONObject.NULL, result.get("z"))
        assertEquals("not JSON", values[1][1])
    }

    @Test fun failedMergeRollsBackTheBatchAndDoesNotInvalidateSnapshot() {
        store.multiSet(listOf("x" to "{}"))
        val next = store.snapshot()
        assertThrows(JSONException::class.java) {
            store.multiMerge(listOf("y" to "1", "x" to """{"a":1}""", "x" to "[]"))
        }
        assertEquals(listOf(listOf("x", "{}"), listOf("y", null)), store.multiGet(listOf("x", "y")))
        assertTrue(store.retireFor(next))
    }

    @Test fun everyWriteConflictsEvenWhenTheValueIsRestored() {
        store.multiSet(listOf("x" to "{}"))
        assertFalse(store.retireFor(SessionStorage().snapshot()))
        val beforeSet = store.snapshot()
        store.multiSet(listOf("x" to "changed", "x" to "{}"))
        assertFalse(store.retireFor(beforeSet))
        val beforeMerge = store.snapshot()
        store.multiMerge(listOf("x" to """{"ok":true}"""))
        assertFalse(store.retireFor(beforeMerge))
        val beforeRemove = store.snapshot()
        store.multiRemove(listOf("x"))
        assertFalse(store.retireFor(beforeRemove))
        store.multiSet(listOf("y" to "old"))
        val beforeClear = store.snapshot()
        store.clear()
        assertFalse(store.retireFor(beforeClear))
    }

    @Test fun concurrentMergesDoNotLoseFields() {
        val pool = Executors.newFixedThreadPool(4)
        val start = CountDownLatch(1)
        try {
            val tasks = (1..40).map { index ->
                pool.submit {
                    start.await()
                    store.multiMerge(listOf("shared" to """{"key$index":$index}"""))
                }
            }
            start.countDown()
            tasks.forEach { it.get(5, TimeUnit.SECONDS) }
            val result = JSONObject(store.multiGet(listOf("shared")).single()[1]!!)
            for (index in 1..40) assertEquals(index, result.getInt("key$index"))
        } finally {
            pool.shutdownNow()
        }
    }
}
