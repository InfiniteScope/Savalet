use super::*;

#[test]
fn brief_separates_local_evidence_from_preference_use() {
    for query in [
        "不要查知识库，按我的习惯给建议",
        "只根据附件概括要点",
        "这部分别查文件",
        "Don't search my notes. Use my preferences.",
        "什么是折射？",
        "Explain how tides work",
    ] {
        assert!(!brief_needs_search(query), "{query}");
    }
    for query in [
        "不要看我的偏好，按笔记核对日期",
        "分别查文档和工作区",
        "解释知识库里关于折射的记录",
        "What is the deadline in our notes?",
        "复诊日期是什么？",
    ] {
        assert!(brief_needs_search(query), "{query}");
    }
}

#[test]
fn decline_requires_a_grant_but_does_not_open_the_store() {
    // A directory would fail the file check if the caller touched it.
    let invalid = Some(Path::new("."));
    for q in [
        "别用画像",
        "No prefs.",
        "Skip profile.",
        "禁止沿用平时的习惯。",
        "禁 用 画 像",
        "不要导出我的个人资料。",
        "忽略我的偏\u{200b}好",
        "请勿读取我以前的所有喜好。",
        "我的偏好，这次就先别用了。",
        "先把画像放一边。",
        "Don’t use my saved preferences.",
        "Please skip all of my memories.",
        "Leave my past preferences out of this response.",
        "Please don't personalize this.",
        "My profile should not be used.",
        "ＤＯ ＮＯＴ use my preferences.",
    ] {
        assert_eq!(
            read_preferences(invalid, q, None, 500),
            Ok((String::new(), false)),
            "{q}"
        );
        assert_eq!(
            read_preferences(None, q, None, 500).unwrap_err(),
            "SCOPE_FORBIDDEN"
        );
    }
    for q in [
        "我的偏好是什么？",
        "不要表格，沿用其他偏好。",
        "No tables. Use my saved preferences.",
    ] {
        assert_eq!(
            read_preferences(invalid, q, None, 500).unwrap_err(),
            "STORE_UNAVAILABLE",
            "{q}"
        );
    }
}

fn pref(key: &str, value: &str) -> Value {
    json!({"user_id":"owner","visibility":"owner-private","origin":"explicit","scope":"global",
        "status":"active","category":"communication","entry_id":key,"key":key,"value":value})
}

fn choose(entries: &[Value], query: &str) -> String {
    let store = json!({"user_id":"owner","entries":entries});
    select_preferences(&store, &scenario_text(query), None, 500)
        .unwrap()
        .0
}

#[test]
fn conditions_bind_the_recipient_operation_and_object_to_one_clause() {
    let entries = [
        pref("a", "给学员写通知时，开头列明地点。"),
        pref("b", "审阅通知时，检查日期。"),
        pref("c", "写通知时，附上链接。"),
        pref("d", "写给教练的通知时，使用表格。"),
    ];
    for q in [
        "根据教练的留言，给学员起草一份通知。",
        "写给学员的通知。",
        "为学员撰写通知，别用表格。",
    ] {
        assert_eq!(
            choose(&entries, q),
            "- 给学员写通知时，开头列明地点。\n- 写通知时，附上链接。",
            "{q}"
        );
    }
    assert_eq!(
        choose(&entries, "给学员检查通知，然后给教练写通知，链接就免了。"),
        "- 写给教练的通知时，使用表格。\n- 审阅通知时，检查日期。"
    );
    for q in [
        "不写通知",
        "给学员写报告。",
        "查找上次写给教练的通知。",
        "将“给学员写通知”翻译成英文。",
        "审阅报告，再给学员写意见。",
        "写通知的摘要。",
    ] {
        assert!(choose(&entries, q).is_empty(), "{q}");
    }
}

#[test]
fn english_and_postposed_conditions_stay_local_even_when_pinned() {
    let mut pinned = pref("a", "When writing notices for active members, use a table.");
    pinned["pinned"] = json!(true);
    let entries = [
        pinned,
        pref("b", "For notices to inactive members, use bullet points."),
        pref("c", "I prefer citations when explaining geometry."),
        pref("d", "保留页码，仅在写读书笔记时。"),
    ];
    for (q, expected) in [
        ("Draft a notice to an active member.", "use a table"),
        ("Write a notice for inactive members.", "bullet points"),
        ("Explain geometry.", "citations"),
        ("写一份读书笔记。", "保留页码"),
    ] {
        let text = choose(&entries, q);
        assert!(
            text.contains(expected) && text.lines().count() == 1,
            "{q}: {text}"
        );
    }
    for q in [
        "Do not draft notices for active members.",
        "Review notices for active members.",
        "Draft notices.",
        "Explain geography.",
        "写一份读书报告。",
        "Translate “Explain geometry.”",
    ] {
        assert!(choose(&entries, q).is_empty(), "{q}");
    }
}

