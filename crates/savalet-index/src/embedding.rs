//! 向量检索抽象与本地确定性哈希向量。
//!
//! 生产环境可以接入远程 Embedding 服务；首版 Rust 数据面不主动发起外部网络
//! 请求（避免把数据面变成网络客户端），因此提供一个确定性的本地哈希向量实现，
//! 用于验证“FTS5 + 向量 + RRF”完整链路。它不具备语义理解能力，配置中默认关闭。

use crate::chunk::is_cjk;
use crate::IndexError;
use savalet_protocol::EmbeddingPurpose;
use serde_json::Value;
use std::io::{Read, Write};
use std::net::{IpAddr, SocketAddr, TcpStream};
use std::sync::OnceLock;
use std::time::Duration;

/// Embedding 提供方抽象。
pub trait EmbeddingProvider: Send + Sync {
    fn dimensions(&self) -> usize;
    /// Only vectors with a known matching model identity and dimension are comparable.
    fn space_id(&self) -> Option<&str>;
    fn embed(&self, text: &str) -> Result<Vec<f32>, IndexError>;

    /// 对称模型复用文档向量化，非对称模型在桥端单独处理查询。
    fn embed_query(&self, query: &str) -> Result<Vec<f32>, IndexError> {
        self.embed(query)
    }

    /// 批量向量化；默认逐条调用 `embed`，远程回环桥可覆盖为单次批量请求以降低往返延迟。
    fn embed_batch(&self, texts: &[&str]) -> Result<Vec<Vec<f32>>, IndexError> {
        texts.iter().map(|text| self.embed(text)).collect()
    }

    /// Indexing can retain validated successes from a partially failed batch.
    /// Callers of embed_batch still require a complete, ordered result.
    fn embed_batch_slots(&self, texts: &[&str]) -> Result<Vec<Option<Vec<f32>>>, IndexError> {
        Ok(self.embed_batch(texts)?.into_iter().map(Some).collect())
    }

    /// A bridge that already handles unsupported batch formats owns the retry.
    fn handles_batch_fallback(&self) -> bool {
        false
    }
}

/// 本地确定性哈希向量。
///
/// 对词、CJK 单字与 CJK 二字组合做特征哈希（feature hashing），再做 L2 归一化。
/// 同样的文本永远得到同样的向量，便于测试与增量更新。
pub struct HashingEmbedding {
    dimensions: usize,
}

impl HashingEmbedding {
    pub fn new(dimensions: usize) -> Result<Self, IndexError> {
        if dimensions == 0 {
            return Err(IndexError::Embedding("向量维度必须大于 0".to_string()));
        }
        Ok(Self { dimensions })
    }
}

impl EmbeddingProvider for HashingEmbedding {
    fn space_id(&self) -> Option<&str> {
        Some("hashing-v1")
    }

    fn dimensions(&self) -> usize {
        self.dimensions
    }

    fn embed(&self, text: &str) -> Result<Vec<f32>, IndexError> {
        let mut vector = vec![0.0f32; self.dimensions];

        for token in embedding_tokens(text) {
            let digest = blake3::hash(token.as_bytes());
            let bytes = digest.as_bytes();
            let index = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize
                % self.dimensions;
            let sign = if bytes[4] & 1 == 0 { 1.0 } else { -1.0 };
            vector[index] += sign;
        }

        normalize(&mut vector);
        Ok(vector)
    }
}

fn embedding_tokens(text: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut word = String::new();
    let mut previous_cjk: Option<char> = None;

    for ch in text.chars() {
        if is_cjk(ch) {
            if !word.is_empty() {
                tokens.push(std::mem::take(&mut word));
            }
            tokens.push(ch.to_string());
            if let Some(previous) = previous_cjk {
                let mut bigram = String::with_capacity(8);
                bigram.push(previous);
                bigram.push(ch);
                tokens.push(bigram);
            }
            previous_cjk = Some(ch);
        } else if ch.is_alphanumeric() || ch == '_' {
            previous_cjk = None;
            word.extend(ch.to_lowercase());
        } else {
            previous_cjk = None;
            if !word.is_empty() {
                tokens.push(std::mem::take(&mut word));
            }
        }
    }

    if !word.is_empty() {
        tokens.push(word);
    }
    tokens
}

