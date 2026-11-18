//! 时间归一化工具。
//!
//! 为什么统一转成 UTC RFC3339（以 `Z` 结尾）：
//! - `ChangeRecord` 里 `source_time` 与 `detected_at` 都是字符串，SQLite 只能做
//!   字典序比较；如果混入 `+08:00`、`Z`、无时区日期，排序结果会错。
//! - 统一成 UTC 后，字符串比较等价于时间先后，近期变更排序才可信。
//! 原始 frontmatter 中的时区信息在转换后不丢失语义，只是换了等价表示。

use chrono::{DateTime, NaiveDate, NaiveDateTime, SecondsFormat, Utc};
use std::time::{SystemTime, UNIX_EPOCH};

/// 当前 UTC 时间，秒级精度。
pub fn now_iso() -> String {
    system_time_to_iso(SystemTime::now())
}

/// `SystemTime` 转 UTC RFC3339。
pub fn system_time_to_iso(time: SystemTime) -> String {
    let datetime: DateTime<Utc> = time.into();
    datetime.to_rfc3339_opts(SecondsFormat::Secs, true)
}

/// 把常见的 frontmatter 日期写法解析成 UTC RFC3339。
///
/// 只有日期没有时区时按 UTC 解释：扫描结果不应随开发机本地时区变化。
pub fn normalize_datetime(raw: &str) -> Option<String> {
    let raw = raw.trim().trim_matches(['"', '\'']);
    if raw.is_empty() {
        return None;
    }

    if let Ok(parsed) = DateTime::parse_from_rfc3339(raw) {
        return Some(
            parsed
                .with_timezone(&Utc)
                .to_rfc3339_opts(SecondsFormat::Secs, true),
        );
    }

    for format in ["%Y-%m-%dT%H:%M:%S", "%Y-%m-%d %H:%M:%S", "%Y/%m/%d %H:%M:%S"] {
        if let Ok(naive) = NaiveDateTime::parse_from_str(raw, format) {
            return Some(
                DateTime::<Utc>::from_naive_utc_and_offset(naive, Utc)
                    .to_rfc3339_opts(SecondsFormat::Secs, true),
            );
        }
    }

    for format in ["%Y-%m-%d", "%Y/%m/%d"] {
        if let Ok(date) = NaiveDate::parse_from_str(raw, format) {
            let naive = date.and_hms_opt(0, 0, 0)?;
            return Some(
                DateTime::<Utc>::from_naive_utc_and_offset(naive, Utc)
                    .to_rfc3339_opts(SecondsFormat::Secs, true),
            );
        }
    }

    None
}

/// 文件 mtime 转纳秒整数，供增量扫描快速判断“大小 + mtime 未变”。
pub fn mtime_nanos(time: Option<SystemTime>) -> i64 {
    match time.and_then(|t| t.duration_since(UNIX_EPOCH).ok()) {
        Some(duration) => i64::try_from(duration.as_nanos()).unwrap_or(i64::MAX),
        None => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_offsets_to_utc() {
        assert_eq!(
            normalize_datetime("2026-10-12T08:00:00+08:00").as_deref(),
            Some("2026-10-12T00:00:00Z")
        );
        assert_eq!(
            normalize_datetime("2026-10-12").as_deref(),
            Some("2026-10-12T00:00:00Z")
        );
    }

    #[test]
    fn rejects_unparseable_dates() {
        assert!(normalize_datetime("昨天").is_none());
        assert!(normalize_datetime("").is_none());
    }
}
