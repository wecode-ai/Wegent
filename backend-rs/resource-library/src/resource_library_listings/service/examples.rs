// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! The request and response models both validate MarketplaceExampleConversation.
use super::{FastApiError, MysqlResult, Source};
use crate::resource_library_listings::models::ExampleConversation;
use serde_json::{Value, json};

fn validate(entry: &Value, index: usize) -> Result<ExampleConversation, Vec<Value>> {
    let mut errors = vec![];
    if !entry.is_object() {
        return Err(vec![
            json!({"loc":["body","example_conversations",index],"input":entry,"type":"model_attributes_type","msg":"Input should be a valid dictionary or object to extract fields from"}),
        ]);
    }
    let mut field = |name: &str, max: usize| {
        let loc = json!(["body", "example_conversations", index, name]);
        let input = &entry[name];
        let Some(raw) = input.as_str() else {
            errors.push(if entry.get(name).is_none(){
                json!({"loc":loc,"input":entry,"type":"missing","msg":"Field required"})
            }else{
                json!({"loc":loc,"input":input,"type":"string_type","msg":"Input should be a valid string"})
            });
            return String::new();
        };
        let value = raw.trim();
        if raw.chars().count() > max {
            errors.push(json!({"loc":loc,"input":input,"type":"string_too_long","msg":format!("String should have at most {max} characters"),"ctx":{"max_length":max}}));
        } else if name == "title" && raw.is_empty() {
            errors.push(json!({"loc":loc,"input":input,"type":"string_too_short","msg":"String should have at least 1 character","ctx":{"min_length":1}}));
        } else {
            let reason = match name {
                "title" if value.is_empty() => Some("Example conversation title is required"),
                "url" if !http_url(value) => {
                    Some("Example conversation URL must use HTTP or HTTPS")
                }
                _ => None,
            };
            if let Some(reason) = reason {
                errors.push(json!({"loc":loc,"input":input,"type":"value_error","msg":format!("Value error, {reason}"),"ctx":{"error":{}}}));
            }
        }
        value.to_owned()
    };
    let example = ExampleConversation {
        title: field("title", 100),
        url: field("url", 2048),
    };
    if errors.is_empty() {
        Ok(example)
    } else {
        Err(errors)
    }
}

fn http_url(value: &str) -> bool {
    value.split_once("://").is_some_and(|(scheme, rest)| {
        (scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https"))
            && !rest
                .split(['/', '?', '#'])
                .next()
                .unwrap_or_default()
                .is_empty()
    })
}

pub(super) fn normalize(values: &mut Value) -> Result<(), FastApiError> {
    let Some(entries) = values.as_array_mut() else {
        return Ok(());
    };
    let mut errors = vec![];
    for (index, entry) in entries.iter_mut().enumerate() {
        match validate(entry, index) {
            Ok(example) => *entry = json!(example),
            Err(e) => errors.extend(e),
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(FastApiError::request_validation(errors))
    }
}

pub(super) fn stored(source: &Source<'_>) -> MysqlResult<Vec<ExampleConversation>> {
    if source.kind != "Team" {
        return Ok(vec![]);
    }
    let Some(entries) = source
        .payload
        .and_then(|p| p.spec.capability.as_ref())
        .and_then(|c| c.marketplace.as_ref())
        .and_then(|m| m.example_conversations.as_ref())
        .and_then(Value::as_array)
    else {
        return Ok(vec![]);
    };
    entries
        .iter()
        .enumerate()
        .map(|(i, e)| {
            validate(e, i).map_err(|_| brz_mysql::MysqlError::Decode {
                column: "kinds_json.spec.capability.marketplace.exampleConversations".into(),
                expected: "MarketplaceExampleConversation",
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn example_validation_trims_and_drops_extras() {
        let mut examples = json!([{"title":" Demo ","url":" HTTPS://example.org/x ","unused":42}]);
        normalize(&mut examples).unwrap();
        assert_eq!(
            examples,
            json!([{"title":"Demo","url":"HTTPS://example.org/x"}])
        );
        for invalid in [
            json!({}),
            json!({"title":" ","url":"https://a"}),
            json!({"title":"T","url":"file:///a"}),
            json!({"title":"T","url":"http:///a"}),
            json!({"title":"a".repeat(101),"url":"https://a"}),
        ] {
            assert!(normalize(&mut json!([invalid])).is_err());
        }
    }
}
