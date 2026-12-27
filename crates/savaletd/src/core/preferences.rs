//! Local, literal task matching for the standalone Core. This module has no
//! access to the store or grants. A match can only narrow approved candidates.
use regex::Regex;
use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};

const PUNCTUATION: [char; 6] = [',', ';', '.', '。', '!', '?'];
static NEGATIVE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"不(?:要|用|必|需|能|得|许|准|再|想|看|读|使|按|参考|沿用|考虑|涉及|谈|聊|是|写|做|讲|审|加|带|举|附|含|提供|采用|依赖)|",
        r"无需|请勿|别|禁止|避免|拒绝|忽略|无视|省略|排除|停用|关闭|禁用|取消|跳过|抛开|忘掉|",
        r"(?-u:\b)(?:no|not|never|don['’]?t|without|avoid|ignore|disregard|skip|disable|",
        r"exclude|omit|forget|instead of|stop using|turn off|set aside|opt out of)(?-u:\b)"
    ))
    .unwrap()
});

// Inspect the entire request before reading user-profile.json. A local
// override in a separate clause ("no tables, use my preferences") is fine.
pub(super) fn declined(query: &str) -> bool {
    static PROFILE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"偏好|画像|喜好|习惯|记忆|个性化|个人(?:档案|资料)|历史对话|聊天历史|",
            r"(?-u:\b)(?:(?:user[_-])?profiles?|preferences?|prefs|memories|memory|habits?|",
            r"personali[sz](?:e|ing|ation)|(?:chat|conversation) history)(?-u:\b)"
        ))
        .unwrap()
    });
    static OFF: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"^[ ,]*(?:(?:这次|本次|本轮|这回|请|就|先|都|暂时|全部|统统|一律)*",
            r"(?:放在?一边|关掉|关闭|禁用|忽略|跳过|停用|作废|不生效|不用|不要用?|别用|别参考|不参考|不考虑)(?:了|吧)?(?:[,;。.!? ]|$)|",
            r"(?:(?:please|should|must|are|is|be|this time|for now) )*",
            r"(?:off|ignored|disabled|excluded|(?:set )?aside|out of|left out|not (?:be )?(?:used|applied|read|included))\b)"
        )).unwrap()
    });
    let refused = |text: &str| {
        PROFILE.find_iter(text).any(|m| {
            let before = text[..m.start()]
                .rsplit(PUNCTUATION)
                .next()
                .unwrap_or_default();
            NEGATIVE.is_match(before) || OFF.is_match(&text[m.end()..])
        })
    };
    refused(query) || (query.contains(' ') && refused(&query.replace(' ', "")))
}

pub(super) fn negated(before: &str, after: &str) -> bool {
    static POST: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:这次|本次|就|都|先|请|也|暂时)*(?:不需要|不用|不要|别用|不必|免了|去掉|省略|取消)|^(?:(?:are|is|should be) )?(?:not (?:needed|required)|unnecessary|omitted|excluded)\b").unwrap()
    });
    NEGATIVE.is_match(before.rsplit(PUNCTUATION).next().unwrap_or_default())
        || POST.is_match(after.trim_start())
}

// Each task binds its own recipient, operation and object. Require the
// whole remaining object, so "write a summary of X" cannot match "write X".
#[derive(Default)]
struct Task {
    operation: &'static str,
    audience: String,
    object: String,
}

fn task(text: &str, product: bool) -> Task {
    static LEAD: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"^(?:请你?|帮我|麻烦|能否|先|再|我在|每次|平时|以后|当我|please |(?:i|we|you) )+",
        )
        .unwrap()
    });
    static VERB: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?P<write>起草|草拟|撰写|编写|写|\b(?:draft(?:ing)?|writ(?:e|ing)|create)\b)|",
            r"(?P<review>检查|审阅|审核|核对|\b(?:review|check)(?:ing)?\b)|",
            r"(?P<explain>解释|讲解?|什么是|介绍|\b(?:explain(?:ing)?|what is)\b)"
        ))
        .unwrap()
    });
    static ARTICLE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:一下|(?:一|这|那)[篇份个封段张则]|个|(?:the|a|an|my|our) )+").unwrap()
    });
    static ROLE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?:面向|给|为)(.+)$").unwrap());
    static RECIPIENT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^给(.+?)的(.+)$").unwrap());
    let text = LEAD.replace(text.trim_matches([' ', '。', '.', '!', '?']), "");
    let mut task = Task::default();
    let mut object = text.as_ref();
    if let Some(m) = VERB.captures(&text) {
        let verb = m.get(0).unwrap();
        let prefix = text[..verb.start()].trim();
        let role = ROLE.captures(prefix);
        if prefix.is_empty() || role.is_some() {
            task.operation = if m.name("write").is_some() {
                "write"
            } else if m.name("review").is_some() {
                "review"
            } else {
                "explain"
            };
            task.audience = role.map(|v| v[1].to_string()).unwrap_or_default();
            object = text[verb.end()..].trim();
        }
    } else if product {
        task.operation = "write";
    }
    let noun = ARTICLE.replace(object, "");
    object = noun.trim();
    if task.audience.is_empty() && !task.operation.is_empty() {
        if let Some(role) = RECIPIENT.captures(object) {
            task.audience = role[1].to_string();
            object = role.get(2).unwrap().as_str();
        } else if let Some((noun, audience)) = object
            .split_once(" for ")
            .or_else(|| object.split_once(" to "))
        {
            task.audience = ARTICLE.replace(audience, "").into_owned();
            object = noun;
        }
    }
    task.object = object.trim().to_string();
    task
}

