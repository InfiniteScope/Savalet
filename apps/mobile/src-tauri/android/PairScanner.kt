package site.infinitescope.savalet.alpha

import android.Manifest
import android.app.Dialog
import android.content.pm.PackageManager
import android.view.Gravity
import android.view.WindowManager
import android.widget.Button
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import com.google.zxing.BarcodeFormat
import com.journeyapps.barcodescanner.CameraPreview
import com.journeyapps.barcodescanner.DecoratedBarcodeView
import com.journeyapps.barcodescanner.DefaultDecoderFactory

private typealias ScanCallback = (String?, String?) -> Unit

/** A single QR-only camera session. No WebView camera permission, image files or external intents. */
internal class PairScanner(private val host: ComponentActivity) {
    private var pending: ScanCallback? = null
    private var active: Dialog? = null
    private val permission = host.registerForActivityResult(ActivityResultContracts.RequestPermission()) { allowed ->
        if (pending != null) {
            if (allowed) open() else finish(reason = "camera_unavailable")
        }
    }

    fun start(callback: ScanCallback) {
        if (pending != null) return callback(null, "pair_busy")
        if (host.isFinishing || host.isDestroyed) return callback(null, "cancelled")
        pending = callback
        try {
            if (host.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) open()
            else permission.launch(Manifest.permission.CAMERA)
        } catch (_: Exception) {
            finish(reason = "camera_unavailable")
        }
    }

    // onPause may be the permission prompt. Close only a visible camera.
    fun close() {
        if (active != null) cancel()
    }

    fun cancel() = finish(reason = "cancelled")

    private fun finish(invitation: String? = null, reason: String? = null) {
        val callback = pending ?: return
        pending = null
        val dialog = active
        active = null
        dialog?.dismiss()
        callback(invitation, reason)
    }

    private fun open() {
        if (host.isFinishing || host.isDestroyed) return cancel()
        try {
            val dialog = Dialog(host, android.R.style.Theme_Black_NoTitleBar)
            active = dialog
            dialog.window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
            val preview = DecoratedBarcodeView(host)
            val chinese = host.resources.configuration.locales[0].language == "zh"
            preview.setStatusText(if (chinese) "对准电脑上的 Savalet 配对码" else "Scan the Savalet pairing code")
            preview.setDecoderFactory(DefaultDecoderFactory(listOf(BarcodeFormat.QR_CODE)))
            preview.barcodeView.addStateListener(object : CameraPreview.StateListener {
                override fun previewSized() = Unit
                override fun previewStarted() = Unit
                override fun previewStopped() = Unit
                override fun cameraClosed() = Unit
                override fun cameraError(error: Exception) {
                    if (active === dialog) finish(reason = "camera_unavailable")
                }
            })
            preview.decodeSingle { result ->
                if (active === dialog) {
                    if (validInvitation(result.text)) finish(invitation = result.text)
                    else finish(reason = "invalid_invitation")
                }
            }
            val back = Button(host).apply {
                text = host.getString(android.R.string.cancel)
                setOnClickListener { dialog.cancel() }
            }
            preview.addView(back, FrameLayout.LayoutParams(-2, -2, Gravity.TOP or Gravity.START))
            dialog.setContentView(preview)
            dialog.setOnDismissListener {
                preview.pause()
                if (active === dialog) cancel()
            }
            dialog.show()
            preview.resume()
        } catch (_: Exception) {
            finish(reason = "camera_unavailable")
        }
    }
}