fn normalize(vector: &mut [f32]) {
    let norm = vector
        .iter()
        .map(|value| value * value)
        .sum::<f32>()
        .sqrt();
    if norm > f32::EPSILON {
        for value in vector {
            *value /= norm;
        }
    }
}

/// 余弦相似度。维度不一致或存在零向量时返回 0，避免产生 NaN。
pub fn cosine_similarity(left: &[f32], right: &[f32]) -> f32 {
    if left.len() != right.len() || left.is_empty() {
        return 0.0;
    }

    let mut dot = 0.0f32;
    let mut left_norm = 0.0f32;
    let mut right_norm = 0.0f32;

    for (a, b) in left.iter().zip(right.iter()) {
        dot += a * b;
        left_norm += a * a;
        right_norm += b * b;
    }

    if left_norm <= f32::EPSILON || right_norm <= f32::EPSILON {
        return 0.0;
    }
    dot / (left_norm.sqrt() * right_norm.sqrt())
}

pub(crate) fn vector_to_blob(vector: &[f32]) -> Vec<u8> {
    let mut blob = Vec::with_capacity(vector.len() * 4);
    for value in vector {
        blob.extend_from_slice(&value.to_le_bytes());
    }
    blob
}

pub(crate) fn blob_to_vector(blob: &[u8]) -> Option<Vec<f32>> {
    if blob.len() % 4 != 0 {
        return None;
    }
    let mut vector = Vec::with_capacity(blob.len() / 4);
    for chunk in blob.chunks_exact(4) {
        let value = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        if !value.is_finite() {
            return None;
        }
        vector.push(value);
    }
    Some(vector)
}

const MAX_EMBEDDING_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
const DEFAULT_EMBEDDING_TIMEOUT_MS: u64 = 30_000;

/// 仅限本机回环地址的 HTTP Embedding 适配器。
///
/// 外部 HTTPS 请求与模型 API Key 统一由控制面（Node 24 原生 fetch）保管，
/// Rust 数据面只通过 `127.0.0.1` / `[::1]` / `localhost` 的明文回环接口获取向量，
/// 拒绝任何非回环目标，避免数据面直接访问公网或持有密钥。
pub struct LoopbackHttpEmbedding {
    addr: SocketAddr,
    host_header: String,
    path: String,
    dimensions: usize,
    timeout: Duration,
    space_id: OnceLock<Option<String>>,
    local_limits: Option<bool>,
    partial_batch_token: Option<String>,
}

impl LoopbackHttpEmbedding {
    pub fn new(endpoint: &str, dimensions: usize) -> Result<Self, IndexError> {
        if dimensions == 0 {
            return Err(IndexError::Embedding("向量维度必须大于 0".to_string()));
        }
        let (addr, host_header, path) = parse_loopback_http_endpoint(endpoint)?;
        Ok(Self {
            addr,
            host_header,
            path,
            dimensions,
            timeout: Duration::from_millis(DEFAULT_EMBEDDING_TIMEOUT_MS),
            space_id: OnceLock::new(),
            local_limits: None,
            partial_batch_token: None,
        })
    }

    pub fn with_space(mut self, id: &str, local: bool) -> Result<Self, IndexError> {
        self.check_space(Some(id))?;
        self.local_limits = Some(local);
        Ok(self)
    }