impl Task {
    fn matches(&self, wanted: &Self) -> bool {
        fn same(a: &str, b: &str) -> bool {
            a == b
                || (a.is_ascii()
                    && (a.strip_suffix('s') == Some(b) || b.strip_suffix('s') == Some(a)))
        }
        self.operation == wanted.operation
            && !wanted.object.is_empty()
            && (wanted.audience.is_empty() || same(&self.audience, &wanted.audience))
            && (same(&self.object, &wanted.object)
                || self.operation == "explain"
                    && matches!(wanted.object.as_str(), "概念" | "原理" | "concepts"))
    }
}

// Record both polarities so a tie can block lower priority alternatives.
#[derive(Default, Clone, Copy)]
pub(super) struct Choices {
    yes: u32,
    no: u32,
}

impl Choices {
    fn parse(text: &str) -> Self {
        // Each pair describes opposite ends of one axis. An empty second
        // pattern means the only opposite is a local negation of the first.
        static AXES: LazyLock<Vec<(u32, bool, Regex)>> = LazyLock::new(|| {
            [
                (r"表格|\btables?\b", r"只用纯文本|\bplain text only\b"),
                (r"举(?:一?个)?例|例子|示例|实例|\bexamples?\b", ""),
                (r"类比|比喻|打比方|\banalog(?:y|ies)\b", ""),
                (r"链接|网址|\blinks?\b", ""),
                (r"出处|来源|引用|参考文献|\b(?:citations?|sources?|references?)\b", ""),
                (r"测试|\btests?\b", ""),
                (r"分点|逐条|项目符号|\bbullet(?:s|ed)?\b", ""),
                (r"步骤|分步|\bsteps?\b", ""),
                (r"先(?:给出?|说|讲)?结论|结论先行|\bconclusion first\b",
                 r"最后(?:给出?|说|讲)?结论|先(?:讲|说|分析)(?:原因|理由|过程)|\b(?:reasoning first|conclusion last)\b"),
                (r"简洁|简短|精简|简明|一句话|\b(?:brief|concise|short|one sentence)\b",
                 r"详细|深入|展开|详尽|\b(?:in detail|detailed|thoroughly)\b"),
                (r"正式|书面语|\bformal\b", r"轻松|口语|\b(?:informal|casual)\b"),
                (r"中文|汉语|\bchinese\b", r"英文|英语|\benglish\b"),
            ].into_iter().enumerate().flat_map(|(i, (a, b))| {
                [(true, a), (false, b)].into_iter().filter(|(_, s)| !s.is_empty())
                    .map(move |(yes, rule)| (1 << i, yes, Regex::new(rule).unwrap()))
            }).collect()
        });
        let mut result = Self::default();
        for (bit, yes, re) in AXES.iter() {
            if let Some(m) = re.find(text) {
                if *yes != negated(&text[..m.start()], &text[m.end()..]) {
                    result.yes |= bit;
                } else {
                    result.no |= bit;
                }
            }
        }
        result
    }

    fn conflicts(self, other: Self) -> bool {
        self.yes & other.no != 0 || self.no & other.yes != 0
    }

    fn include(&mut self, other: Self) {
        self.yes |= other.yes;
        self.no |= other.no;
    }
}

// Catalog timestamps normalize zone offsets to UTC seconds. Keep the
// fractional part of profile revisions made in the same second.
pub(super) fn updated_at(raw: &str) -> Option<String> {
    let mut utc = savalet_catalog::normalize_datetime(raw)?;
    if let Some((_, rest)) = raw.split_once('.') {
        let digits = rest.split(|c: char| !c.is_ascii_digit()).next()?;
        utc.push_str(digits.trim_end_matches('0'));
    }
    Some(utc)
}

pub(super) struct Candidate<'a> {
    pub priority: (bool, bool, Specificity, bool, Option<String>),
    pub rank: u8,
    pub key: &'a str,
    pub field: Option<String>,
    pub choices: Choices,
    pub text: String,
}

#[derive(PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Specificity {
    General,
    Task,
    Recipient,
}

