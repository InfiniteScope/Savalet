use serde_json::{Value, json};
use tauri::{
    AppHandle, Manager, Wry,
    plugin::{Builder, PluginHandle},
};

struct Peer(PluginHandle<Wry>);

#[tauri::command]
async fn mobile_request(
    app: AppHandle,
    action: String,
    body: Value,
    handle: Option<String>,
) -> Value {
    let valid = match action.as_str() {
        "scan" => handle.is_none() && body.as_object().is_some_and(|map| map.is_empty()),
        "pair" => handle.is_none() && body.is_object(),
        "confirm" => handle.is_some() && body.as_object().is_some_and(|map| map.is_empty()),
        "sync" | "chat" => handle.is_some() && body.is_object(),
        "revoke" | "forget" => handle.is_some(),
        _ => false,
    };
    if !valid {
        return json!({"status": 400, "data": {"error": "invalid_request"}});
    }
    let args = json!({"action": action, "body": body, "handle": handle});
    app.state::<Peer>()
        .0
        .run_mobile_plugin_async("request", args)
        .await
        .unwrap_or_else(|_| json!({"status":503, "data":{"error":"unavailable"}}))
}

pub fn start() {
    tauri::Builder::default()
        .plugin(
            Builder::<Wry>::new("peer")
                .setup(|app, api| {
                    let handle = api.register_android_plugin(
                        "site.infinitescope.savalet.alpha",
                        "PeerPlugin",
                    )?;
                    app.manage(Peer(handle));
                    Ok(())
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![mobile_request])
        .run(tauri::generate_context!())
        .expect("unable to start Savalet");
}
