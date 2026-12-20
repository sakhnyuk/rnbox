package local.rnbox.host

import org.json.JSONObject

// One instance per runtime. The native module queue and the main looper share this lock.
internal class SessionStorage private constructor(
    private val data: MutableMap<String, String>,
    private val snapshotOf: Any?,
) {
    constructor() : this(mutableMapOf(), null)

    // Identity distinguishes both unrelated sessions and writes that restore the same value.
    private var version = Any()
    private var closed = false

    @Synchronized fun snapshot(): SessionStorage {
        check(!closed)
        return SessionStorage(data.toMutableMap(), version)
    }

    // Check and revoke in the same critical section, before swapping ReactHosts.
    @Synchronized fun retireFor(candidate: SessionStorage): Boolean {
        if (closed || candidate.snapshotOf !== version) return false
        close()
        return true
    }

    @Synchronized fun close() {
        closed = true
        data.clear()
    }

    @Synchronized fun multiGet(keys: List<String>): List<List<String?>> {
        check(!closed)
        return keys.map { listOf(it, data[it]) }
    }

    @Synchronized fun getAllKeys(): List<String> {
        check(!closed)
        return data.keys.toList()
    }

    @Synchronized fun multiSet(pairs: List<Pair<String, String>>) {
        check(!closed)
        if (pairs.isEmpty()) return
        data.putAll(pairs)
        version = Any()
    }

    @Synchronized fun multiRemove(keys: List<String>) {
        check(!closed)
        if (keys.isEmpty()) return
        keys.forEach { data.remove(it) }
        version = Any()
    }

    @Synchronized fun clear() {
        check(!closed)
        data.clear()
        version = Any()
    }

    @Synchronized fun multiMerge(pairs: List<Pair<String, String>>) {
        check(!closed)
        if (pairs.isEmpty()) return
        // Stage the entire batch, including repeated keys. A parse error rolls it all back.
        val updates = mutableMapOf<String, String>()
        for ((key, value) in pairs) {
            val old = updates[key] ?: data[key]
            // Like AsyncLocalStorageUtil in 2.2.0, a missing key takes the input verbatim.
            updates[key] = if (old == null) value else merge(JSONObject(old), JSONObject(value)).toString()
        }
        data.putAll(updates)
        version = Any()
    }

    private fun merge(target: JSONObject, patch: JSONObject): JSONObject {
        for (key in patch.keys()) {
            val child = target.optJSONObject(key)
            val value = patch.get(key)
            if (child != null && value is JSONObject) merge(child, value)
            else target.put(key, value)
        }
        return target
    }
}