pub(super) fn render(mut rows: Vec<Candidate<'_>>, budget: usize) -> (String, bool) {
    rows.sort_by(|a, b| b.priority.cmp(&a.priority).then(b.rank.cmp(&a.rank)));
    let mut keys = HashSet::new();
    let mut fields = HashSet::new();
    let mut seen = HashSet::new();
    let mut chosen = Choices::default();
    let mut text = String::new();
    let mut truncated = false;
    // Accumulate all decisions at the same priority before emitting any of
    // them. Opposite choices in a tie exclude both, regardless of file order.
    for group in rows.chunk_by(|a, b| a.priority == b.priority) {
        let mut decisions = Choices::default();
        let mut values = HashMap::new();
        let eligible = group.iter().filter(|row| {
            !row.choices.conflicts(chosen)
                && !keys.contains(&(row.rank, row.key))
                && row
                    .field
                    .as_ref()
                    .is_none_or(|field| !fields.contains(field))
        });
        let mut candidates = vec![];
        for row in eligible {
            decisions.include(row.choices);
            if let Some(field) = &row.field {
                let value = values.entry(field).or_insert(Some(&row.text));
                if *value != Some(&row.text) {
                    *value = None;
                }
            }
            candidates.push(row);
        }
        chosen.include(decisions);
        fields.extend(values.keys().copied());
        for row in candidates {
            if !row.key.is_empty() && !keys.insert((row.rank, row.key))
                || row.choices.conflicts(decisions)
                || row
                    .field
                    .as_ref()
                    .is_some_and(|field| values[field].is_none())
                || !seen.insert(&row.text)
            {
                continue;
            }
            let prefix = if text.is_empty() { "- " } else { "\n- " };
            if text.chars().count() + prefix.len() + row.text.chars().count() <= budget {
                text.push_str(prefix);
                text.push_str(&row.text);
            } else {
                truncated = true;
            }
        }
    }
    (text, truncated)
}

pub(super) struct Request {
    pub positive: String,
    tasks: Vec<Task>,
    choices: Choices,
    pub reserved: bool,
}

impl Request {
    pub(super) fn new(query: &str) -> Self {
        static QUOTE: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r#"[“「"‘][^”」"’]*[”」"’]"#).unwrap());
        static BREAK: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"[,;。.!?]|而是|改为|改成|然后|接着|\b(?:but|and then)\b").unwrap()
        });
        static RESERVED: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(concat!(
                r"只(?:要|给我?|输出|返回)(?:代码|答案|结论|结果|译文|json|csv)|",
                r"\b(?:(?:code|answer|result|json|csv) only|(?:only|just) (?:the )?(?:code|answer|result))\b"
            )).unwrap()
        });
        let unquoted = QUOTE.replace_all(query, " ");
        let parts = BREAK
            .split(&unquoted)
            .filter(|s| !s.contains("无关") && !s.contains("不相关"))
            .map(|clause| {
                NEGATIVE
                    .find(clause)
                    .map_or(clause, |m| &clause[..m.start()])
                    .trim()
            })
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>();
        Self {
            positive: parts.join(","),
            tasks: parts.iter().map(|s| task(s, false)).collect(),
            choices: Choices::parse(&unquoted),
            reserved: RESERVED.is_match(&unquoted),
        }
    }

    // Split at a conditional marker, never match the preferred method itself.
    pub(super) fn applicable(&self, value: &str) -> Option<(Specificity, Choices)> {
        static HEAD: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(concat!(
                r"^(?:([^,。;]+?)(?:的时候|时)[, ]*|",
                r"(?:when(?:ever)?|while|for|in) ([^,]+?)(?:, *| i prefer ))(.+)$"
            ))
            .unwrap()
        });
        static TAIL: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"^(.+?)(?:[, ]*(?:仅限|仅|只)?在([^,。;]+?)(?:的时候|时)| (?:when|for) (.+?))[。.]?$").unwrap()
        });
        static UNRESOLVED: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"仅在|仅限|除非|除外|如果|的时候|^(?:每次|面向)|\b(?:unless|except|whenever|when|if)\b").unwrap()
        });
        static TALK: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"演讲|汇报|技术分享|讲座|交流会|开场白|幻灯片|演示文稿").unwrap()
        });
        let (condition, action, product) = if let Some(m) = HEAD.captures(value) {
            (m.get(1).or(m.get(2)), m.get(3)?, value.starts_with("for "))
        } else if let Some(m) = TAIL.captures(value) {
            (m.get(2).or(m.get(3)), m.get(1)?, value.contains(" for "))
        } else {
            if UNRESOLVED.is_match(value) {
                return None;
            }
            let choices = Choices::parse(value);
            return (!self.choices.conflicts(choices)).then_some((Specificity::General, choices));
        };
        let condition = condition?.as_str();
        let action = action.as_str();
        if UNRESOLVED.is_match(action) {
            return None;
        }
        let wanted = task(condition, product);
        let presentation = matches!(
            condition.trim_start_matches('做'),
            "技术分享" | "技术汇报" | "演讲" | "报告" | "技术交流会"
        );
        if !self.tasks.iter().any(|t| t.matches(&wanted))
            && !(presentation && TALK.is_match(&self.positive))
        {
            return None;
        }
        let choices = Choices::parse(action);
        let specificity = if wanted.audience.is_empty() {
            Specificity::Task
        } else {
            Specificity::Recipient
        };
        (!self.choices.conflicts(choices)).then_some((specificity, choices))
    }
}
