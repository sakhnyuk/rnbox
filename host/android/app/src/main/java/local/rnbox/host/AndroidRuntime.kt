@file:OptIn(
    com.facebook.react.common.annotations.UnstableReactNativeAPI::class,
    com.facebook.react.common.annotations.FrameworkAPI::class,
)

package local.rnbox.host

import androidx.fragment.app.FragmentActivity
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.fragment.app.Fragment
import androidx.lifecycle.Lifecycle
import com.facebook.react.ReactInstanceEventListener
import com.facebook.react.bridge.JSBundleLoader
import com.facebook.react.bridge.JSBundleLoaderDelegate
import com.facebook.react.bridge.ReactContext
import com.facebook.react.defaults.DefaultComponentsRegistry
import com.facebook.react.defaults.DefaultReactHostDelegate
import com.facebook.react.defaults.DefaultTurboModuleManagerDelegate
import com.facebook.react.devsupport.HMRClient
import com.facebook.react.fabric.ComponentFactory
import com.facebook.react.runtime.ReactHostImpl
import com.facebook.react.runtime.hermes.HermesInstance
import com.facebook.react.views.textinput.ReactEditText
import com.facebook.react.views.view.ReactViewGroup
import java.io.File
import java.io.IOException
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response

// react-native-screens discovers the child FragmentManager via the nearest parent fragment.
class SurfaceFragment : Fragment() {
    lateinit var root: ViewGroup
    internal val container get() = view as? SurfaceContainer

    override fun onCreateView(inflater: LayoutInflater, container: ViewGroup?, state: Bundle?): View =
        SurfaceContainer(requireContext(), root)

    override fun onDestroyView() {
        container?.close()
        super.onDestroyView()
    }
}

