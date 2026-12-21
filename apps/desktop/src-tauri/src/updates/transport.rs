//! GitHub transport only. Tauri owns the public key, version binding and installation.
use super::{Issue, allowed_asset};
use reqwest::{Client, StatusCode, header};
use semver::Version;
use serde_json::Value;
use std::time::Duration;
use tauri_plugin_updater::{RemoteRelease, RemoteReleaseInner, Update};

#[cfg(test)]
mod tests;

pub(super) const BETA: &str =
    "https://raw.githubusercontent.com/InfiniteScope/Savalet/main/updates/windows-beta.json";
const CONTENTS: &str = "https://api.github.com/repos/InfiniteScope/Savalet/contents/updates/windows-beta.json?ref=main";
const STABLE: &str =
    "https://github.com/InfiniteScope/Savalet/releases/latest/download/latest.json";
const MAX_MANIFEST: usize = 128 * 1024;
const MAX_INSTALLER: usize = 256 * 1024 * 1024;

fn client() -> Result<Client, Issue> {
    Client::builder()
        .https_only(true)
        .user_agent("Savalet-Desktop-Updater")
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(40))
        .build()
        .map_err(|_| Issue::Network)
}

// Reject empty, malformed and wrong-platform responses even for older versions.
// Otherwise the updater's version comparison can turn them into "current".
fn validate(json: &Value) -> Result<Version, Issue> {
    let release: RemoteRelease =
        serde_json::from_value(json.clone()).map_err(|_| Issue::Manifest)?;
    let RemoteReleaseInner::Static { platforms } = release.data else {
        return Err(Issue::Manifest);
    };
    let v = json["version"].as_str().ok_or(Issue::Manifest)?;
    let entry = platforms.get("windows-x86_64").ok_or(Issue::Manifest)?;
    if !release.version.pre.is_empty()
        || !release.version.build.is_empty()
        || release.version.to_string() != v
        || platforms.contains_key("windows-x86_64-nsis")
        || !allowed_asset(&entry.url, v)
        || entry.signature.trim().is_empty()
    {
        return Err(Issue::Manifest);
    }
    Ok(release.version)
}

async fn fetch(client: &Client, endpoint: &str) -> Result<(Version, Value), Issue> {
    let accept = if endpoint == CONTENTS {
        "application/vnd.github.raw+json"
    } else {
        "application/json"
    };
    // Raw GitHub responses can be cached for five minutes after a release.
    let url = if endpoint == BETA {
        format!("{endpoint}?check={}", chrono::Utc::now().timestamp_millis())
    } else {
        endpoint.to_owned()
    };
    let request = client
        .get(url)
        .header(header::ACCEPT, accept)
        .header(header::CACHE_CONTROL, "no-cache")
        .timeout(Duration::from_secs(15));
    let mut response = request.send().await.map_err(|_| Issue::Network)?;
    if response.status() != StatusCode::OK {
        return Err(if response.status().is_server_error() {
            Issue::Network
        } else {
            Issue::Manifest
        });
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| Issue::Network)? {
        if bytes.len() + chunk.len() > MAX_MANIFEST {
            return Err(Issue::Manifest);
        }
        bytes.extend_from_slice(&chunk);
    }
    let json = serde_json::from_slice(&bytes).map_err(|_| Issue::Manifest)?;
    Ok((validate(&json)?, json))
}

pub(super) async fn manifest(
    beta: bool,
    installed: &Version,
    known: Option<&Version>,
) -> Result<Value, Issue> {
    let client = client()?;
    select_manifest(beta, installed, known, |url| fetch(&client, url)).await
}

