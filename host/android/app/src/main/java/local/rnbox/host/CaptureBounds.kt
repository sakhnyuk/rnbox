package local.rnbox.host

import java.io.OutputStream
import org.json.JSONObject
import kotlin.math.ceil
import kotlin.math.floor

internal const val MAX_PNG = 8 * 1024 * 1024
internal const val MAX_BASE64 = ((MAX_PNG + 2) / 3) * 4
internal const val MAX_MESSAGE = 16 * 1024 * 1024

internal data class Crop(val x: Int, val y: Int, val width: Int, val height: Int) {
    fun json(): JSONObject = JSONObject().put("x", x).put("y", y).put("width", width).put("height", height)
}

internal fun captureBounds(w: Int, h: Int, left: Float, top: Float, right: Float, bottom: Float): Crop {
    if (w !in 1..8192 || h !in 1..8192 || w.toLong() * h > 8_388_608)
        unsupported("Root exceeds capture dimensions")
    if (!(left >= 0 && top >= 0 && left < right && top < bottom && right <= w && bottom <= h))
        unsupported("Component clipped or outside the session")
    val x = floor(left).toInt()
    val y = floor(top).toInt()
    return Crop(x, y, ceil(right).toInt() - x, ceil(bottom).toInt() - y)
}

// Android's PNG encoder can translate a write exception into false. Latch
// overflow as well, so a partial stream can never be sent as an image.
internal class PngBuffer : OutputStream() {
    val bytes = ByteArray(MAX_PNG)
    var size = 0
        private set
    var overflow = false
        private set

    override fun write(value: Int) {
        if (size == bytes.size) overflow = true else bytes[size++] = value.toByte()
    }

    override fun write(source: ByteArray, offset: Int, length: Int) {
        if (length > bytes.size - size) {
            overflow = true
            return
        }
        source.copyInto(bytes, size, offset, offset + length)
        size += length
    }
}
