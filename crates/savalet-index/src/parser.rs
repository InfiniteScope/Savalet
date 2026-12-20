//! 富文档解析抽象与本机回环 HTTP 解析适配器。
//!
//! 延续与 `LoopbackHttpEmbedding` 一致的安全边界（D020）：
//! - Rust 数据面永远先完成路径规范化、工作区边界、软链接与 `blake3` 校验；
//! - 富文档解析（PDF / DOCX / PPTX / XLSX / EPUB / IPYNB / HTML）统一委托给
//!   本机回环 `127.0.0.1` / `[::1]` / `localhost` 的控制面解析桥，
//!   数据面本身不直连公网、不持有外部云端 API Key，也不引入重型外部解析依赖。

use crate::IndexError;
use serde_json::Value;
use std::io::{Read, Write};
use std::net::{IpAddr, SocketAddr, TcpStream};
use std::time::Duration;

const DEFAULT_PARSE_TIMEOUT_MS: u64 = 120_000;
const MAX_PARSE_RESPONSE_BYTES: usize = 32 * 1024 * 1024;
const DEFAULT_FINGERPRINT: &str = "builtin:v1";

/// 单次富文档解析产物。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedContent {
    /// 供分块、FTS5、向量索引与 `index.slice` 使用的规范化纯文本 / Markdown。
    pub text: String,
    /// 实际生效的解析器标识（如 `pdfjs-worker`、`mammoth-docx`、`mineru-local`）。
    pub parser_used: String,
    /// 非致命降级或解析提示（例如 MinerU 失败后自动回退内置解析）。
    pub warnings: Vec<String>,
}

/// 富文档解析器抽象。
pub trait DocumentParser: Send + Sync {
    /// 解析器配置指纹：当用户切换解析引擎（如 builtin → mineru-local）时自动使旧缓存失效。
    fn fingerprint(&self) -> &str;

    /// 将受控读取后的文件字节解析为规范化文本。
    fn parse(
        &self,
        file_name: &str,
        mime: &str,
        bytes: &[u8],
        allow_local_ocr: bool,
    ) -> Result<ParsedContent, IndexError>;
}

/// 仅限本机回环地址的 HTTP 富文档解析适配器。
pub struct LoopbackHttpDocumentParser {
    addr: SocketAddr,
    host_header: String,
    path: String,
    fingerprint: String,
    timeout: Duration,
}

impl LoopbackHttpDocumentParser {
    pub fn new(endpoint: &str) -> Result<Self, IndexError> {
        let (addr, host_header, path) = parse_loopback_http_endpoint(endpoint)?;
        Ok(Self {
            addr,
            host_header,
            path,
            fingerprint: DEFAULT_FINGERPRINT.to_string(),
            timeout: Duration::from_millis(DEFAULT_PARSE_TIMEOUT_MS),
        })
    }

    pub fn with_fingerprint(mut self, fingerprint: impl Into<String>) -> Self {
        let fp = fingerprint.into();
        if !fp.trim().is_empty() {
            self.fingerprint = fp.trim().to_string();
        }
        self
    }

    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout.max(Duration::from_millis(100));
        self
    }
}

impl DocumentParser for LoopbackHttpDocumentParser {
    fn fingerprint(&self) -> &str {
        &self.fingerprint
    }