internal class AndroidRuntime(
    private val activity: FragmentActivity,
    private val services: SessionServices,
    private val stage: FrameLayout,
    private val status: View,
    private val client: OkHttpClient,
    private val spec: BundleSpec,
    private val storage: SessionStorage,
    private val diagnostics: RuntimeDiagnostics,
) : SessionRuntime, ReactInstanceEventListener {
    private val main = Handler(Looper.getMainLooper())
    override val tools = DevToolsChannel { json ->
        check(!disposed && !failed)
        val context = checkNotNull(host?.currentReactContext)
        checkNotNull(context.getJSModule(RNBoxDevTools::class.java)).request(json)
    }
    private val fragment = SurfaceFragment()
    private var download: Call? = null
    private var bundle: File? = null
    private var host: ReactHostImpl? = null
    private var ready: ((String?) -> Unit)? = null
    private var hmrStarted = false
    private var disposed = false
    override var failureReason: String? = null
        private set
    override val failed get() = failureReason != null

    private companion object {
        // Serialize RN lifecycle work, including screens' process-wide JNI teardown.
        // Hermes and the JS queues are still private to each ReactHost.
        val lifecycleExecutor = ThreadPoolExecutor(0, 1, 5, TimeUnit.SECONDS, LinkedBlockingQueue<Runnable>())
    }

    override fun start(deadline: Long, complete: (String?) -> Unit) {
        if (!activity.hasHeadroom(16L * 1024 * 1024)) return complete("Insufficient memory for another runtime")
        ready = complete
        // Metro can close idle HTTP sockets between resets. Each bundle gets a fresh connection.
        val request = Request.Builder().url(spec.url).header("Connection", "close").build()
        val call = client.newCall(request)
        download = call
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                main.post { fail("Metro connection failed") }
            }

            override fun onResponse(call: Call, response: Response) {
                var partial: File? = null
                val file = try {
                    response.use {
                        if (!it.isSuccessful) throw IOException()
                        val target = File.createTempFile("rnbox-", ".bundle", activity.cacheDir)
                        partial = target
                        target.outputStream().use { output -> it.body!!.byteStream().copyTo(output) }
                        target
                    }
                } catch (_: Exception) {
                    partial?.delete()
                    val reason = if (response.isSuccessful) "Cannot store Metro bundle" else "Metro HTTP ${response.code}"
                    main.post { fail(reason) }
                    return
                }
                main.post {
                    if (disposed) {
                        file.delete()
                        return@post
                    }
                    bundle = file
                    if (SystemClock.elapsedRealtime() >= deadline) {
                        fail("Bundle arrived after deadline")
                        return@post
                    }
                    try {
                        mount(file)
                    } catch (_: Exception) {
                        fail("Cannot mount React surface")
                    }
                }
            }
        })
    }

    private fun mount(file: File) {
        val hosts = services.hosts
        val bundleLoader = JSBundleLoader.createCachedBundleFromNetworkLoader(spec.url, file.absolutePath)
        lateinit var react: ReactHostImpl
        val delegate = DefaultReactHostDelegate(
            jsMainModulePath = spec.uri.path.removePrefix("/").removeSuffix(".bundle"),
            jsBundleLoader = object : JSBundleLoader() {
                override fun loadScript(delegate: JSBundleLoaderDelegate): String {
                    // Reanimated can ask for its host during the first import. Keep the queue
                    // until destroy completes, even after RN clears its ReactInstance reference.
                    val queue = checkNotNull(react.reactQueueConfiguration).getJSQueueThread()
                    return hosts.load(react, queue::isOnThread) { bundleLoader.loadScript(delegate) }
                }
            },
            reactPackages = services.packages().withSessionStorage(storage) + DevToolsPackage(tools, diagnostics),
            jsRuntimeFactory = HermesInstance(),
            turboModuleManagerDelegateBuilder = DefaultTurboModuleManagerDelegate.Builder(),
            exceptionHandler = { main.post { fail("React instance failed") } },
        )
        react = ReactHostImpl(
            activity.applicationContext, delegate,
            ComponentFactory().also { DefaultComponentsRegistry.register(it) },
            bgExecutor = lifecycleExecutor,
            allowPackagerServerAccess = false,
            useDevSupport = false,
        )
        host = react
        react.addReactInstanceEventListener(this)
        val surface = react.createSurface(activity, spec.component, null)
        val root = checkNotNull(surface.view)
        fragment.root = root
        root.visibility = View.INVISIBLE
        root.setOnHierarchyChangeListener(object : ViewGroup.OnHierarchyChangeListener {
            override fun onChildViewAdded(parent: View, child: View) {
                // Leave the Fabric mount transaction before acknowledging or replacing a fragment.
                main.post { mounted() }
            }
            override fun onChildViewRemoved(parent: View, child: View) {}
        })
        activity.supportFragmentManager.beginTransaction()
            .add(stage.id, fragment).commitNowAllowingStateLoss()
        if (activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) resume(true)
        surface.start()
    }

    override fun onReactContextInitialized(context: ReactContext) {
        if (disposed || failed || hmrStarted) return
        fragment.container?.observe(context)
        try {
            checkNotNull(context.getJSModule(HMRClient::class.java)).setup(
                "android", spec.uri.path.removePrefix("/"), spec.uri.host, spec.uri.port, true, "http",
            )
            hmrStarted = true
            mounted()
        } catch (_: Exception) {
            fail("Cannot initialize Fast Refresh")
        }
    }

    private fun mounted() {
        if (disposed || failed || !hmrStarted || fragment.root.childCount == 0) return
        fragment.root.setOnHierarchyChangeListener(null)
        val complete = ready
        ready = null
        complete?.invoke(null)
    }

    private fun fail(reason: String) {
        if (disposed || failed) return
        fragment.container?.close()
        if (ready == null) {
            diagnostics.native("NATIVE_FATAL")
            diagnostics.close()
        }
        failureReason = reason
        tools.fail()
        val complete = ready
        ready = null
        complete?.invoke(reason)
    }

    override fun resume(active: Boolean) {
        val react = host ?: return
        if (failed) return
        if (active) react.onHostResume(activity) {
            if (!disposed && fragment.root.visibility == View.VISIBLE) activity.moveTaskToBack(true)
        } else react.onHostPause(activity)
    }

    override fun back() = !disposed && !failed && fragment.root.isShown &&
        fragment.root.windowVisibility == View.VISIBLE && fragment.root.hasWindowFocus() &&
        host?.onBackPressed() == true

    override fun show(visible: Boolean) {
        val container = checkNotNull(fragment.container)
        if (visible) {
            status.visibility = View.GONE
            container.showRoot(true)
        } else if (fragment.root.visibility == View.VISIBLE) {
            container.showRoot(false)
            status.visibility = View.VISIBLE
        }
    }

    override fun temporaryHideFailure(): String? = try {
        WindowSurface(activity, stage, fragment.root).checkTemporaryHide()
        null
    } catch (e: CaptureFailure) {
        e.reason
    }

    override fun windowRead(command: Command, target: Any?): WindowRead? {
        if (Build.VERSION.SDK_INT < 29 || disposed || failed) return null
        val root = fragment.root
        return PixelRead(activity, root, WindowSurface(activity, stage, root), command, target as View?)
    }

    override fun nodes(): List<NativeNode> {
        check(!failed && !disposed)
        return inspectSurface(fragment.root, checkNotNull(host?.currentReactContext))
    }

    override fun act(view: Any, text: String?): NativeAction? {
        check(!failed && !disposed)
        if (view !is View || !view.isEnabled || !view.isAttachedToWindow) return null
        if (text == null) {
            // RN's focusable ReactViewGroup listener sends topClick. No touch, focus or window change.
            if (view !is ReactViewGroup || !view.isClickable || !view.hasOnClickListeners()) return null
            return if (view.callOnClick()) NativeAction() else null
        }
        if (view !is ReactEditText || view.isPassword()) return null
        val editable = view.text ?: return null
        val before = editable.toString()
        // Run the native filters and RN TextWatcher, without requesting focus or showing the IME.
        editable.replace(0, editable.length, text)
        val after = view.text.toString()
        return NativeAction(changed = before != after, confirmed = after == text)
    }

    override fun dispose(done: (Boolean) -> Unit) {
        disposed = true
        tools.close()
        ready = null
        download?.cancel()
        if (fragment.isAdded) {
            fragment.root.setOnHierarchyChangeListener(null)
            activity.supportFragmentManager.beginTransaction()
                .remove(fragment).commitNowAllowingStateLoss()
        }
        val react = host
        host = null
        if (react == null) {
            bundle?.delete()
            return done(true)
        }
        react.removeReactInstanceEventListener(this)
        // invalidate closes the inspector target. Join the in-flight destroy to await all surfaces.
        react.invalidate()
        val hosts = services.hosts
        react.destroy("RNBox session closed", null) { success ->
            hosts.release(react)
            bundle?.delete()
            main.post { done(success) }
        }
    }
}
