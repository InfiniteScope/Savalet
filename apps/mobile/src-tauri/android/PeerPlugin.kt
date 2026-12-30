package site.infinitescope.savalet.alpha

import android.app.Activity
import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.net.Proxy
import java.net.URL
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.net.ssl.HttpsURLConnection

private const val MAX_BYTES = 1048576
private const val KEY_ALIAS = "savalet.peer.v1"
private const val ENCODING = Base64.NO_WRAP or Base64.URL_SAFE or Base64.NO_PADDING
private val tokenFormat = Regex("[A-Za-z0-9_-]{43}")

// Only a random handle crosses into the webview. A paired endpoint, pin and
// bearer are one encrypted record. Keep them separate from the browser cache.
private class Vault(context: Context) {
    private val prefs = context.getSharedPreferences("peer", Context.MODE_PRIVATE)
    private val store get() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    fun save(record: JSONObject) {
        val key = store.getKey(KEY_ALIAS, null) as? SecretKey ?: run {
            val spec = KeyGenParameterSpec.Builder(KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
            KeyGenerator.getInstance("AES", "AndroidKeyStore").apply { init(spec) }.generateKey()
        }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key)
        check(cipher.iv.size == 12)
        val bytes = cipher.iv + cipher.doFinal(record.toString().toByteArray())
        // A non-secret binding allows an explicit local forget when the
        // Keystore is locked. An old page cannot clear a newer pairing.
        check(prefs.edit().putString("sealed", Base64.encodeToString(bytes, ENCODING))
            .putString("owner", owner(record.getString("handle"))).commit())
    }

    fun load(): JSONObject? {
        val encoded = prefs.getString("sealed", null) ?: return null
        val bytes = Base64.decode(encoded, ENCODING)
        val key = store.getKey(KEY_ALIAS, null) as? SecretKey ?: return null
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, bytes, 0, 12))
        return JSONObject(String(cipher.doFinal(bytes, 12, bytes.size - 12), Charsets.UTF_8))
    }

    private fun owner(handle: String) = Base64.encodeToString(
        MessageDigest.getInstance("SHA-256").digest(handle.toByteArray()), ENCODING)

    fun forget(handle: String): Boolean {
        if (!prefs.contains("sealed") && !prefs.contains("owner")) return true
        val expected = prefs.getString("owner", null)
        if (expected != null) {
            if (expected != owner(handle)) return false
        } else if (load()?.getString("handle") != handle) {
            // Pre-release builds lacked an independent handle binding.
            return false
        }
        check(prefs.edit().clear().commit())
        // A temporarily inaccessible key by itself cannot recover the deleted record.
        try { store.deleteEntry(KEY_ALIAS) } catch (_: Exception) { /* no ciphertext remains */ }
        return true
    }
}

private fun result(code: Int, data: JSONObject) =
    JSObject().apply { put("status", code); put("data", data) }

private fun error(code: Int, name: String) = result(code, JSONObject().put("error", name))

@TauriPlugin
class PeerPlugin(activity: Activity) : Plugin(activity) {
    private val host = activity as MainActivity
    private val vault = Vault(activity.applicationContext)

    // Recreating an Activity must not allow a late response to overwrite a
    // newer pairing. No thread is created until the user asks to synchronise.
    companion object {
        private val io = Executors.newSingleThreadExecutor()
        private val busy = AtomicBoolean()
    }

    @Command
    fun request(invoke: Invoke) {
        if (invoke.getArgs().optString("action") == "scan") {
            host.runOnUiThread {
                host.scanner.start { invitation, reason ->
                    invoke.resolve(when {
                        invitation != null -> result(200, JSONObject().put("invitation", invitation))
                        reason == "cancelled" -> error(499, reason)
                        reason == "pair_busy" -> error(409, reason)
                        reason == "invalid_invitation" -> error(400, reason)
                        else -> error(503, "camera_unavailable")
                    })
                }
            }
            return
        }
        if (!busy.compareAndSet(false, true)) {
            invoke.resolve(error(409, "pair_busy"))
            return
        }
        io.execute {
            val reply = try {
                dispatch(invoke.getArgs())
            } catch (_: IllegalArgumentException) {
                error(400, "invalid_request")
            } catch (cause: Exception) {
                if (certificateFailure(cause)) error(495, "certificate_mismatch")
                else error(503, "unavailable")
            } finally {
                busy.set(false)
            }
            invoke.resolve(reply)
        }
    }

