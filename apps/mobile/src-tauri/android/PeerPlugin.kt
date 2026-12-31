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
import org.json.JSONArray
import org.json.JSONObject
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.concurrent.Executors
import java.util.concurrent.Semaphore
import java.util.concurrent.atomic.AtomicReference
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

private const val KEY_ALIAS = "savalet.peer.v1"
private const val ENCODING = Base64.NO_WRAP or Base64.URL_SAFE or Base64.NO_PADDING
private val tokenFormat = Regex("[A-Za-z0-9_-]{43}")

// Only a random handle crosses into the webview. A paired endpoint, pin and
// bearer are one encrypted record. Keep them separate from the browser cache.
private class Vault(context: Context, name: String = "peer") {
    private val prefs = context.getSharedPreferences(name, Context.MODE_PRIVATE)
    private val alias = if (name == "peer") KEY_ALIAS else "$KEY_ALIAS.$name"
    private val store get() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    fun save(record: JSONObject) {
        val key = store.getKey(alias, null) as? SecretKey ?: run {
            val spec = KeyGenParameterSpec.Builder(alias,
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
        val key = store.getKey(alias, null) as? SecretKey ?: throw IllegalStateException("vault_unavailable")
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
        phonePath.forget(handle)
        // A temporarily inaccessible key by itself cannot recover the deleted record.
        try { store.deleteEntry(alias) } catch (_: Exception) { /* no ciphertext remains */ }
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

    // Stored separately from the device credential. A ticket is useful only
    // at /revoke. The token used for reading or chatting is never queued.
    private val pending = Vault(activity.applicationContext, "revocations")
    private fun tickets(): MutableList<JSONObject> {
        val items = pending.load()?.getJSONArray("items") ?: return mutableListOf()
        val now = System.currentTimeMillis()
        return MutableList(items.length()) { items.getJSONObject(it) }
            .filterTo(mutableListOf()) { it.getLong("until") > now }
    }
    private fun storeTickets(items: List<JSONObject>) {
        if (items.isEmpty()) pending.forget("revocations")
        else pending.save(JSONObject().put("handle", "revocations").put("items", JSONArray(items)))
    }

    private fun retire(record: JSONObject): JSObject {
        val handle = record.getString("handle")
        synchronized(vaultLock) {
            val current = vault.load()
            if (current != null && current.optString("handle") != handle) return error(409, "changed")
            val items = tickets()
            val secret = record.getString("revokeToken")
            if (items.none { it.optString("revokeToken") == secret }) {
                if (items.size >= 16) return error(507, "queue_full")
                val ticket = JSONObject()
                for (field in listOf("origin", "origins", "pin", "relayId", "relayHost", "revokeToken", "discover")) {
                    if (record.has(field)) ticket.put(field, record.get(field))
                }
                ticket.put("until", System.currentTimeMillis() + 90L * 86400000)
                items.add(ticket)
                storeTickets(items)
            }
            check(vault.forget(handle))
        }
        active.get()?.second?.cancel()
        return result(200, JSONObject().put("ok", true))
    }

    private fun deliverRevocations(): JSObject {
        // Only the encrypted, device-bound queue determines the destination.
        // Idle foreground checks process one ticket and rotate on failure.
        val item = synchronized(vaultLock) { tickets().firstOrNull() }
            ?: return result(200, JSONObject().put("pending", 0))
        val secret = item.getString("revokeToken")
        val done = try {
            val reply = post(routeOf(item), "revoking", "revoke", secret, "{}".toByteArray(),
                discovery = if (item.optBoolean("discover")) PeerDiscovery.forDevice(host.applicationContext) else null)
            reply.status == 401 || (reply.status == 200 && JSONObject(reply.text).opt("ok") == true)
        } catch (_: Exception) { false }
        val size = synchronized(vaultLock) {
            val items = tickets()
            if (items.removeAll { it.getString("revokeToken") == secret }) {
                if (!done) items.add(item)
                if (items.size > 1 || done) storeTickets(items)
            }
            items.size
        }
        return result(200, JSONObject().put("pending", size))
    }

    // Recreating an Activity must not allow a late response to overwrite a
    // newer pairing. No thread is created until the user asks to synchronise.
    companion object {
        private val io = Executors.newCachedThreadPool()
        private val vaultLock = Any()
        private val mutations = Semaphore(1)
        private val outbox = Semaphore(1)
        private val localRemoval = Semaphore(1)
        private val reads = Semaphore(2)
        private val active = AtomicReference<Pair<MainActivity, PeerStream>?>()

        internal fun detach(host: MainActivity) {
            active.get()?.takeIf { it.first === host }?.second?.cancel()
        }
    }

    @Command
    fun request(invoke: Invoke) {
        val input = invoke.getArgs()
        val action = input.optString("action")
        if (action == "share" || action == "share_ack") {
            host.runOnUiThread {
                val ack = if (action == "share_ack") input.optJSONObject("body")?.optString("id") else null
                invoke.resolve(result(200, host.nextShare(ack)))
            }
            return
        }
        if (action == "scan") {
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
        val handle = input.optString("handle")
        val id = input.optString("requestId")
        if (action == "cancel") {
            active.get()?.second?.takeIf { it.matches(handle, id) }?.cancel()
            invoke.resolve(result(200, JSONObject().put("ok", true)))
            return
        }
        // The relay allows four independent requests. Keep one slot free for
        // chat even while a knowledge page and a permission check are loading.
        val lane = when (action) {
            "deliver_revocations" -> outbox
            "retire", "forget" -> localRemoval
            "knowledge", "profile", "digest" -> reads
            "chat-stream" -> null
            else -> mutations
        }
        val session = if (lane == null) host to PeerStream(handle, id, host::sendFrame) else null
        if (session != null && !active.compareAndSet(null, session) || lane != null && !lane.tryAcquire()) {
            invoke.resolve(if (lane == mutations) error(409, "pair_busy") else error(429, "busy"))
            return
        }
        val stream = session?.second
        io.execute {
            val reply = try {
                dispatch(input, stream)
            } catch (_: StreamCancelled) {
                error(499, "cancelled")
            } catch (_: IllegalArgumentException) {
                error(400, "invalid_request")
            } catch (_: DeliveryUnknown) {
                error(504, if (stream == null) "delivery_unknown" else "stream_interrupted")
            } catch (_: RelayUnavailable) {
                error(503, "relay_unavailable")
            } catch (cause: Exception) {
                if (certificateFailure(cause)) error(495, "certificate_mismatch")
                else error(503, "unavailable")
            } finally {
                lane?.release()
                if (session != null) active.compareAndSet(session, null)
            }
            invoke.resolve(if (stream?.cancelled?.get() == true) error(499, "cancelled") else reply)
        }
    }

    private fun routeOf(target: JSONObject): PeerRoute {
        val origin = target.getString("origin")
        val pin = target.getString("pin")
        // Subsequent calls may never override routing through the request body.
        val addresses = target.optJSONArray("origins")
        if (target.has("origins")) require(addresses != null && addresses.length() in 1..4)
        val origins = if (addresses == null) listOf(origin)
            else List(addresses.length()) { addresses.getString(it) }
        require(origins.first() == origin)
        return PeerRoute(origins, pin, target.optString("relayId"), target.optString("relayHost"),
            legacy = addresses == null || (origins.size == 1 && java.net.URI(origin).port == -1))
    }

    private fun dispatch(input: JSONObject, stream: PeerStream?): JSObject {
        val action = input.getString("action")
        val body = input.getJSONObject("body")
        require(action in setOf("pair", "confirm", "sync", "chat", "chat-stream", "knowledge", "profile", "digest", "transfer", "forget", "revoke", "retire", "deliver_revocations"))
        if (action == "deliver_revocations") return deliverRevocations()
        val pairing = action == "pair"
        val handle = if (pairing) null else input.getString("handle").also { require(tokenFormat.matches(it)) }
        val target = if (handle == null) body else try {
            if (action == "forget") {
                if (!synchronized(vaultLock) { vault.forget(handle) }) return error(409, "changed")
                active.get()?.second?.cancel()
                return result(200, JSONObject().put("ok", true))
            }
            // Only a verified peer can report revocation. Key loss, a locked
            // store or a local I/O failure must preserve offline notes.
            val stored = synchronized(vaultLock) { vault.load() } ?: return error(503, "vault_unavailable")
            if (stored.getString("handle") != handle) return error(409, "changed")
            if (action == "retire") return retire(stored)
            stored
        } catch (_: Exception) {
            return error(503, "vault_unavailable")
        }
        val route = routeOf(target)
        val origins = route.origins
        val origin = origins.first()
        val pin = route.pin
        val payload = when (action) {
            "pair" -> {
                val code = body.getString("code")
                val name = body.getString("deviceName")
                require(invitationCode.matches(code) && name.length in 1..64)
                JSONObject().put("code", code).put("deviceName", name)
            }
            "chat", "chat-stream", "knowledge", "profile", "digest", "transfer" -> body
            "sync" -> {
                if (target.getString("access") == "read" && body.getJSONArray("changes").length() != 0)
                    return error(403, "read_only")
                body
            }
            else -> JSONObject()
        }
        val token = if (pairing) null else target.getString("token")
        val localHandle = handle ?: Base64.encodeToString(ByteArray(32).also { SecureRandom().nextBytes(it) }, ENCODING)
        val response = post(route, localHandle, action, token, payload.toString().toByteArray(), stream,
            discovery = if (!pairing && target.optBoolean("discover")) PeerDiscovery.forDevice(host.applicationContext) else null)
        val status = response.status
        val data = try { JSONObject(response.text) } catch (_: Exception) { throw DeliveryUnknown() }
        fun success(value: JSONObject): JSObject {
            if (pairing || action == "confirm") {
                data.optJSONObject("capabilities")?.let { caps ->
                    value.put("capabilities", JSONObject().put("stream", caps.opt("stream") == true)
                        .put("knowledge", caps.opt("knowledge") == true)
                        .put("autoKnowledge", caps.opt("autoKnowledge") == true)
                        .put("remembered", caps.opt("remembered") == true)
                        .put("profile", caps.opt("profile") == true)
                        .put("digest", caps.opt("digest") == true)
                        .put("upload", caps.opt("upload") == true)
                        .put("agent", caps.opt("agent") == true))
                }
            }
            return result(200, value.put("transport", response.transport))
        }
        if (status != 200 || (stream != null && data.optString("type") == "error")) {
            if (handle != null && status == 401) synchronized(vaultLock) { vault.forget(handle) }
            return error(if (status == 200) 502 else status,
                data.optString("error").takeIf { it.matches(Regex("[a-z_]{1,48}")) } ?: "unavailable")
        }
        if (handle == null) {
            val bearer = data.getString("token")
            val access = data.getString("access")
            check(bearer.matches(tokenFormat) && access in setOf("read", "append"))
            check(data.getString("scope") == "mobile-demo")
            val public = JSONObject().put("deviceId", data.getString("deviceId"))
                .put("libraryId", data.getString("libraryId")).put("scope", "mobile-demo")
                .put("access", access).put("token", localHandle)
            if (data.optBoolean("confirmRequired")) public.put("confirmRequired", true)
            if (data.has("chat")) public.put("chat", data.optBoolean("chat"))
            if (data.optBoolean("chat")) public.put("chatTarget", data.optString("chatTarget"))
            try {
                val record = JSONObject().put("handle", localHandle).put("token", bearer)
                    .put("origin", origin).put("pin", pin).put("access", access)
                    .put("origins", JSONArray(origins))
                    .put("relayId", route.relayId).put("relayHost", route.relayHost)
                data.optString("revokeToken").takeIf { tokenFormat.matches(it) && it != bearer }?.let {
                    record.put("revokeToken", it)
                    public.put("canRetire", true)
                }
                val caps = data.optJSONObject("capabilities")
                record.put("discover", caps?.opt("remembered") == true && caps.has("origins"))
                synchronized(vaultLock) { vault.save(record) }
                active.get()?.second?.cancel()
            } catch (_: Exception) {
                return error(507, "vault_save_failed")
            }
            return success(public)
        }
        if (action in setOf("chat", "chat-stream", "knowledge", "profile", "digest", "transfer")) return success(data)
        if (action == "confirm" || action == "revoke") {
            check(data.getBoolean("ok"))
            if (action == "confirm") {
                // Refresh only routes obtained from the authenticated desktop.
                // The relay, pin and bearer remain the original pairing's.
                val caps = data.optJSONObject("capabilities")
                val next = caps?.optJSONArray("origins")
                if (caps?.opt("remembered") == true && next != null && next.length() in 1..4) {
                    try {
                        val updated = route.refreshOrigins(List(next.length()) { next.getString(it) })
                        if (updated.origins != origins || !target.optBoolean("discover")) synchronized(vaultLock) {
                            val live = vault.load()
                            if (live != null && live.optString("handle") == handle)
                                vault.save(live.put("origin", updated.origins.first())
                                    .put("origins", JSONArray(updated.origins)).put("discover", true))
                        }
                    } catch (_: Exception) { /* Existing authenticated route remains usable. */ }
                }
            }
            if (action == "revoke" && synchronized(vaultLock) { vault.forget(handle) }) {
                active.get()?.second?.cancel()
            }
            return success(JSONObject().put("ok", true))
        }
        return success(JSONObject().put("cursor", data.getLong("cursor"))
            .put("hasMore", data.getBoolean("hasMore")).put("changes", data.getJSONArray("changes")))
    }
}