async fn select_manifest<F: Future<Output = Result<(Version, Value), Issue>>>(
    beta: bool,
    installed: &Version,
    known: Option<&Version>,
    get: impl Fn(&'static str) -> F,
) -> Result<Value, Issue> {
    // An unverified candidate can be corrected by the publisher. Do not pin
    // its version forever, but don't report "current" on a contradictory read.
    let accept = |(version, json): (Version, Value)| {
        if known.is_some() && &version <= installed {
            return Err(Issue::Manifest);
        }
        Ok(json)
    };
    if !beta {
        return accept(get(STABLE).await?);
    }
    let primary = get(BETA).await;
    if let Ok((v, json)) = &primary
        && v > installed
        && known.is_none_or(|prev| v >= prev)
    {
        return Ok(json.clone());
    }
    // The /latest alias excludes prereleases. Cross-check "no update" through
    // the Contents API, which serves the same branch via a different cache.
    let secondary = get(CONTENTS).await;
    let best = match (primary, secondary) {
        (Ok(a), Ok(b)) => {
            if a.0 >= b.0 {
                a
            } else {
                b
            }
        }
        (Ok(a), _) | (_, Ok(a)) => a,
        (Err(first), Err(_)) => {
            // A stable release can still upgrade this client. Its absence cannot
            // tell us that the beta channel is current.
            return match get(STABLE).await {
                Ok(pair) if pair.0 > *installed => accept(pair),
                _ => Err(first),
            };
        }
    };
    if best.0 < *installed {
        return Err(Issue::Manifest);
    }
    accept(best)
}

fn resume_total(value: &str, offset: usize) -> Option<usize> {
    let (range, total) = value.strip_prefix("bytes ")?.split_once('/')?;
    let (start, end) = range.split_once('-')?;
    let total = total.parse::<usize>().ok()?;
    (start.parse::<usize>().ok()? == offset
        && offset < total
        && end.parse::<usize>().ok()? == total - 1)
        .then_some(total)
}

#[derive(Default)]
struct PartialFile {
    bytes: Vec<u8>,
    total: Option<u64>,
    etag: Option<header::HeaderValue>,
}

async fn receive(
    client: &Client,
    url: &tauri::Url,
    file: &mut PartialFile,
    progress: &mut impl FnMut(usize, Option<u64>),
) -> Result<(), Issue> {
    let mut req = client
        .get(url.clone())
        .header(header::ACCEPT, "application/octet-stream")
        .header(header::ACCEPT_ENCODING, "identity")
        .header(header::CACHE_CONTROL, "no-cache");
    let offset = file.bytes.len();
    let resume = offset > 0 && file.etag.is_some();
    if let Some(tag) = file.etag.as_ref().filter(|_| resume) {
        req = req
            .header(header::RANGE, format!("bytes={offset}-"))
            .header(header::IF_RANGE, tag);
    }
    let mut response = req.send().await.map_err(|_| Issue::Network)?;
    let etag = response
        .headers()
        .get(header::ETAG)
        .filter(|tag| tag.as_bytes().starts_with(b"\""))
        .cloned();
    match response.status() {
        StatusCode::OK => {
            // A server ignoring Range sent a fresh file, never append it.
            file.bytes.clear();
            file.etag = etag;
            file.total = response.content_length();
        }
        StatusCode::PARTIAL_CONTENT if resume => {
            let total = response
                .headers()
                .get(header::CONTENT_RANGE)
                .and_then(|h| h.to_str().ok())
                .and_then(|v| resume_total(v, offset))
                .map(|n| n as u64);
            if total.is_none() || etag != file.etag || file.total.is_some_and(|n| Some(n) != total)
            {
                *file = PartialFile::default();
                return Err(Issue::Network);
            }
            file.total = total;
        }
        StatusCode::RANGE_NOT_SATISFIABLE if resume => {
            *file = PartialFile::default();
            return Err(Issue::Network);
        }
        status
            if status.is_server_error()
                || matches!(
                    status,
                    StatusCode::REQUEST_TIMEOUT | StatusCode::TOO_MANY_REQUESTS
                ) =>
        {
            return Err(Issue::Network);
        }
        _ => return Err(Issue::Download),
    }
    let PartialFile { bytes, total, .. } = file;
    if total.is_some_and(|size| size > MAX_INSTALLER as u64) {
        return Err(Issue::Download);
    }
    while let Some(chunk) = response.chunk().await.map_err(|_| Issue::Network)? {
        if bytes.len() + chunk.len() > MAX_INSTALLER {
            return Err(Issue::Download);
        }
        bytes.extend_from_slice(&chunk);
        // A proxy login page or error document is not a Windows installer.
        if bytes.len() >= 2 && !bytes.starts_with(b"MZ") {
            return Err(Issue::Download);
        }
        progress(bytes.len(), *total);
    }
    if bytes.len() < 2 || total.is_some_and(|n| n != bytes.len() as u64) {
        return Err(Issue::Network);
    }
    Ok(())
}

pub(super) async fn download(
    update: &Update,
    mut progress: impl FnMut(usize, Option<u64>),
) -> Result<Vec<u8>, Issue> {
    if !allowed_asset(&update.download_url, &update.version) {
        return Err(Issue::Manifest);
    }
    let client = client()?;
    let mut file = PartialFile::default();
    let transfer = async {
        for retry in 0..=2 {
            match receive(&client, &update.download_url, &mut file, &mut progress).await {
                Err(Issue::Network) if retry < 2 => {
                    tokio::time::sleep(Duration::from_secs(1 << retry)).await
                }
                result => return result,
            }
        }
        unreachable!()
    };
    tokio::time::timeout(Duration::from_secs(900), transfer)
        .await
        .map_err(|_| Issue::Network)??;
    // The full file, including every resumed byte, must match the signed version.
    update.verify(&file.bytes).map_err(|_| Issue::Signature)?;
    Ok(file.bytes)
}