    fn parse(
        &self,
        file_name: &str,
        mime: &str,
        bytes: &[u8],
        allow_local_ocr: bool,
    ) -> Result<ParsedContent, IndexError> {
        let payload = serde_json::json!({
            "file_name": file_name,
            "allow_local_ocr": allow_local_ocr,
            "mime": mime,
            "content_base64": encode_base64(bytes),
        })
        .to_string();

        let request_head = format!(
            "POST {} HTTP/1.1\r\nHost: {}\r\nContent-Type: application/json\r\nAccept: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n",
            self.path,
            self.host_header,
            payload.len()
        );

        let mut stream = TcpStream::connect_timeout(&self.addr, self.timeout)
            .map_err(|err| IndexError::Parse(format!("连接回环文档解析桥失败: {err}")))?;
        let _ = stream.set_read_timeout(Some(self.timeout));
        let _ = stream.set_write_timeout(Some(self.timeout));

        stream
            .write_all(request_head.as_bytes())
            .and_then(|_| stream.write_all(payload.as_bytes()))
            .map_err(|err| IndexError::Parse(format!("发送回环文档解析请求失败: {err}")))?;

        let mut raw = Vec::new();
        let mut buf = [0u8; 16 * 1024];
        loop {
            match stream.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if raw.len().saturating_add(n) > MAX_PARSE_RESPONSE_BYTES {
                        return Err(IndexError::Parse("回环文档解析响应超出大小上限".to_string()));
                    }
                    raw.extend_from_slice(&buf[..n]);
                }
                Err(err) => {
                    return Err(IndexError::Parse(format!("读取回环文档解析响应失败: {err}")));
                }
            }
        }

        let Some(split) = raw.windows(4).position(|w| w == b"\r\n\r\n") else {
            return Err(IndexError::Parse("回环文档解析响应缺少 HTTP 响应头".to_string()));
        };
        let head = std::str::from_utf8(&raw[..split])
            .map_err(|_| IndexError::Parse("回环文档解析响应头不是合法 UTF-8".to_string()))?;
        let status_line = head.lines().next().unwrap_or("");
        let status_code = status_line
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(0);

        let is_chunked = head.lines().any(|line| {
            line.to_ascii_lowercase().starts_with("transfer-encoding:")
                && line.to_ascii_lowercase().contains("chunked")
        });
        let raw_body = &raw[split + 4..];
        let body_bytes = if is_chunked {
            decode_chunked_body(raw_body)?
        } else {
            raw_body.to_vec()
        };

        let parsed: Value = serde_json::from_slice(&body_bytes).map_err(|err| {
            IndexError::Parse(format!(
                "解析回环文档解析 JSON 失败（HTTP {status_code}）: {err}"
            ))
        })?;

        if status_code != 200 {
            let detail = parsed
                .get("detail")
                .or_else(|| parsed.get("error"))
                .and_then(Value::as_str)
                .unwrap_or("文档解析服务返回错误");
            return Err(IndexError::Parse(format!(
                "回环文档解析失败（HTTP {status_code}）: {detail}"
            )));
        }

        if let Some(reason) = parsed
            .get("skipped_reason")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Err(IndexError::Unsupported(reason.to_string()));
        }

        if parsed.get("ok").and_then(Value::as_bool) == Some(false) {
            let detail = parsed
                .get("detail")
                .or_else(|| parsed.get("error"))
                .and_then(Value::as_str)
                .unwrap_or("未知解析错误");
            return Err(IndexError::Parse(detail.to_string()));
        }

        let text = parsed
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if text.trim().is_empty() {
            return Err(IndexError::Unsupported(
                "未从文档中提取到可读文字内容".to_string(),
            ));
        }

        let parser_used = parsed
            .get("parser_used")
            .and_then(Value::as_str)
            .unwrap_or("loopback-bridge")
            .to_string();
        let warnings = parsed
            .get("warnings")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(ToString::to_string)
                    .collect()
            })
            .unwrap_or_default();

        Ok(ParsedContent {
            text,
            parser_used,
            warnings,
        })
    }
}

fn parse_loopback_http_endpoint(endpoint: &str) -> Result<(SocketAddr, String, String), IndexError> {
    let trimmed = endpoint.trim();
    let rest = trimmed
        .strip_prefix("http://")
        .ok_or_else(|| IndexError::Parse("回环文档解析桥仅允许 http:// 协议".to_string()))?;
    if rest.contains('@') || rest.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(IndexError::Parse("回环文档解析桥地址格式非法".to_string()));
    }
    let (authority, path_part) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/parse"),
    };
    let path = if path_part.is_empty() {
        "/parse".to_string()
    } else {
        path_part.to_string()
    };

    let (host, port_str) = if let Some(after_open) = authority.strip_prefix('[') {
        let Some((ipv6, rest_port)) = after_open.split_once(']') else {
            return Err(IndexError::Parse("IPv6 回环地址格式非法".to_string()));
        };
        let port = rest_port
            .strip_prefix(':')
            .ok_or_else(|| IndexError::Parse("回环文档解析桥地址缺少端口".to_string()))?;
        (ipv6, port)
    } else {
        authority
            .rsplit_once(':')
            .ok_or_else(|| IndexError::Parse("回环文档解析桥地址缺少端口".to_string()))?
    };

    let port: u16 = port_str
        .parse()
        .map_err(|_| IndexError::Parse("回环文档解析桥端口无效".to_string()))?;
    if port == 0 {
        return Err(IndexError::Parse("回环文档解析桥端口不能为 0".to_string()));
    }

    let ip: IpAddr = if host.eq_ignore_ascii_case("localhost") {
        IpAddr::from([127, 0, 0, 1])
    } else {
        host.parse().map_err(|_| {
            IndexError::Parse("回环文档解析桥仅允许本机 IP 或 localhost".to_string())
        })?
    };
    if !ip.is_loopback() {
        return Err(IndexError::Parse(format!(
            "拒绝非回环文档解析桥地址: {ip}"
        )));
    }

    Ok((SocketAddr::new(ip, port), authority.to_string(), path))
}

