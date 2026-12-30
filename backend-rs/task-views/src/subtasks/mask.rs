// SPDX-License-Identifier: Apache-2.0
//! Response masking, in the same order as shared.utils.sensitive_data_masker.
use regex::{Captures, Regex};
use serde_json::Value;
use std::sync::LazyLock;

const SENSITIVE: &[&str] = &[
    r#"_TOKEN"#,
    r#"TOKEN_A"#,
    r#"_KEY"#,
    r#"PASSWORD"#,
    r#"PASSWD"#,
    r#"_SECRET"#,
    r#"_AUTH"#,
    r#"CREDENTIAL"#,
    r#"DATABASE_URL"#,
    r#"DB_URL"#,
    r#"ANTHROPIC"#,
    r#"OPENAI"#,
    r#"GITHUB_TOKEN"#,
    r#"GITLAB_TOKEN"#,
    r#"AWS_ACCESS"#,
    r#"AWS_SECRET"#,
    r#"OIDC_"#,
    r#"AES_KEY"#,
    r#"AES_IV"#,
    r#"ENCRYPTION"#,
];
const EXEMPT: &[&str] = &[
    r#"_HOST"#,
    r#"_PORT"#,
    r#"_ADDR"#,
    r#"SERVICE_"#,
    r#"KUBERNETES_"#,
    r#"_TCP_"#,
    r#"_UDP_"#,
    r#"PORT_"#,
    r#"_URL"#,
];
static PATTERNS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r#"(github_pat_[a-zA-Z0-9_]+)"#,
        r#"(ghp_[a-zA-Z0-9]{36,})"#,
        r#"(gho_[a-zA-Z0-9]{36,})"#,
        r#"(glpat-[a-zA-Z0-9_\-]{20,})"#,
        r#"(sk-[a-zA-Z0-9]{48,})"#,
        r#"(sk-ant-[a-zA-Z0-9\-_]{95,})"#,
        r#"(AKIA[0-9A-Z]{16})"#,
        r#"\b(aws[_-]?secret[_-]?(?:access[_-]?)?key["\s:=]+)([a-zA-Z0-9/+=]{40})\b"#,
        r#"(secret[_-]?(?:access[_-]?)?key["\s:=]+)([a-zA-Z0-9/+=]{40})\b"#,
        r#"(token["\s:=]+)([a-zA-Z0-9_\-\.]+)"#,
        r#"(secret["\s:=]+)([a-zA-Z0-9_\-\.]+)"#,
        r#"(api[_-]?key["\s:=]+)([a-zA-Z0-9_\-\.]+)"#,
        r#"(auth[_-]?token["\s:=]+)([a-zA-Z0-9_\-\.]+)"#,
        r#"(eyJ[a-zA-Z0-9_-]+\.eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+)"#,
        r#"(password["\s:=]+)([^\s"\']+)"#,
        r#"(passwd["\s:=]+)([^\s"\']+)"#,
        r#"(pwd["\s:=]+)([^\s"\']+)"#,
        r#"(mysql://[^:]+:)([^@]+)(@)"#,
        r#"(postgresql://[^:]+:)([^@]+)(@)"#,
        r#"(mongodb://[^:]+:)([^@]+)(@)"#,
        r#"(-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]+?-----END [A-Z ]+PRIVATE KEY-----)"#,
    ]
    .into_iter()
    .map(|pattern| Regex::new(&format!("(?im){pattern}")).unwrap())
    .collect()
});
static EXPORT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)(export\s+)([A-Z_][A-Z0-9_]*)(=)(["']?)([^"'\s]+)(["']?)"#).unwrap()
});

fn sensitive(key: &str) -> bool {
    let key = key.to_ascii_uppercase();
    !EXEMPT.iter().any(|s| key.contains(s)) && SENSITIVE.iter().any(|s| key.contains(s))
}

fn masked(value: &str) -> String {
    let n = value.chars().count();
    if n <= 8 {
        return "*".repeat(n);
    }
    format!(
        "{}************{}",
        value.chars().take(4).collect::<String>(),
        value.chars().skip(n - 4).collect::<String>()
    )
}

pub(super) fn text(value: &str) -> String {
    let mut result = value.to_owned();
    for pattern in PATTERNS.iter() {
        if let std::borrow::Cow::Owned(changed) =
            pattern.replace_all(&result, |c: &Captures<'_>| {
                if c.len() == 2 {
                    masked(&c[1])
                } else {
                    format!(
                        "{}{}{}",
                        &c[1],
                        masked(&c[2]),
                        c.get(3).map_or("", |m| m.as_str())
                    )
                }
            })
        {
            result = changed;
        }
    }
    EXPORT
        .replace_all(&result, |c: &Captures<'_>| {
            if sensitive(&c[2]) {
                format!(
                    "{}{}{}{}{}{}",
                    &c[1],
                    &c[2],
                    &c[3],
                    &c[4],
                    masked(&c[5]),
                    &c[6]
                )
            } else {
                c[0].to_string()
            }
        })
        .into_owned()
}

pub(super) fn result(v: &mut Value) {
    match v {
        Value::String(s) => *s = text(s),
        Value::Object(obj) => {
            for (key, value) in obj {
                if let Value::String(s) = value
                    && sensitive(key)
                {
                    *s = masked(s);
                } else {
                    result(value);
                }
            }
        }
        Value::Array(items) => items.iter_mut().for_each(result),
        _ => {}
    }
}

#[test]
fn masks_nested_credentials_but_preserves_exempt_keys() {
    let mut val = serde_json::json!({"source":{"session_key":"abcd123456789xyzq","token_url":"https://example.org"},"nested":[{"password":"small"}]});
    result(&mut val);
    assert_eq!(val["source"]["session_key"], "abcd************xyzq");
    assert_eq!(val["source"]["token_url"], "https://example.org");
    assert_eq!(val["nested"][0]["password"], "*****");
    assert_eq!(text("password=small"), "password=*****");
}
