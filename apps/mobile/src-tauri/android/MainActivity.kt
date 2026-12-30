package site.infinitescope.savalet.alpha

import android.os.Bundle
import android.net.Uri
import android.view.View
import android.view.WindowManager
import android.webkit.WebMessage
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
    internal val scanner = PairScanner(this)
    private var appView: WebView? = null

    override fun onWebViewCreate(webView: WebView) {
        super.onWebViewCreate(webView)
        appView = webView
    }

    // Send JSON as data, never as executable JavaScript. The target origin
    // binds queued messages to the packaged Tauri page even during navigation.
    internal fun sendFrame(message: String, stream: PeerStream) {
        runOnUiThread {
            if (stream.cancelled.get() || isFinishing || isDestroyed) return@runOnUiThread
            val view = appView ?: return@runOnUiThread
            val uri = Uri.parse(view.url ?: return@runOnUiThread)
            if (uri.authority == "tauri.localhost" && (uri.scheme == "http" || uri.scheme == "https")) {
                view.postWebMessage(WebMessage(message), Uri.parse("${uri.scheme}://tauri.localhost"))
            }
        }
    }

    override fun onPause() {
        scanner.close()
        super.onPause()
    }

    override fun onDestroy() {
        appView = null
        PeerPlugin.detach(this)
        scanner.cancel()
        super.onDestroy()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        // WebView 133 reports zero CSS safe-area on 3-button navigation.
        // Inset the native parent once, then consume the insets so a newer
        // WebView doesn't reserve the same space again.
        @Suppress("DEPRECATION")
        window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
        val content = findViewById<View>(android.R.id.content)
        ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
            val safe = insets.getInsets(WindowInsetsCompat.Type.systemBars() or
                WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
            view.setPadding(safe.left, safe.top, safe.right, safe.bottom)
            WindowInsetsCompat.CONSUMED
        }
        ViewCompat.requestApplyInsets(content)
    }
}
