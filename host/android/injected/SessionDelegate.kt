package local.rnbox.host

import android.content.Intent
import android.content.res.Configuration
import android.os.Bundle
import android.view.KeyEvent
import com.facebook.react.ReactActivity
import com.facebook.react.ReactActivityDelegate
import com.facebook.react.modules.core.PermissionListener

// ReactActivity creates its delegate in the constructor. Only the separate session
// activity uses this one. No singleton ReactDelegate exists to receive callbacks.
internal class SessionDelegate(activity: ReactActivity) : ReactActivityDelegate(activity, null) {
    override fun onCreate(savedInstanceState: Bundle?) {}
    override fun onResume() {}
    override fun onPause() {}
    override fun onDestroy() {}
    override fun onNewIntent(intent: Intent?) = false
    override fun onBackPressed() = false
    override fun onUserLeaveHint() {}
    override fun onWindowFocusChanged(hasFocus: Boolean) {}
    override fun onConfigurationChanged(newConfig: Configuration) {}
    override fun onKeyDown(keyCode: Int, event: KeyEvent) = false
    override fun onKeyLongPress(keyCode: Int, event: KeyEvent) = false
    override fun onKeyUp(keyCode: Int, event: KeyEvent) = false
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {}
    override fun getCurrentReactContext() = null

    override fun requestPermissions(permissions: Array<out String>, requestCode: Int, listener: PermissionListener?) {
        // No session ownership for permission results across independent runtimes.
        val denied = IntArray(permissions.size) { android.content.pm.PackageManager.PERMISSION_DENIED }
        listener?.onRequestPermissionsResult(requestCode, Array(permissions.size) { permissions[it] }, denied)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {}
}