    pub fn with_partial_batch_token(mut self, token: String) -> Result<Self, IndexError> {
        if self.local_limits.is_none() || token.len() != 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(IndexError::Embedding("无效的批量向量桥绑定".into()));
        }
        self.partial_batch_token = Some(token);
        Ok(self)
    }

    fn check_space(&self, id: Option<&str>) -> Result<(), IndexError> {
        // Pin even the absence of a tag. Untagged calls must never inherit
        // another concurrent request's model identity.
        if id.is_some_and(|v| v.len() != 32 || !v.bytes().all(|b| b.is_ascii_hexdigit())) {
            return Err(IndexError::Embedding("向量模型标识不合法".into()));
        }
        if self
            .space_id
            .get_or_init(|| id.map(str::to_owned))
            .as_deref()
            == id
        {
            return Ok(());
        }
        Err(IndexError::Embedding("向量模型标识缺失或已变更".into()))
    }

    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout.max(Duration::from_millis(50));
        self
    }

    fn post_json(&self, mut body: Value, partial_token: Option<&str>) -> Result<Value, IndexError> {
        if let Some(id) = self.space_id() {
            body["space_id"] = Value::String(id.into());
        }
        if let Some(local) = self.local_limits {
            body["local"] = Value::Bool(local);
        }
        let payload = body.to_string();
        let capability = partial_token
            .map(|token| format!("X-Savalet-Partial-V1: {token}\r\n"))
            .unwrap_or_default();
        let request = format!(
            "POST {} HTTP/1.1\r\nHost: {}\r\n{capability}Content-Type: application/json\r\nAccept: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}",
            self.path,
            self.host_header,
            payload.len(),
            payload
        );

        let mut stream = TcpStream::connect_timeout(&self.addr, self.timeout)
            .map_err(|err| IndexError::Embedding(format!("连接回环 Embedding 桥失败: {err}")))?;
        let _ = stream.set_read_timeout(Some(self.timeout));
        let _ = stream.set_write_timeout(Some(self.timeout));

        stream
            .write_all(request.as_bytes())
            .map_err(|err| IndexError::Embedding(format!("发送回环 Embedding 请求失败: {err}")))?;

        let mut raw = Vec::new();
        let mut buf = [0u8; 8192];
        loop {
            match stream.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if raw.len().saturating_add(n) > MAX_EMBEDDING_RESPONSE_BYTES {
                        return Err(IndexError::Embedding("回环 Embedding 响应超出大小上限".to_string()));
                    }
                    raw.extend_from_slice(&buf[..n]);
                }
                Err(err) => {
                    return Err(IndexError::Embedding(format!("读取回环 Embedding 响应失败: {err}")));
                }
            }
        }

        let Some(split) = raw.windows(4).position(|w| w == b"\r\n\r\n") else {
            return Err(IndexError::Embedding("回环 Embedding 响应缺少 HTTP 响应头".to_string()));
        };
        let head = std::str::from_utf8(&raw[..split])
            .map_err(|_| IndexError::Embedding("回环 Embedding 响应头不是合法 UTF-8".to_string()))?;
        let status_line = head.lines().next().unwrap_or("");
        let status_code = status_line
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(0);
        if status_code != 200 {
            return Err(IndexError::Embedding(format!(
                "回环 Embedding 服务返回非 200 状态: {status_code}"
            )));
        }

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

        let parsed: Value = serde_json::from_slice(&body_bytes)
            .map_err(|err| IndexError::Embedding(format!("解析回环 Embedding JSON 失败: {err}")))?;
        self.check_space(parsed.get("space_id").and_then(Value::as_str))?;
        Ok(parsed)
    }

    fn parse_vector_value(&self, vector_value: &Value) -> Result<Vec<f32>, IndexError> {
        let array = vector_value
            .as_array()
            .ok_or_else(|| IndexError::Embedding("回环 Embedding 返回字段不是数组".to_string()))?;
        if array.len() != self.dimensions {
            return Err(IndexError::Embedding(format!(
                "回环 Embedding 维度不匹配：期望 {}，实际 {}",
                self.dimensions,
                array.len()
            )));
        }

        let mut vector = Vec::with_capacity(array.len());
        for item in array {
            let Some(val) = item.as_f64() else {
                return Err(IndexError::Embedding("回环 Embedding 包含非数字元素".to_string()));
            };
            let f = val as f32;
            if !f.is_finite() {
                return Err(IndexError::Embedding("回环 Embedding 包含 NaN/Inf".to_string()));
            }
            vector.push(f);
        }
        Ok(vector)
    }

    fn embed_one(&self, text: &str, purpose: EmbeddingPurpose) -> Result<Vec<f32>, IndexError> {
        let payload = serde_json::json!({
            "input": text,
            "purpose": purpose,
            "dimensions": self.dimensions,
        });
        let parsed = self.post_json(payload, None)?;
        let vector_value = parsed
            .get("embedding")
            .or_else(|| parsed.get("data")?.get(0)?.get("embedding"))
            .ok_or_else(|| IndexError::Embedding("回环 Embedding 响应缺少向量数组".to_string()))?;
        self.parse_vector_value(vector_value)
    }
}