    private fun dispatch(input: JSONObject): JSObject {
        val action = input.getString("action")
        val body = input.getJSONObject("body")
        require(action in setOf("pair", "sync", "chat", "forget", "revoke"))
        val pairing = action == "pair"
        val handle = if (pairing) null else input.getString("handle").also { require(tokenFormat.matches(it)) }
        val target = if (handle == null) body else try {
            if (action == "forget") {
                if (!vault.forget(handle)) return error(409, "changed")
                return result(200, JSONObject().put("ok", true))
            }
            // Only a verified peer can report revocation. Key loss, a locked
            // store or a local I/O failure must preserve offline notes.
            val stored = vault.load() ?: return error(503, "vault_unavailable")
            if (stored.getString("handle") != handle) return error(409, "changed")
            stored
        } catch (_: Exception) {
            return error(503, "vault_unavailable")
        }
        val origin = target.getString("origin")
        val pin = target.getString("pin")
        val payload = when (action) {
            "pair" -> {
                val code = body.getString("code")
                val name = body.getString("deviceName")
                require(invitationCode.matches(code) && name.length in 1..64)
                JSONObject().put("code", code).put("deviceName", name)
            }
            "chat" -> body
            "sync" -> {
                if (target.getString("access") == "read" && body.getJSONArray("changes").length() != 0)
                    return error(403, "read_only")
                body
            }
            else -> JSONObject()
        }
        val token = if (pairing) null else target.getString("token")
        val (status, data) = post(origin, pin, action, token, payload)
        if (status != 200) {
            if (handle != null && status == 401) vault.forget(handle)
            return error(status, data.optString("error").takeIf { it.matches(Regex("[a-z_]{1,48}")) } ?: "unavailable")
        }
        if (handle == null) {
            val bearer = data.getString("token")
            val access = data.getString("access")
            check(bearer.matches(tokenFormat) && access in setOf("read", "append"))
            check(data.getString("scope") == "mobile-demo")
            val newHandle = Base64.encodeToString(ByteArray(32).also { SecureRandom().nextBytes(it) }, ENCODING)
            val public = JSONObject().put("deviceId", data.getString("deviceId"))
                .put("libraryId", data.getString("libraryId")).put("scope", "mobile-demo")
                .put("access", access).put("token", newHandle)
            if (data.has("chat")) public.put("chat", data.optBoolean("chat"))
            if (data.optBoolean("chat")) public.put("chatTarget", data.optString("chatTarget"))
            try {
                vault.save(JSONObject().put("handle", newHandle).put("token", bearer)
                    .put("origin", origin).put("pin", pin).put("access", access))
            } catch (_: Exception) {
                return error(507, "vault_save_failed")
            }
            return result(200, public)
        }
        if (action == "chat") return result(200, data)
        if (action == "revoke") {
            check(data.getBoolean("ok"))
            vault.forget(handle)
            return result(200, JSONObject().put("ok", true))
        }
        return result(200, JSONObject().put("cursor", data.getLong("cursor"))
            .put("hasMore", data.getBoolean("hasMore")).put("changes", data.getJSONArray("changes")))
    }
}

private fun post(origin: String, pin: String, action: String, token: String?, body: JSONObject): Pair<Int, JSONObject> {
    val host = localHost(origin)
    val bytes = body.toString().toByteArray()
    require(bytes.size <= MAX_BYTES)
    val conn = URL("$origin/api/mobile/$action").openConnection(Proxy.NO_PROXY) as HttpsURLConnection
    try {
        conn.sslSocketFactory = peerFactory(pin, host)
        conn.instanceFollowRedirects = false
        conn.connectTimeout = 8000
        conn.readTimeout = when (action) {
            "pair" -> 60000
            "chat" -> 105000
            else -> 15000
        }
        conn.useCaches = false
        conn.requestMethod = "POST"
        conn.setRequestProperty("Content-Type", "application/json")
        if (token != null) conn.setRequestProperty("Authorization", "Bearer $token")
        conn.doOutput = true
        conn.setFixedLengthStreamingMode(bytes.size)
        conn.outputStream.use { it.write(bytes) }
        val status = conn.responseCode
        val stream = if (status == 200) conn.inputStream else conn.errorStream
        val data = stream?.use { source ->
            val output = ByteArrayOutputStream()
            val buffer = ByteArray(8192)
            while (true) {
                val count = source.read(buffer)
                if (count < 0) break
                check(output.size() + count <= MAX_BYTES)
                output.write(buffer, 0, count)
            }
            JSONObject(output.toString("UTF-8"))
        } ?: JSONObject()
        return Pair(status, data)
    } finally {
        conn.disconnect()
    }
}
