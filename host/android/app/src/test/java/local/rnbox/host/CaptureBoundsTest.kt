package local.rnbox.host

import org.junit.Assert.*
import org.junit.Test

class CaptureBoundsTest {
    @Test fun pixelBoundsRoundOutAndRejectPartialOrUnboundedTargets() {
        assertEquals(Crop(1, 3, 5, 7), captureBounds(10, 20, 1.6f, 3f, 5.2f, 9.5f))
        assertEquals(Crop(0, 0, 8192, 1024), captureBounds(8192, 1024, 0f, 0f, 8192f, 1024f))
        for (w in listOf(0, 8193, Int.MAX_VALUE)) {
            assertThrows(CaptureFailure::class.java) { captureBounds(w, 20, 0f, 0f, 1f, 1f) }
        }
        assertThrows(CaptureFailure::class.java) { captureBounds(8192, 1025, 0f, 0f, 1f, 1f) }
        for (right in listOf(Float.NaN, Float.POSITIVE_INFINITY, 10.1f, 1f)) {
            assertThrows(CaptureFailure::class.java) { captureBounds(10, 10, 1f, 0f, right, 1f) }
        }
        assertThrows(CaptureFailure::class.java) { captureBounds(10, 10, -0.1f, 0f, 1f, 1f) }
    }

    @Test fun streamNeverExceedsPngBudgetAndLatchesOverflow() {
        val buffer = PngBuffer()
        val block = ByteArray(8192)
        repeat(MAX_PNG / block.size) { buffer.write(block) }
        assertFalse(buffer.overflow)
        buffer.write(42)
        buffer.write(block)
        assertTrue(buffer.overflow)
        assertEquals(MAX_PNG, buffer.size)
        assertEquals(11_184_812, MAX_BASE64)
    }
}
