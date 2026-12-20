package local.rnbox.host

import androidx.fragment.app.FragmentActivity
import android.graphics.Bitmap
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.view.PixelCopy
import android.view.ViewGroup
import android.view.View
import android.view.ViewTreeObserver
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import org.json.JSONObject

// One reservation across Activity recreation, reconnect and all Hermes runtimes.
// PixelCopy cannot be interrupted. Never recycle its destination or acknowledge
// a terminal result until the platform has handed the bitmap back.
internal class PixelRead(
    private val activity: FragmentActivity,
    private val root: ViewGroup,
    private val surface: WindowSurface,
    private val command: Command,
    private val target: View?,
) : WindowRead {
    private companion object {
        val reserved = AtomicBoolean()
        val encoder = Executors.newSingleThreadExecutor()
    }

    private val main = Handler(Looper.getMainLooper())
    private lateinit var verify: () -> Unit
    private lateinit var complete: (Result<JSONObject>) -> Unit
    private var geometry: WindowGeometry? = null
    private var previous: Bitmap? = null
    private var observing: ViewTreeObserver? = null
    private var commit: Runnable? = null
    private var held = false
    private var encoding = false
    private var copying = false
    @Volatile private var stopped = false
    private var onDrain: (() -> Unit)? = null
    private val draw = ViewTreeObserver.OnPreDrawListener {
        // Check intervening draws too. A dialog or protected input may be
        // installed and removed before the copy callback reaches the UI thread.
        guard { validate() }
        true
    }
    private val requestFrame = Runnable(::awaitFrame)

    private fun awaitFrame() {
        guard {
            validate()
            if (root.isLayoutRequested) return@guard root.postOnAnimation(requestFrame)
            val callback = Runnable {
                commit = null
                guard {
                    verify()
                    validate()
                    if (root.isLayoutRequested) root.postOnAnimation(requestFrame) else copy()
                }
            }
            commit = callback
            checkNotNull(observing).registerFrameCommitCallback(callback)
            root.invalidate()
        }
    }

    override fun start(verify: () -> Unit, complete: (Result<JSONObject>) -> Unit) {
        this.verify = verify
        this.complete = complete
        if (!reserved.compareAndSet(false, true))
            throw CaptureFailure("WINDOW_BUSY", "Previous frame still being drained")
        held = true
        guard {
            geometry = surface.measure(target)
            val crop = checkNotNull(geometry).crop
            // Two ARGB frames, bounded encoding and transport buffers, heap margin.
            val budget = crop.width.toLong() * crop.height * 8 + 16L * 1024 * 1024 +
                if (command.op == "frame") 0L else MAX_PNG + 5L * MAX_BASE64
            if (!activity.hasHeadroom(budget)) throw CaptureFailure("HOST_ERROR", "Insufficient capture memory")
            observing = root.viewTreeObserver.also { it.addOnPreDrawListener(draw) }
            root.postOnAnimation(requestFrame)
        }
    }

    override fun validate() {
        if (surface.measure(target) != geometry)
            throw CaptureFailure(if (target == null) "STALE_TREE" else "STALE_REF", "Window geometry changed")
    }

    private fun copy() {
        val region = checkNotNull(geometry).source()
        val bitmap = Bitmap.createBitmap(region.width(), region.height(), Bitmap.Config.ARGB_8888)
        copying = true
        try {
            PixelCopy.request(activity.window, region, bitmap, { status ->
                copying = false
                if (stopped) {
                    bitmap.recycle()
                    drain()
                } else {
                    var taken = false
                    try {
                        guard {
                            if (status != PixelCopy.SUCCESS) throw CaptureFailure("HOST_ERROR", "PixelCopy failed ($status)")
                            verify()
                            validate()
                            val first = previous
                            if (first == null) {
                                previous = bitmap
                                root.postOnAnimation(requestFrame)
                            } else {
                                previous = null
                                compare(first, bitmap)
                            }
                            taken = true
                        }
                    } finally {
                        if (!taken) bitmap.recycle()
                    }
                }
            }, main)
        } catch (e: Throwable) {
            copying = false
            bitmap.recycle()
            throw e
        }
    }

    private fun compare(first: Bitmap, second: Bitmap) {
        val image = checkNotNull(geometry)
        encoder.execute {
            val result = try {
                when {
                    stopped || !first.sameAs(second) -> Result.success(null)
                    command.op == "frame" -> Result.success(command.success())
                    else -> {
                        val output = PngBuffer()
                        val success = second.compress(Bitmap.CompressFormat.PNG, 100, output)
                        if (output.overflow) unsupported("PNG exceeds 8 MiB")
                        check(success && output.size > 0)
                        val png = Base64.encodeToString(output.bytes, 0, output.size, Base64.NO_WRAP)
                        Result.success(command.success().put("image", image.image(command)).put("png", png))
                    }
                }
            } catch (error: CaptureFailure) {
                Result.failure(error)
            } catch (_: Exception) {
                Result.failure(CaptureFailure("HOST_ERROR", "Cannot encode window pixels"))
            } catch (_: OutOfMemoryError) {
                Result.failure(CaptureFailure("HOST_ERROR", "Insufficient PNG memory"))
            } finally {
                first.recycle()
                second.recycle()
            }
            main.post {
                encoding = false
                if (stopped) drain() else guard {
                    verify()
                    validate()
                    val response = result.getOrThrow()
                    if (response == null) root.postOnAnimation(requestFrame) else complete(Result.success(response))
                }
            }
        }
        encoding = true
    }

    private fun guard(block: () -> Unit) {
        if (stopped) return
        try {
            block()
        } catch (e: Exception) {
            complete(Result.failure(e))
        } catch (_: OutOfMemoryError) {
            complete(Result.failure(CaptureFailure("HOST_ERROR", "Insufficient bitmap memory")))
        }
    }

    override fun stop(drained: () -> Unit) {
        stopped = true
        root.removeCallbacks(requestFrame)
        observing?.takeIf { it.isAlive }?.let { observer ->
            observer.removeOnPreDrawListener(draw)
            commit?.let { observer.unregisterFrameCommitCallback(it) }
        }
        previous?.recycle()
        previous = null
        onDrain = drained
        if (!copying && !encoding) drain()
    }

    private fun drain() {
        if (held) reserved.set(false)
        held = false
        val callback = onDrain
        onDrain = null
        callback?.invoke()
    }
}
