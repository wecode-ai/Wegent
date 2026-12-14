// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use serde_json::json;

use super::*;

fn binding() -> CardBinding {
    serde_json::from_value(json!({
        "channel_id": 17,
        "user_id": 7,
        "task_id": 10,
        "subtask_id": 12,
        "incoming_data": {
            "senderStaffId": "issuer",
            "senderCorpId": "company",
            "conversationId": "bound-group",
            "conversationType": "2",
        },
        "config": {},
        "ready": true,
    }))
    .unwrap()
}

fn callback(actor: &str) -> Value {
    json!({
        "type": "actionCallback", "corpId": "company", "userId": actor,
        "userIdType": 1, "spaceType": "im", "spaceId": "bound-group"
    })
}

#[test]
fn same_application_staff_and_bound_group_are_required() {
    let binding = binding();
    let approved = callback("collaborator");
    let actor = verify_card_actor(17, &binding, &approved).unwrap();
    assert_eq!(actor.staff_id(), "collaborator");
    assert_eq!(actor.corporation_id(), "company");

    use CardIdentityRejection::*;
    assert_eq!(
        verify_card_actor(18, &binding, &approved).err(),
        Some(WrongChannelOrCompany)
    );
    for (field, value, reason) in [
        ("corpId", json!("another-company"), WrongChannelOrCompany),
        ("userIdType", json!("1"), InvalidStaffIdentity),
        ("userId", json!(" "), InvalidStaffIdentity),
        ("spaceType", json!("other"), WrongGroup),
        ("spaceId", json!("other-group"), WrongGroup),
    ] {
        let mut payload = approved.clone();
        payload[field] = value;
        assert_eq!(
            verify_card_actor(17, &binding, &payload).err(),
            Some(reason)
        );
    }
}

#[test]
fn direct_and_runtime_cards_allow_only_the_original_issuer() {
    use CardIdentityRejection::OriginalIssuerOnly;
    let other = callback("collaborator");
    let issuer = callback("issuer");
    let mut runtime = binding();
    runtime.runtime_task = json!({"name": "local-task"}).as_object().cloned();
    let mut direct = binding();
    direct
        .incoming_data
        .insert("conversationType".into(), json!("1"));
    for binding in [runtime, direct] {
        assert_eq!(
            verify_card_actor(17, &binding, &other).err(),
            Some(OriginalIssuerOnly)
        );
        assert!(verify_card_actor(17, &binding, &issuer).is_ok());
    }
}

struct Directory;

impl CardAccountDirectory for Directory {
    async fn map_staff(
        &self,
        actor: &VerifiedCardActor<'_>,
    ) -> anyhow::Result<Option<MappedStaff>> {
        Ok(match actor.staff_id() {
            "alias" => Some(MappedStaff {
                user_name: "issuer".into(),
                email: None,
            }),
            "collaborator" => Some(MappedStaff {
                user_name: "directory-name".into(),
                email: Some("collaborator@example.invalid".into()),
            }),
            _ => None,
        })
    }

    async fn by_id(&self, user_id: i64) -> anyhow::Result<Option<CardAccount>> {
        Ok(Some(CardAccount {
            user_id,
            active: user_id != 9,
        }))
    }

    async fn by_email(&self, email: &str) -> anyhow::Result<Option<CardAccount>> {
        assert_eq!(email, "collaborator@example.invalid");
        Ok(Some(CardAccount {
            user_id: 12,
            active: true,
        }))
    }

    async fn by_name(&self, user_name: &str) -> anyhow::Result<Option<CardAccount>> {
        Ok(match user_name {
            "issuer" => Some(CardAccount {
                user_id: 7,
                active: true,
            }),
            "inactive" => Some(CardAccount {
                user_id: 8,
                active: false,
            }),
            _ => None,
        })
    }
}

#[tokio::test]
async fn card_account_must_be_active_and_distinct_for_group_collaboration() {
    use CardIdentityRejection::*;
    let binding = binding();
    for (staff, mapping, expected) in [
        (
            "collaborator",
            CardUserMapping::SelectUser {
                target_user_id: Some(8),
            },
            Err(SharedAccountCannotCollaborate),
        ),
        (
            "issuer",
            CardUserMapping::SelectUser {
                target_user_id: Some(8),
            },
            Err(IssuerAccountChanged),
        ),
        (
            "issuer",
            CardUserMapping::SelectUser {
                target_user_id: Some(9),
            },
            Ok(7),
        ),
        ("alias", CardUserMapping::StaffId, Err(ActorsShareAccount)),
        ("inactive", CardUserMapping::StaffId, Err(AccountNotFound)),
        ("collaborator", CardUserMapping::Email, Ok(12)),
    ] {
        let mut payload = callback(staff);
        payload["taskId"] = json!(9999);
        payload["wegentUserId"] = json!(8888);
        let actor = verify_card_actor(17, &binding, &payload).unwrap();
        let actual = resolve_card_account(&Directory, mapping, &actor)
            .await
            .map(|account| {
                assert_eq!(account.issuer_user_id(), 7);
                assert_eq!(account.legacy_task_id(), Some(10));
                assert!(account.can_join_bound_group());
                account.user_id()
            })
            .map_err(|error| error.downcast::<CardIdentityRejection>().unwrap());
        assert_eq!(actual, expected);
    }
}
