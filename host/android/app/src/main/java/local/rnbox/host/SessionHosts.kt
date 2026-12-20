package local.rnbox.host

import java.util.concurrent.CopyOnWriteArrayList

// Each ReactHost owns a separate JS queue. Only that queue can resolve the host.
// Reads, including UI calls from Screens, never wait for JS or for a lifecycle operation.
internal class SessionHosts<T : Any> {
    private class Binding<T>(val host: T, val onQueue: () -> Boolean)
    private val bindings = CopyOnWriteArrayList<Binding<T>>()

    val current: T?
        get() = bindings.singleOrNull { it.onQueue() }?.host

    fun <R> load(host: T, onQueue: () -> Boolean, start: () -> R): R {
        val binding = Binding(host, onQueue)
        bindings.add(binding)
        try {
            return start()
        } catch (error: Throwable) {
            bindings.remove(binding)
            throw error
        }
    }

    fun release(host: T) {
        bindings.removeIf { it.host === host }
    }
}
