// SPDX-License-Identifier: Apache-2.0

//! The authorized recipient determines which context can enter a turn and
//! which response can leave it. Delivery never infers a capability from content.
use super::*;
use delivery::failed;

#[derive(Serialize, PartialEq)]
pub(super) struct Recipient {
    pub name: String,
    pub description: String,
    pub policy: ReplyPolicy,
}

#[derive(Serialize, PartialEq)]
pub(super) enum ReplyPolicy {
    Message,
    PublishedReferences { items: Vec<Value>, truncated: bool },
}

impl Recipient {
    pub fn member(name: String, policy: ReplyPolicy) -> Self {
        let description = match policy {
            ReplyPolicy::Message => "Member's default assistant. Only this exchange is available.",
            ReplyPolicy::PublishedReferences { .. } => {
                "Selects requester-readable published references."
            }
        };
        Self {
            name,
            description: description.into(),
            policy,
        }
    }

    pub fn add_context(&self, payload: &mut Value, history: Value) {
        match &self.policy {
            ReplyPolicy::Message => payload["history"] = history,
            ReplyPolicy::PublishedReferences { items, .. } => {
                payload["history"] = json!([]);
                payload["references"] = json!(items);
            }
        }
    }

    pub fn project(&self, target: &Target, response: &Value) -> Result<Value> {
        let mut result = json!(target.address()?);
        match &self.policy {
            ReplyPolicy::PublishedReferences { items, truncated } => {
                result["items"] = Value::Array(selected(response, items)?);
                result["truncated"] = json!(truncated);
            }
            ReplyPolicy::Message => {
                let answer = &response["answer"];
                if !valid_content(answer) {
                    return Err(failed());
                }
                result["answer"] = answer.clone();
            }
        }
        result["name"] = json!(self.name);
        Ok(result)
    }
}

fn selected(reply: &Value, refs: &[Value]) -> Result<Vec<Value>> {
    let indices = reply["selected"].as_array().ok_or_else(failed)?;
    let mut seen = BTreeSet::new();
    for i in indices {
        if !seen.insert(
            i.as_u64()
                .filter(|&n| n < refs.len() as u64)
                .ok_or_else(failed)? as usize,
        ) {
            return Err(failed());
        }
    }
    // Project only verified records, in source order. The receiver cannot inject text.
    Ok(seen.into_iter().map(|i| refs[i].clone()).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn assistant_text_is_never_a_delivery_source() {
        let refs = [json!({"documentId":8}), json!({"documentId":9})];
        assert_eq!(
            selected(&json!({"selected":[1],"answer":"private"}), &refs).unwrap(),
            vec![refs[1].clone()]
        );
        for reply in [
            json!({"answer":"private"}),
            json!({"selected":[1,1]}),
            json!({"selected":[2]}),
            json!({"selected":[-1]}),
        ] {
            assert!(selected(&reply, &refs).is_err());
        }
    }
}
