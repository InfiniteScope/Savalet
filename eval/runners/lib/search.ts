/**
 * 评测用轻量词法检索（BM25）。
 *
 * 说明：这是评测侧的“平铺检索”实现，不是 Rust `savalet-index` 的替代品。
 * 两侧引擎共用同一份检索结果，用于把“路由与画像差异”和“索引实现差异”分开。
 * 索引只包含可见作用域内的文档切片，私密证据默认不进入正常检索。
 */

const STOPWORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "how",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "that",
  "the",
  "this",
  "to",
  "what",
  "which",
  "with",
  "请",
  "一下",
  "什么",
  "怎么",
  "如何",
  "哪些",
  "这个",
  "那个",
  "我们",
  "可以",
  "能否",
  "是否",
]);

/**
 * 中英混合分词：
 * - ASCII 单词保留完整标识符（如 retryWithBackoff、dfn、low）；
 * - 连续中文按二元组切分，兼顾召回与无需词典的确定性。
 */
export function tokenize(text: string): string[] {
  const lower = text.toLowerCase();
  const tokens: string[] = [];

  for (const match of lower.matchAll(/[a-z0-9][a-z0-9_+\-.#]*/g)) {
    const token = match[0].replace(/[.\-]+$/g, "");
    if (token.length >= 2 && !STOPWORDS.has(token)) tokens.push(token);
  }

  for (const match of lower.matchAll(/[\u3400-\u4dbf\u4e00-\u9fff]+/g)) {
    const run = match[0];
    if (run.length === 1) {
      if (!STOPWORDS.has(run)) tokens.push(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i += 1) {
      const bigram = run.slice(i, i + 2);
      if (!STOPWORDS.has(bigram)) tokens.push(bigram);
    }
  }

  return tokens;
}

export interface Bm25Document {
  key: string;
  text: string;
}

export interface Bm25Hit {
  key: string;
  score: number;
}

interface IndexedDocument {
  key: string;
  termFrequency: Map<string, number>;
  length: number;
}

const K1 = 1.2;
const B = 0.75;

export class Bm25Index {
  private readonly documents: IndexedDocument[] = [];
  private readonly documentFrequency = new Map<string, number>();
  private averageLength = 0;

  constructor(documents: Bm25Document[]) {
    let totalLength = 0;
    for (const document of documents) {
      const tokens = tokenize(document.text);
      const termFrequency = new Map<string, number>();
      for (const token of tokens) {
        termFrequency.set(token, (termFrequency.get(token) ?? 0) + 1);
      }
      this.documents.push({ key: document.key, termFrequency, length: tokens.length });
      totalLength += tokens.length;
      for (const token of termFrequency.keys()) {
        this.documentFrequency.set(token, (this.documentFrequency.get(token) ?? 0) + 1);
      }
    }
    this.averageLength = this.documents.length > 0 ? totalLength / this.documents.length : 0;
  }

  search(query: string, topK: number): Bm25Hit[] {
    const queryTokens = [...new Set(tokenize(query))];
    if (queryTokens.length === 0) return [];

    const total = this.documents.length;
    const scored: Bm25Hit[] = [];
    for (const document of this.documents) {
      let score = 0;
      for (const token of queryTokens) {
        const frequency = document.termFrequency.get(token) ?? 0;
        if (frequency === 0) continue;
        const documentFrequency = this.documentFrequency.get(token) ?? 0;
        const inverseDocumentFrequency = Math.log(
          1 + (total - documentFrequency + 0.5) / (documentFrequency + 0.5),
        );
        const denominator =
          frequency + K1 * (1 - B + (B * document.length) / Math.max(this.averageLength, 1));
        score += inverseDocumentFrequency * ((frequency * (K1 + 1)) / denominator);
      }
      if (score > 0) scored.push({ key: document.key, score });
    }

    return scored
      .sort((a, b) => b.score - a.score || a.key.localeCompare(b.key))
      .slice(0, topK);
  }
}