#[test]
fn task_overrides_only_the_requested_decisions() {
    let entries = [
        pref("a", "保持简洁。"),
        pref("b", "附上链接。"),
        pref("c", "默认使用表格。"),
        pref("d", "用中文回答。"),
    ];
    for q in [
        "详细展开，表格就免了，用英语回答。",
        "Answer in English, in detail, no tables.",
    ] {
        assert_eq!(choose(&entries, q), "- 附上链接。", "{q}");
    }
    assert_eq!(choose(&entries, "只要代码。"), "");
    assert_eq!(choose(&[pref("a", "默认不用表格。")], "请使用表格。"), "");
    assert!(conflicts_with_language(
        "实现一个函数，不要用 python",
        "默认用 python"
    ));
    assert!(!conflicts_with_language(
        "实现一个函数，别用 java",
        "默认用 python"
    ));
}

#[test]
fn replacement_conflict_and_tie_resolution_are_order_independent() {
    let mut old = pref("old", "不要举例。");
    let mut new = pref("new", "先举例。");
    for items in [[old.clone(), new.clone()], [new.clone(), old.clone()]] {
        assert_eq!(choose(&items, "请解释。"), "");
    }
    old["updated_at"] = json!("2026-01-01T09:30:00+08:00");
    new["updated_at"] = json!("2026-01-01T02:30:00Z");
    assert_eq!(
        choose(&[old.clone(), new.clone()], "请解释。"),
        "- 先举例。"
    );
    old["pinned"] = json!(true);
    assert_eq!(
        choose(&[old.clone(), new.clone()], "请解释。"),
        "- 不要举例。"
    );
    new["supersedes_entry_id"] = json!("old");
    assert_eq!(choose(&[old.clone(), new.clone()], "这次不要举例。"), "");
    new["scope"] = json!("ws:other");
    assert_eq!(
        choose(&[old.clone(), new.clone()], "请解释。"),
        "- 不要举例。"
    );
    new["scope"] = json!("global");
    new["rejected_at"] = json!("2026-02-01T00:00:00Z");
    assert_eq!(choose(&[old, new], "请解释。"), "- 不要举例。");
}

#[test]
fn approved_routines_need_an_explicit_matching_condition() {
    let mut item = pref("routine_history_a", "给店员写交接单时，列出缺货项。");
    item["category"] = json!("workflow");
    item["origin"] = json!("inferred");
    let query = "给店员写一份交接单。";
    let pick = |v: &Value, q| choose(std::slice::from_ref(v), q);
    assert_eq!(pick(&item, query), "");
    item["pinned"] = json!(true);
    assert_eq!(pick(&item, query), "- 给店员写交接单时，列出缺货项。");
    assert_eq!(pick(&item, "审阅交接单。"), "");
    assert_eq!(pick(&item, "给顾客写交接单。"), "");
    item["scope"] = json!("ws:shop");
    assert_eq!(pick(&item, query), "");
    item["scope"] = json!("global");
    item["value"] = json!("列出缺货项。");
    item["label"] = json!("给店员写交接单");
    assert_eq!(pick(&item, query), "");
}

#[test]
fn a_custom_dimension_never_uses_file_order_as_the_tie_breaker() {
    let mut a = pref("one", "主题色用蓝色。");
    let mut b = pref("two", "主题色用绿色。");
    a["meta"] = json!({"dimension":"Theme"});
    b["meta"] = json!({"dimension":"theme"});
    a["updated_at"] = json!("2026-04-01T08:00:00.055+08:00");
    b["updated_at"] = json!("2026-04-01T00:00:00.055Z");
    assert_eq!(choose(&[a.clone(), b.clone()], "配色"), "");
    b["updated_at"] = json!("2026-04-01T00:00:00.180Z");
    assert_eq!(choose(&[a, b], "配色"), "- 主题色用绿色。");
}

#[test]
fn unrelated_or_unapproved_entries_and_raw_evidence_cannot_escape() {
    let overrides = [
        json!({"user_id":"another"}),
        json!({"visibility":"blog-public"}),
        json!({"scope":"ws:notes"}),
        json!({"scope":"ws:other"}),
        json!({"scope":"domain:private"}),
        json!({"status":"draft"}),
        json!({"status":"rejected"}),
        json!({"origin":"inferred","pinned":false}),
        json!({"key":"episode_history"}),
        json!({"key":"decision_local"}),
        json!({"key":"lesson_local"}),
        json!({"key":"routine_history"}),
        json!({"value":"ｔｏｋｅｎ＝synthetic-12345"}),
        json!({"value":"使用 /home/synthetic/private.txt"}),
    ];
    let mut entries = vec![pref("approved", "直说重点。")];
    entries[0]["evidence"] =
        json!({"excerpt":"private excerpt", "source_session_id":"private session"});
    for changes in overrides {
        let mut item = pref("local", "不应出现");
        item["pinned"] = json!(true);
        item.as_object_mut()
            .unwrap()
            .extend(changes.as_object().unwrap().clone());
        entries.push(item);
    }
    assert_eq!(
        choose(&entries, "ws:notes ws:other domain:private"),
        "- 直说重点。"
    );
}