impl EmbeddingProvider for LoopbackHttpEmbedding {
    fn space_id(&self) -> Option<&str> {
        self.space_id.get().and_then(Option::as_deref)
    }

    fn handles_batch_fallback(&self) -> bool {
        true
    }

    fn dimensions(&self) -> usize {
        self.dimensions
    }

    fn embed(&self, text: &str) -> Result<Vec<f32>, IndexError> {
        self.embed_one(text, EmbeddingPurpose::Document)
    }

    fn embed_query(&self, query: &str) -> Result<Vec<f32>, IndexError> {
        self.embed_one(query, EmbeddingPurpose::Query)
    }

    fn embed_batch(&self, texts: &[&str]) -> Result<Vec<Vec<f32>>, IndexError> {
        self.batch_slots(texts, None)?
            .into_iter()
            .collect::<Option<Vec<_>>>()
            .ok_or_else(|| IndexError::Embedding("批量向量响应不完整".into()))
    }

    fn embed_batch_slots(&self, texts: &[&str]) -> Result<Vec<Option<Vec<f32>>>, IndexError> {
        self.batch_slots(texts, self.partial_batch_token.as_deref())
    }
}

impl LoopbackHttpEmbedding {
    fn batch_slots(
        &self,
        texts: &[&str],
        partial_token: Option<&str>,
    ) -> Result<Vec<Option<Vec<f32>>>, IndexError> {
        if texts.is_empty() {
            return Ok(Vec::new());
        }
        if texts.len() == 1 {
            return Ok(vec![Some(self.embed(texts[0])?)]);
        }

        let payload = serde_json::json!({
            "input": texts,
            "purpose": EmbeddingPurpose::Document,
            "dimensions": self.dimensions,
        });
        let parsed = self.post_json(payload, partial_token)?;
        self.parse_batch(&parsed, texts.len(), partial_token.is_some())
    }

