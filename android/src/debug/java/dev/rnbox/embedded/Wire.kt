package dev.rnbox.embedded

import com.google.gson.*
import com.google.gson.stream.JsonReader
import com.google.gson.stream.JsonToken
import java.io.StringReader
import java.util.UUID

internal const val VERSION = 7
internal const val FRAME = 1048576
internal const val INSPECTOR = 262144
internal const val MAX_SAFE = 9007199254740991L
internal typealias Obj = JsonObject

internal class Refusal(val code: String) : RuntimeException()
internal fun refuse(code: String): Nothing = throw Refusal(code)
internal fun checkWire(ok: Boolean, code: String = "INVALID_REQUEST") {
    if (!ok) refuse(code)
}
internal fun uuid() = UUID.randomUUID().toString()
internal fun obj(vararg fields: Pair<String, Any?>) = Obj().apply {
    for ((k, v) in fields) when (v) {
        null -> continue
        is JsonElement -> add(k, v)
        is String -> addProperty(k, v)
        is Boolean -> addProperty(k, v)
        is Number -> addProperty(k, v)
        else -> refuse("HOST_ERROR")
    }
}
internal fun Obj.exact(vararg fields: String) = checkWire(keySet() == fields.toSet())
internal fun Obj.child(k: String) = get(k) as? Obj ?: refuse("INVALID_REQUEST")
internal fun Obj.str(k: String) = get(k)?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isString }
    ?.asString ?: refuse("INVALID_REQUEST")
internal fun Obj.bool(k: String) = get(k)?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isBoolean }
    ?.asBoolean ?: refuse("INVALID_REQUEST")
internal fun Obj.num(k: String, range: LongRange = 1L..MAX_SAFE): Long {
    val n = get(k)?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isNumber }
        ?.asString?.toLongOrNull() ?: refuse("INVALID_REQUEST")
    checkWire(n in range)
    return n
}
internal fun Obj.id(k: String) = str(k).also {
    checkWire(it.length == 36 && UUID.fromString(it).toString().equals(it, true))
}
internal fun Obj.hex(k: String) = str(k).also { checkWire(it.matches(Regex("[0-9a-f]{64}"))) }
internal fun Obj.array(k: String) = get(k) as? JsonArray ?: refuse("INVALID_REQUEST")
internal fun Obj.names(k: String, max: Int = 64): List<String> {
    val a = array(k)
    checkWire(a.size() <= max)
    return a.map {
        checkWire(it.isJsonPrimitive && it.asJsonPrimitive.isString)
        it.asString
    }.also { checkWire(it.size == it.distinct().size) }
}
internal fun Obj.version() = checkWire(num("version") == VERSION.toLong(), "VERSION_MISMATCH")
internal fun Obj.bytes(limit: Int = FRAME) = toString().toByteArray().also { checkWire(it.size <= limit, "TOO_LARGE") }

// Never accept duplicate properties or rely on JsonPrimitive's string/number coercion.
private fun JsonReader.value(depth: Int): JsonElement {
    checkWire(depth <= 64)
    return when (peek()) {
        JsonToken.BEGIN_OBJECT -> Obj().also { o ->
            beginObject()
            while (hasNext()) {
                val key = nextName()
                checkWire(!o.has(key))
                o.add(key, value(depth + 1))
            }
            endObject()
        }
        JsonToken.BEGIN_ARRAY -> JsonArray().also { a ->
            beginArray()
            while (hasNext()) a.add(value(depth + 1))
            endArray()
        }
        JsonToken.STRING -> JsonPrimitive(nextString())
        JsonToken.BOOLEAN -> JsonPrimitive(nextBoolean())
        JsonToken.NUMBER -> {
            val text = nextString()
            checkWire(text.length <= 64)
            text.toLongOrNull()?.let { JsonPrimitive(it) } ?: JsonPrimitive(text.toDouble().also { checkWire(it.isFinite()) })
        }
        JsonToken.NULL -> { nextNull(); JsonNull.INSTANCE }
        else -> refuse("INVALID_REQUEST")
    }
}
internal fun parse(text: String, limit: Int = FRAME): Obj {
    checkWire(text.length <= limit && text.toByteArray().size <= limit, "TOO_LARGE")
    return JsonReader(StringReader(text)).use {
        it.strictness = Strictness.STRICT
        val o = it.value(0)
        checkWire(it.peek() == JsonToken.END_DOCUMENT)
        o as? Obj ?: refuse("INVALID_REQUEST")
    }
}

internal val nativeOps = setOf("inspect", "press", "fill")
internal val operations = nativeOps + setOf("owners", "react", "network", "profile", "logs", "errors")
internal fun Obj.scope() = obj("connectionId" to id("connectionId"), "runtime" to id("runtime"))

internal fun connected(frame: Obj, projectId: String, runtime: String): Obj {
    frame.exact("version", "type", "binding")
    frame.version()
    checkWire(frame.str("type") == "connected")
    val binding = frame.child("binding")
    binding.exact("projectId", "targetId", "runtime", "connectionId")
    binding.id("targetId")
    binding.id("connectionId")
    checkWire(binding.hex("projectId") == projectId && binding.id("runtime") == runtime, "STALE_TARGET")
    return binding
}
