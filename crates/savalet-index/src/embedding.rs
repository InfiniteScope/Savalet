//! 向量检索抽象与本地确定性哈希向量。
//!
//! 生产环境可以接入远程 Embedding 服务；首版 Rust 数据面不主动发起外部网络
//! 请求（避免把数据面变成网络客户端），因此提供一个确定性的本地哈希向量实现，
//! 用于验证“FTS5 + 向量 + RRF”完整链路。它不具备语义理解能力，配置中默认关闭。

use crate::chunk::is_cjk;
use crate::IndexError;

/// Embedding 提供方抽象。
pub trait EmbeddingProvider: Send + Sync {
    fn dimensions(&self) -> usize;
    fn embed(&self, text: &str) -> Result<Vec<f32>, IndexError>;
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
        vector.push(f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
    }
    Some(vector)
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
