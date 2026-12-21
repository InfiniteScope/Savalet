use super::*;
use serde_json::json;
use std::{
    future::ready,
    io::{Read, Write},
    net::TcpListener,
};

fn version(patch: u64) -> Version {
    Version::new(1, 0, patch)
}

fn release(patch: u64) -> Result<(Version, Value), Issue> {
    let v = version(patch);
    Ok((v.clone(), json!({"version": v.to_string()})))
}

#[tokio::test]
async fn checks_a_second_beta_source_for_stale_or_unreachable_raw() {
    for primary in [release(1), Err(Issue::Network), Err(Issue::Manifest)] {
        let value = select_manifest(true, &version(1), None, |url| {
            ready(match url {
                BETA => primary.clone(),
                CONTENTS => release(2),
                _ => panic!("unexpected stable request"),
            })
        })
        .await
        .unwrap();
        assert_eq!(value["version"], "1.0.2");
    }
}

#[tokio::test]
async fn stable_cannot_mask_missing_beta_or_offer_a_preview() {
    for patch in [1, 2] {
        let found = select_manifest(true, &version(1), None, |url| {
            ready(match url {
                STABLE => release(patch),
                _ => Err(Issue::Network),
            })
        })
        .await;
        if patch == 1 {
            assert_eq!(found, Err(Issue::Network));
        } else {
            assert_eq!(found.unwrap()["version"], "1.0.2");
        }
    }
    select_manifest(false, &version(1), None, |url| {
        assert_eq!(url, STABLE);
        ready(release(1))
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn contradictory_feed_cannot_erase_update_but_can_correct_a_bad_version() {
    let old = version(1);
    let known = version(9);
    let stale = select_manifest(true, &old, Some(&known), |_| ready(release(1))).await;
    assert_eq!(stale, Err(Issue::Manifest));
    let fixed = select_manifest(true, &old, Some(&known), |_| ready(release(2)))
        .await
        .unwrap();
    assert_eq!(fixed["version"], "1.0.2");
}

#[test]
fn rejects_malformed_feed_before_comparing_versions() {
    let valid = json!({"version": "1.0.1", "platforms": {"windows-x86_64": {
        "url": "https://github.com/InfiniteScope/Savalet/releases/download/v1.0.1/Savalet_1.0.1_x64-setup.exe",
        "signature": "test",
    }}});
    assert_eq!(validate(&valid), Ok(version(1)));
    for (path, value) in [
        ("/version", json!("1.0.2")),
        (
            "/platforms/windows-x86_64/url",
            json!("https://example.org/file.exe"),
        ),
        ("/platforms/windows-x86_64/signature", json!(" ")),
        ("/platforms", json!({})),
    ] {
        let mut bad = valid.clone();
        *bad.pointer_mut(path).unwrap() = value;
        assert_eq!(validate(&bad), Err(Issue::Manifest));
    }
    let mut bad = valid;
    bad["pub_date"] = json!("invalid");
    assert_eq!(validate(&bad), Err(Issue::Manifest));
}

// A single raw loopback response can model a connection cut mid-body.
async fn serve(file: &mut PartialFile, reply: &'static str) -> (Result<(), Issue>, String) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/install", listener.local_addr().unwrap())
        .parse()
        .unwrap();
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut buf = [0; 4096];
        let mut n = 0;
        while !buf[..n].ends_with(b"\r\n\r\n") {
            let read = stream.read(&mut buf[n..]).unwrap();
            assert!(read > 0);
            n += read;
        }
        write!(stream, "HTTP/1.1 {reply}").unwrap();
        String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase()
    });
    let client = Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap();
    let result = receive(&client, &url, file, &mut |_, _| {}).await;
    (result, server.join().unwrap())
}

#[tokio::test]
async fn interrupted_file_resumes_at_the_exact_byte_with_an_entity_validator() {
    let mut file = PartialFile::default();
    let (result, _) = serve(
        &mut file,
        "200 OK\r\nETag: \"test\"\r\nContent-Length: 8\r\n\r\nMZ12",
    )
    .await;
    assert_eq!(result, Err(Issue::Network));
    assert_eq!(file.bytes, b"MZ12");
    let (result, req) = serve(&mut file, "206 Partial Content\r\nETag: \"test\"\r\nContent-Range: bytes 4-7/8\r\nContent-Length: 4\r\n\r\n3456").await;
    assert_eq!(result, Ok(()));
    assert!(req.contains("range: bytes=4-\r\n"));
    assert!(req.contains("if-range: \"test\"\r\n"));
    assert_eq!(file.bytes, b"MZ123456");
}

#[tokio::test]
async fn invalid_ranges_and_replaced_files_never_get_spliced() {
    for reply in [
        "206 Partial Content\r\nETag: \"new\"\r\nContent-Range: bytes 4-7/8\r\n\r\n3456",
        "206 Partial Content\r\nETag: \"old\"\r\nContent-Range: bytes 3-7/8\r\n\r\n23456",
        "206 Partial Content\r\nETag: \"old\"\r\nContent-Range: bytes 4-6/7\r\n\r\n345",
        "416 Range Not Satisfiable\r\nContent-Length: 0\r\n\r\n",
    ] {
        let mut file = PartialFile {
            bytes: b"MZ12".to_vec(),
            total: Some(8),
            etag: Some(header::HeaderValue::from_static("\"old\"")),
        };
        assert_eq!(serve(&mut file, reply).await.0, Err(Issue::Network));
        assert!(file.bytes.is_empty());
    }
    let mut file = PartialFile {
        bytes: b"MZ12".to_vec(),
        total: Some(8),
        etag: Some(header::HeaderValue::from_static("\"old\"")),
    };
    assert_eq!(
        serve(&mut file, "200 OK\r\nContent-Length: 5\r\n\r\nMZnew")
            .await
            .0,
        Ok(())
    );
    assert_eq!(file.bytes, b"MZnew");
}

#[tokio::test]
async fn upstream_errors_are_not_signature_failures() {
    for (response, expected) in [
        (
            "502 Bad Gateway\r\nContent-Length: 0\r\n\r\n",
            Issue::Network,
        ),
        ("200 OK\r\nContent-Length: 6\r\n\r\n<html>", Issue::Download),
        (
            "200 OK\r\nContent-Length: 1073741824\r\n\r\nMZ",
            Issue::Download,
        ),
        (
            "404 Not Found\r\nContent-Length: 0\r\n\r\n",
            Issue::Download,
        ),
    ] {
        assert_eq!(
            serve(&mut PartialFile::default(), response).await.0,
            Err(expected)
        );
    }
}
