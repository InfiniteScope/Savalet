package site.infinitescope.savalet.alpha

import android.content.Intent
import java.util.UUID
import org.json.JSONObject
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

    // Only explicit text shares. No file URIs, clipboard reads, link previews
    // or persistence until the user has seen and saved the editable draft.
    private val shares = ArrayDeque<JSONObject>()
    internal fun nextShare(ack: String?): JSONObject {
        if (ack != null && shares.firstOrNull()?.optString("id") == ack) shares.removeFirst()
        return shares.firstOrNull() ?: JSONObject()
    }
    private fun receiveShare(incoming: Intent?) {
        if (incoming?.action != Intent.ACTION_SEND || incoming.type != "text/plain") return
        val share = runCatching {
            val text = incoming.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()?.trim().orEmpty()
            if (text.isEmpty()) return
            JSONObject().put("id", UUID.randomUUID().toString())
                .put("text", text.take(16000)).put("truncated", text.length > 16000)
                .put("subject", incoming.getStringExtra(Intent.EXTRA_SUBJECT)?.take(256).orEmpty())
        }.getOrNull() ?: return
        if (shares.size < 8) shares.addLast(share)
        val view = appView ?: return
        val uri = Uri.parse(view.url ?: return)
        if (uri.authority == "tauri.localhost" && (uri.scheme == "http" || uri.scheme == "https")) {
            view.postWebMessage(WebMessage("savalet-share"), Uri.parse(uri.scheme + "://tauri.localhost"))
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        receiveShare(intent)
    }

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
        if (savedInstanceState == null) receiveShare(intent)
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