    fn parse_batch(
        &self,
        parsed: &Value,
        size: usize,
        negotiated: bool,
    ) -> Result<Vec<Option<Vec<f32>>>, IndexError> {
        let invalid = || IndexError::Embedding("批量向量序号缺失、越界或重复".into());
        let data = parsed
            .get("data")
            .and_then(Value::as_array)
            .ok_or_else(|| IndexError::Embedding("回环批量 Embedding 响应缺少 data 数组".to_string()))?;
        let partial = parsed.get("partial_v1").is_some();
        let missing: &[Value] = if partial {
            if !negotiated || parsed["partial_v1"] != true
                || parsed["dimensions"].as_u64() != Some(self.dimensions as u64)
                || self.space_id().is_none() || parsed["space_id"].as_str() != self.space_id()
            {
                return Err(IndexError::Embedding("批量向量响应与协定不符".into()));
            }
            let rows = parsed["missing"].as_array().ok_or_else(invalid)?;
            if rows.is_empty() || data.is_empty() {
                return Err(invalid());
            }
            rows
        } else {
            if parsed.get("missing").is_some() {
                return Err(invalid());
            }
            &[]
        };
        if data.len() + missing.len() != size {
            return Err(invalid());
        }
        let mut seen = vec![false; size];
        let mut result = vec![None; size];
        let index_of = |v: &Value| v.as_u64().and_then(|n| usize::try_from(n).ok())
            .filter(|&i| i < size).ok_or_else(invalid);
        for pos in missing {
            if std::mem::replace(&mut seen[index_of(pos)?], true) {
                return Err(invalid());
            }
        }
        for (fallback_idx, item) in data.iter().enumerate() {
            let idx = match item.get("index") {
                None if !partial => fallback_idx,
                None => return Err(invalid()),
                Some(index) => index_of(index)?,
            };
            if std::mem::replace(&mut seen[idx], true) {
                return Err(invalid());
            }
            let vec_val = item
                .get("embedding")
                .ok_or_else(|| IndexError::Embedding("回环批量 Embedding 项缺少 embedding".to_string()))?;
            result[idx] = Some(self.parse_vector_value(vec_val)?);
        }
        Ok(result)
    }
}

fn parse_loopback_http_endpoint(endpoint: &str) -> Result<(SocketAddr, String, String), IndexError> {
    let trimmed = endpoint.trim();
    let rest = trimmed
        .strip_prefix("http://")
        .ok_or_else(|| IndexError::Embedding("回环 Embedding 仅允许 http:// 协议".to_string()))?;
    if rest.contains('@') || rest.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(IndexError::Embedding("回环 Embedding 地址格式非法".to_string()));
    }
    let (authority, path_part) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/embeddings"),
    };
    let path = if path_part.is_empty() {
        "/embeddings".to_string()
    } else {
        path_part.to_string()
    };

    let (host, port_str) = if let Some(after_open) = authority.strip_prefix('[') {
        let Some((ipv6, rest_port)) = after_open.split_once(']') else {
            return Err(IndexError::Embedding("IPv6 回环地址格式非法".to_string()));
        };
        let port = rest_port
            .strip_prefix(':')
            .ok_or_else(|| IndexError::Embedding("回环 Embedding 地址缺少端口".to_string()))?;
        (ipv6, port)
    } else {
        authority
            .rsplit_once(':')
            .ok_or_else(|| IndexError::Embedding("回环 Embedding 地址缺少端口".to_string()))?
    };

    let port: u16 = port_str
        .parse()
        .map_err(|_| IndexError::Embedding("回环 Embedding 端口无效".to_string()))?;
    if port == 0 {
        return Err(IndexError::Embedding("回环 Embedding 端口不能为 0".to_string()));
    }

    let ip: IpAddr = if host.eq_ignore_ascii_case("localhost") {
        IpAddr::from([127, 0, 0, 1])
    } else {
        host.parse()
            .map_err(|_| IndexError::Embedding("回环 Embedding 仅允许本机 IP 或 localhost".to_string()))?
    };
    if !ip.is_loopback() {
        return Err(IndexError::Embedding(format!(
            "拒绝非回环 Embedding 地址: {ip}"
        )));
    }

    Ok((SocketAddr::new(ip, port), authority.to_string(), path))
}