fn decode_chunked_body(mut raw: &[u8]) -> Result<Vec<u8>, IndexError> {
    let mut out = Vec::new();
    loop {
        let Some(pos) = raw.windows(2).position(|w| w == b"\r\n") else {
            return Err(IndexError::Parse("chunked 响应格式无效".to_string()));
        };
        let size_line = std::str::from_utf8(&raw[..pos])
            .map_err(|_| IndexError::Parse("chunked 大小行非 UTF-8".to_string()))?;
        let hex = size_line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(hex, 16)
            .map_err(|_| IndexError::Parse("chunked 大小解析失败".to_string()))?;
        raw = &raw[pos + 2..];
        if size == 0 {
            break;
        }
        if raw.len() < size + 2 {
            return Err(IndexError::Parse("chunked 数据截断".to_string()));
        }
        out.extend_from_slice(&raw[..size]);
        raw = &raw[size + 2..];
    }
    Ok(out)
}

/// 零外部依赖标准 RFC 4648 Base64 编码，确保离线 Cargo 构建无需新增 crate。
fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    let mut chunks = input.chunks_exact(3);
    for chunk in chunks.by_ref() {
        let n = ((chunk[0] as u32) << 16) | ((chunk[1] as u32) << 8) | (chunk[2] as u32);
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        out.push(TABLE[(n & 0x3f) as usize] as char);
    }
    match chunks.remainder() {
        [a] => {
            let n = (*a as u32) << 16;
            out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
            out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
            out.push('=');
            out.push('=');
        }
        [a, b] => {
            let n = ((*a as u32) << 16) | ((*b as u32) << 8);
            out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
            out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
            out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
            out.push('=');
        }
        _ => {}
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn encodes_rfc4648_base64_vectors() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn rejects_non_loopback_endpoints() {
        assert!(LoopbackHttpDocumentParser::new("https://mineru.net/parse").is_err());
        assert!(LoopbackHttpDocumentParser::new("http://192.168.1.2:8789/parse").is_err());
        assert!(LoopbackHttpDocumentParser::new("http://0.0.0.0:8789/parse").is_err());
        assert!(LoopbackHttpDocumentParser::new("http://127.0.0.1:8789/parse").is_ok());
        assert!(LoopbackHttpDocumentParser::new("http://[::1]:8789/parse").is_ok());
        assert!(LoopbackHttpDocumentParser::new("http://localhost:8789/parse").is_ok());
    }

    #[test]
    fn parses_text_and_maps_skipped_reason_to_unsupported() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let handle = std::thread::spawn(move || {
            for idx in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                // 读完整 HTTP 请求（头 + Content-Length 体），避免 Windows 下提前关连接触发 TCP RST (10054)。
                let mut req = Vec::new();
                let mut chunk = [0u8; 4096];
                let mut expected_total: Option<usize> = None;
                loop {
                    let n = stream.read(&mut chunk).unwrap();
                    if n == 0 {
                        break;
                    }
                    req.extend_from_slice(&chunk[..n]);
                    if expected_total.is_none() {
                        if let Some(split) = req.windows(4).position(|w| w == b"\r\n\r\n") {
                            let head = std::str::from_utf8(&req[..split]).unwrap_or("");
                            let cl = head
                                .lines()
                                .find_map(|line| {
                                    let (k, v) = line.split_once(':')?;
                                    k.eq_ignore_ascii_case("content-length")
                                        .then(|| v.trim().parse::<usize>().ok())
                                        .flatten()
                                })
                                .unwrap_or(0);
                            expected_total = Some(split + 4 + cl);
                        }
                    }
                    if let Some(total) = expected_total {
                        if req.len() >= total {
                            break;
                        }
                    }
                }
                let body = if idx == 0 {
                    r###"{"ok":true,"text":"## Page 1\nGraph Edit Distance","parser_used":"pdfjs-worker","warnings":[]}"###
                } else {
                    r###"{"ok":true,"text":"","parser_used":"pdfjs-worker","skipped_reason":"疑似扫描版 PDF（无可选中文字层）"}"###
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                stream.write_all(resp.as_bytes()).unwrap();
                let _ = stream.flush();
            }
        });

        let parser = LoopbackHttpDocumentParser::new(&format!("http://{addr}/parse"))
            .unwrap()
            .with_fingerprint("builtin:test");
        assert_eq!(parser.fingerprint(), "builtin:test");

        let parsed = parser
            .parse("paper.pdf", "application/pdf", b"%PDF-1.7", false)
            .unwrap();
        assert_eq!(parsed.parser_used, "pdfjs-worker");
        assert!(parsed.text.contains("Graph Edit Distance"));

        let err = parser
            .parse("scan.pdf", "application/pdf", b"%PDF-1.7", false)
            .unwrap_err();
        match err {
            IndexError::Unsupported(reason) => assert!(reason.contains("扫描版")),
            other => panic!("期望 Unsupported，收到 {other:?}"),
        }

        handle.join().unwrap();
    }
}
