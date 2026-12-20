package local.rnbox.host

// A mount may enqueue a fragment transaction after this traversal. Allow one
// settling frame and continue only while a View animation still needs drawing.
internal class HiddenFrames {
    private var remaining = 0
    val pending get() = remaining > 0

    fun changed(hidden: Boolean) {
        remaining = if (hidden) LIMIT else 0
    }

    fun stop() { remaining = 0 }

    fun recorded(animating: Boolean): Boolean {
        if (!pending) return false
        if (remaining != LIMIT && !animating) stop() else remaining--
        return pending
    }

    private companion object {
        const val LIMIT = 120 // guard against repeating or stalled animations
    }
}