fn decode_chunked_body(mut raw: &[u8]) -> Result<Vec<u8>, IndexError> {
    let mut out = Vec::new();
    loop {
        let Some(pos) = raw.windows(2).position(|w| w == b"\r\n") else {
            return Err(IndexError::Embedding("chunked 响应格式无效".to_string()));
        };
        let size_line = std::str::from_utf8(&raw[..pos])
            .map_err(|_| IndexError::Embedding("chunked 大小行非 UTF-8".to_string()))?;
        let hex = size_line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(hex, 16)
            .map_err(|_| IndexError::Embedding("chunked 大小解析失败".to_string()))?;
        raw = &raw[pos + 2..];
        if size == 0 {
            break;
        }
        if raw.len() < size + 2 {
            return Err(IndexError::Embedding("chunked 数据截断".to_string()));
        }
        out.extend_from_slice(&raw[..size]);
        raw = &raw[size + 2..];
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read_payload(stream: &mut TcpStream) -> Value {
        use std::io::{BufRead, BufReader};

        let mut reader = BufReader::new(stream);
        let mut len = None;
        for line in reader.by_ref().lines() {
            let line = line.unwrap();
            if line.is_empty() {
                break;
            }
            if let Some(value) = line.strip_prefix("Content-Length: ") {
                len = Some(value.parse::<usize>().unwrap());
            }
        }
        let mut bytes = vec![0; len.unwrap()];
        reader.read_exact(&mut bytes).unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[test]
    fn hashing_embedding_is_deterministic_and_normalized() {
        let embedder = HashingEmbedding::new(256).unwrap();
        let first = embedder.embed("Tarjan 算法 与 图论").unwrap();
        let second = embedder.embed("Tarjan 算法 与 图论").unwrap();
        assert_eq!(first, second);

        let norm = first.iter().map(|value| value * value).sum::<f32>().sqrt();
        assert!((norm - 1.0).abs() < 1e-5);
    }

    #[test]
    fn related_text_scores_higher_than_unrelated() {
        let embedder = HashingEmbedding::new(512).unwrap();
        let query = embedder.embed("Tarjan 算法").unwrap();
        let related = embedder.embed("Tarjan 算法用于求强连通分量").unwrap();
        let unrelated = embedder.embed("今天天气很好，适合散步").unwrap();

        assert!(
            cosine_similarity(&query, &related) > cosine_similarity(&query, &unrelated)
        );
    }

    #[test]
    fn blob_roundtrip() {
        let vector = vec![0.25f32, -0.5, 0.75];
        let blob = vector_to_blob(&vector);
        assert_eq!(blob_to_vector(&blob).unwrap(), vector);
        assert!(blob_to_vector(&[1, 2, 3]).is_none());
    }

    #[test]
    fn bridge_rejects_identity_and_dimension_changes() {
        let a = "a".repeat(32);
        let b = "b".repeat(32);
        let bridge = || LoopbackHttpEmbedding::new("http://127.0.0.1:8899/embed", 2).unwrap();
        let pinned = bridge().with_space(&a, true).unwrap();
        assert!(pinned.check_space(Some(&a)).is_ok());
        assert!(pinned.check_space(Some(&b)).is_err());
        assert!(pinned.check_space(None).is_err());
        assert!(
            pinned
                .parse_vector_value(&serde_json::json!([0, 1, 2]))
                .is_err()
        );
        assert!(bridge().with_space("untrusted", false).is_err());
        let unmarked = bridge();
        assert!(unmarked.check_space(None).is_ok());
        assert!(unmarked.check_space(Some(&a)).is_err());
        assert!(unmarked.space_id().is_none());
    }

    #[test]
    fn loopback_http_embedding_rejects_non_loopback_endpoints() {
        assert!(LoopbackHttpEmbedding::new("https://open.bigmodel.cn/api/paas/v4/embeddings", 1024).is_err());
        assert!(LoopbackHttpEmbedding::new("http://192.168.1.10:8789/embeddings", 1024).is_err());
        assert!(LoopbackHttpEmbedding::new("http://0.0.0.0:8789/embeddings", 1024).is_err());
        assert!(LoopbackHttpEmbedding::new("http://127.0.0.1:8789/embeddings", 0).is_err());
        assert!(LoopbackHttpEmbedding::new("http://127.0.0.1:8789/embeddings", 1024).is_ok());
        assert!(LoopbackHttpEmbedding::new("http://[::1]:8789/embeddings", 1024).is_ok());
    }

    #[test]
    fn loopback_http_embedding_parses_loopback_json_response() {
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let handle = std::thread::spawn(move || {
            for idx in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let request = read_payload(&mut stream);
                assert_eq!(
                    request["purpose"],
                    if idx == 0 { "document" } else { "query" }
                );
                let body = if idx == 0 {
                    r#"{"embedding":[0.6,0.8,0.0]}"#
                } else {
                    r#"{"data":[{"embedding":[0.1,0.2,0.3]}]}"#
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                stream.write_all(resp.as_bytes()).unwrap();
            }
        });

        let embedder =
            LoopbackHttpEmbedding::new(&format!("http://{addr}/embeddings"), 3).unwrap();
        let v1 = embedder.embed_batch(&["hello"]).unwrap().pop().unwrap();
        assert_eq!(v1, vec![0.6f32, 0.8, 0.0]);
        let v2 = embedder.embed_query("world").unwrap();
        assert_eq!(v2, vec![0.1f32, 0.2, 0.3]);
        handle.join().unwrap();
    }

    #[test]
    fn partial_results_are_bound_and_cover_every_input_exactly_once() {
        let id = "3".repeat(32);
        let bridge = LoopbackHttpEmbedding::new("http://127.0.0.1:8899/embed", 1).unwrap()
            .with_space(&id, true).unwrap();
        let valid = serde_json::json!({
            "space_id": id, "dimensions": 1, "partial_v1": true, "missing": [1],
            "data": [{"index": 2, "embedding": [2]}, {"index": 0, "embedding": [0]}]
        });
        assert!(bridge.parse_batch(&valid, 3, false).is_err());
        assert_eq!(bridge.parse_batch(&valid, 3, true).unwrap(), vec![Some(vec![0.]), None, Some(vec![2.])]);
        for (path, value) in [
            ("/missing", serde_json::json!([])),
            ("/missing/0", serde_json::json!(2)),
            ("/missing/0", serde_json::json!(3)),
            ("/data/0/index", serde_json::json!(null)),
            ("/data/0/index", serde_json::json!(0)),
            ("/data/0/embedding", serde_json::json!([1, 2])),
            ("/dimensions", serde_json::json!(2)),
            ("/space_id", serde_json::json!("4".repeat(32))),
        ] {
            let mut malformed = valid.clone();
            *malformed.pointer_mut(path).unwrap() = value;
            assert!(bridge.parse_batch(&malformed, 3, true).is_err(), "{path}");
        }
    }

    #[test]
    fn invalid_batch_indices_never_attach_a_vector_to_another_document() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            for idx in [-1, 0, 2] {
                let (mut stream, _) = listener.accept().unwrap();
                read_payload(&mut stream);
                let body = serde_json::json!({"data": [
                    {"index": 0, "embedding": [1.]}, {"index": idx, "embedding": [2.]}
                ]})
                .to_string();
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
            }
        });
        let embedder = LoopbackHttpEmbedding::new(&format!("http://{addr}/embeddings"), 1).unwrap();
        for _ in 0..3 {
            assert!(embedder.embed_batch(&["first", "second"]).is_err());
        }
        handle.join().unwrap();
    }

    #[test]
    fn loopback_http_embedding_supports_batch_response_ordered_by_index() {
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            assert_eq!(read_payload(&mut stream)["purpose"], "document");
            // 故意乱序 index:1 在前，验证客户端按 index 正确排序还原。
            let body = r#"{"data":[{"index":1,"embedding":[0.4,0.5,0.6]},{"index":0,"embedding":[0.1,0.2,0.3]}]}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(resp.as_bytes()).unwrap();
        });

        let embedder =
            LoopbackHttpEmbedding::new(&format!("http://{addr}/embeddings"), 3).unwrap();
        let batch = embedder.embed_batch(&["first", "second"]).unwrap();
        assert_eq!(batch.len(), 2);
        assert_eq!(batch[0], vec![0.1f32, 0.2, 0.3]);
        assert_eq!(batch[1], vec![0.4f32, 0.5, 0.6]);
        handle.join().unwrap();
    }
}
