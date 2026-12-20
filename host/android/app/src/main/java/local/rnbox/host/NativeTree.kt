package local.rnbox.host

import java.lang.ref.WeakReference
import org.json.JSONArray
import org.json.JSONObject

internal data class Frame(val x: Float, val y: Float, val width: Float, val height: Float)

internal data class NodeState(
    val tag: Int,
    val parent: Int,
    val role: String,
    val testID: String?,
    val text: String?,
    val visible: Boolean,
    val enabled: Boolean,
    val clickable: Boolean,
    val fabricTag: Int?,
    val sessionVisible: Boolean,
    val occluded: Boolean?,
    val secure: Boolean = false,
    val accessible: Boolean = false,
    val frame: Frame? = null,
    val editable: Boolean = false,
    val accessibilityRole: String? = null,
) {
    fun rejection(): String? = when {
        secure -> "Protected input"
        !enabled -> "Disabled element"
        !sessionVisible -> "Element outside the visible surface"
        fabricTag == null -> "Cannot verify Fabric view"
        occluded == true -> "Another element receives input"
        occluded == null -> "Cannot verify input target"
        else -> null
    }
}

internal class NativeNode(view: Any, val state: NodeState) {
    // A snapshot must not keep a popped screen alive.
    val identity = WeakReference(view)

    fun same(other: NativeNode): Boolean {
        val current = identity.get() ?: return false
        return current === other.identity.get() && state == other.state
    }

    fun json(id: String, owner: JSONObject?, requested: Boolean = false): JSONObject = with(state) {
        val reasons = JSONObject()
        val sources = JSONObject()
        val result = JSONObject().put("elementId", id).put("role", role).put("testID", testID)
            .put("visibility", if (visible) "visible" else "hidden")
            .put("sessionVisibility", if (sessionVisible) "visible" else "hidden")
            .put("enabled", evidence(enabled)).put("accessible", evidence(accessible))
            .put("accessibilityRole", accessibilityRole).put("secure", secure)
            .put("occluded", evidence(occluded)).put("fabricTag", fabricTag)
        if (fabricTag != null) sources.put("fabricTag", "fabric")
        else reasons.put("fabricTag", "No matching mounted Fabric view")
        if (occluded == null) reasons.put("occluded", "Input path not verified")
        if (secure) {
            reasons.put("value", "Protected input")
        } else {
            result.put("text", text)
            if (editable) result.put("value", text)
            if (owner != null) {
                result.put("react", owner)
                sources.put("react", "react")
            } else if (requested) {
                reasons.put("react", if (fabricTag == null) "No mounted Fabric component" else "No owner returned")
            }
        }
        if (frame != null) result.put("frame", JSONObject().put("unit", "dp")
            .put("x", frame.x).put("y", frame.y).put("width", frame.width).put("height", frame.height))
        if (reasons.length() != 0) result.put("reasons", reasons)
        if (sources.length() != 0) result.put("sources", sources)
        result
    }
}

// Prepare independently of publication. Neither late owners nor an expired serialization
// may replace a valid snapshot or consume element IDs.
internal class NativeTree(
    val revision: Long = 0,
    private val serial: Long = 0,
    private val elements: Map<String, NativeNode> = emptyMap(),
) {
    fun matches(current: List<NativeNode>): Boolean {
        val previous = elements.values.iterator()
        return revision != 0L && elements.size == current.size && current.all { it.same(previous.next()) }
    }

    fun matchesAfterShow(current: List<NativeNode>): Boolean {
        if (elements.values.firstOrNull()?.state?.visible != false || elements.size != current.size) return false
        val previous = elements.values.iterator()
        return current.all { visible ->
            val hidden = previous.next()
            val view = hidden.identity.get()
            view != null && view === visible.identity.get() && hidden.state == visible.state.copy(visible = false)
        }
    }

    fun prepare(current: List<NativeNode>): NativeTree {
        if (matches(current)) return this
        var next = serial
        return NativeTree(revision + 1, serial + current.size, current.associateBy { "n${++next}" })
    }

    fun tags(): List<Int> = elements.values.mapNotNull { node ->
        node.state.fabricTag?.takeUnless { node.state.secure }
    }.distinct()

    fun json(react: JSONObject? = null, reason: String? = null): JSONObject {
        val tree = JSONObject().put("source", "native").put("revision", revision)
            .put("windowVisible", evidence(elements.values.firstOrNull()?.state?.visible))
        val owners = mutableMapOf<Int, JSONObject>()
        if (react != null) {
            val list = react.getJSONArray("owners")
            for (i in 0 until list.length()) {
                val owner = list.getJSONObject(i)
                owners[owner.getInt("tag")] = JSONObject().put("components", owner.getJSONArray("components"))
                    .put("reason", owner.opt("reason"))
            }
            val omitted = react.getLong("omitted") + (tags().size - 512).coerceAtLeast(0)
            tree.put("route", react.opt("route")).put("commitSeq", react.getLong("commitSeq"))
                .put("omitted", omitted).put("reactReason", react.opt("reason"))
        }
        if (reason != null) tree.put("reactReason", reason)
        val nodes = JSONArray()
        for ((id, node) in elements) {
            nodes.put(node.json(id, owners[node.state.fabricTag], react != null))
        }
        return tree.put("nodes", nodes)
    }

    fun resolve(ref: ElementRef) = if (ref.revision == revision) elements[ref.elementId] else null
}

private fun evidence(value: Boolean?) = when (value) {
    true -> "yes"
    false -> "no"
    null -> "unknown"
}

internal data class NativeAction(val changed: Boolean? = null, val confirmed: Boolean? = null) {
    fun json(handler: JSONObject? = null): JSONObject {
        val delivered = handler?.getString("handlerDelivered") ?: "unknown"
        val sources = JSONObject().put("nativeConfirmed", "native").put("changeObserved", "native")
        val reasons = JSONObject()
        if (handler != null) sources.put("handlerDelivered", "react")
        if (delivered == "unknown") reasons.put("handlerDelivered", handler?.opt("reason") ?: "No matching handler observed")
        if (changed == null) reasons.put("changeObserved", "No observed change yet")
        if (confirmed == null) reasons.put("nativeConfirmed", "Dispatch does not confirm a native result")
        return JSONObject().put("method", "native").put("handlerDelivered", delivered)
            .put("changeObserved", evidence(changed)).put("nativeConfirmed", evidence(confirmed))
            .put("sources", sources).put("reasons", reasons)
    }
}
