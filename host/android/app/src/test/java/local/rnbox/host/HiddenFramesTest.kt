package local.rnbox.host

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class HiddenFramesTest {
    @Test fun mountsCoalesceAndIdleFramesCannotStartWork() {
        val frames = HiddenFrames()
        assertFalse(frames.pending)
        repeat(10) { frames.changed(hidden = true) }
        assertTrue(frames.pending)
        assertTrue(frames.recorded(animating = false))
        assertFalse(frames.recorded(animating = false))
        assertFalse(frames.pending)
        assertFalse(frames.recorded(animating = true))
    }

    @Test fun aDeferredAnimationCanStartOnTheSettlingFrame() {
        val frames = HiddenFrames()
        frames.changed(hidden = true)
        assertTrue(frames.recorded(animating = false))
        repeat(20) { assertTrue(frames.recorded(animating = true)) }
        assertFalse(frames.recorded(animating = false))
    }

    @Test fun repeatingAnimationsExhaustTheirBudgetUntilTheNextChange() {
        val frames = HiddenFrames()
        frames.changed(hidden = true)
        repeat(119) { assertTrue(frames.recorded(animating = true)) }
        assertFalse(frames.recorded(animating = true))
        assertFalse(frames.pending)
        frames.changed(hidden = true)
        assertTrue(frames.pending)
    }

    @Test fun showingOrRetiringOneSessionCancelsOnlyItsOwnFrames() {
        val a = HiddenFrames()
        val b = HiddenFrames()
        a.changed(hidden = true)
        b.changed(hidden = true)
        a.changed(hidden = false)
        assertFalse(a.recorded(animating = true))
        assertTrue(b.recorded(animating = true))
        a.changed(hidden = true)
        b.stop()
        assertFalse(b.recorded(animating = true))
        assertTrue(a.recorded(animating = true))
    }
}
