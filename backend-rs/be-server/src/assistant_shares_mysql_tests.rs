//! Exercise real share grants, updates and notification transactions on an isolated schema.
use super::*;
use crate::AppState;
use crate::auth::AppAuthenticator;
use brz_http_server::StatusCode;
use brz_mysql::MysqlService;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const OWNER: i32 = 7101;
const RECIPIENT: i32 = 7102;
const STRANGER: i32 = 7103;

pub(super) fn user(id: i32) -> SessionUser {
    let now = chrono::Utc::now().naive_utc();
    SessionUser(crate::auth::UserRow {
        id,
        user_name: format!("share-fixture-{id}"),
        users_password_hash: String::new(),
        email: None,
        git_info: Json(brz_json::OpaqueJson::from(json!({}))),
        is_active: 1,
        role: "user".into(),
        auth_source: "password".into(),
        preferences: String::new(),
        created_at: now,
        updated_at: now,
    })
}

fn assistant(id: &str, prompt: &str) -> Definition {
    serde_json::from_value(json!({
        "kind":"assistant",
        "definition":{"id":id,"name":id,"prompt":prompt}
    }))
    .unwrap()
}

pub(super) fn team(id: &str, with_reviewer: bool) -> Definition {
    let members = if with_reviewer {
        json!({"data":"Verify figures","review":"Check the report"})
    } else {
        json!({"data":"Verify figures"})
    };
    serde_json::from_value(json!({
        "kind":"team",
        "definition":{"id":id,"name":id,"leadId":"data","members":members}
    }))
    .unwrap()
}

pub(crate) async fn verify(mysql: &MysqlService) -> anyhow::Result<()> {
    for id in [OWNER, RECIPIENT, STRANGER] {
        mysql.execute(
            "INSERT INTO users(id,user_name,password_hash,is_active,`role`,auth_source,preferences,git_info,created_at,updated_at) VALUES (?,?,'',TRUE,'user','password','{}','{}',NOW(),NOW())",
            (id,format!("share-fixture-{id}")),
        ).await?;
    }
    let state = crate::app_test_support::app(mysql.clone());
    for (name, allow_copy) in [("weekly", true), ("release", false)] {
        publish_share(
            &state.mysql,
            &state.redis,
            &state.issue_im_recipient,
            user(OWNER).into(),
            PublishShare {
                recipient_user_id: RECIPIENT,
                allow_copy,
                root: team(name, false),
                assistants: vec![assistant("data", "Original prompt")],
                base_revisions: BTreeMap::new(),
            },
        )
        .await
        .unwrap();
    }

    assert_eq!(
        list_shares(&state.mysql, user(OWNER).into())
            .await
            .unwrap()
            .publication_revisions,
        BTreeMap::from([
            ("assistant:data".into(), 1),
            ("team:release".into(), 1),
            ("team:weekly".into(), 1)
        ])
    );

    assert!(
        get_share(&state.mysql, user(RECIPIENT), OWNER, "team", "weekly")
            .await
            .is_ok()
    );
    assert_eq!(
        get_share(&state.mysql, user(STRANGER), OWNER, "team", "weekly")
            .await
            .err()
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND,
    );
    assert_eq!(
        get_snapshot(
            &state.mysql,
            user(RECIPIENT).into(),
            OWNER,
            "team",
            "weekly",
            "direct"
        )
        .await
        .err()
        .unwrap()
        .status(),
        StatusCode::NOT_FOUND,
    );
    let active = set_direct_use(
        &state.mysql,
        user(RECIPIENT).into(),
        OWNER,
        "team",
        "weekly",
        DirectUse { enabled: true },
    )
    .await
    .unwrap();
    assert!(active.direct_enabled);
    assert_eq!(
        get_snapshot(
            &state.mysql,
            user(RECIPIENT).into(),
            OWNER,
            "team",
            "release",
            "copy"
        )
        .await
        .err()
        .unwrap()
        .status(),
        StatusCode::NOT_FOUND,
    );
    let copied = get_snapshot(
        &state.mysql,
        user(RECIPIENT).into(),
        OWNER,
        "team",
        "weekly",
        "copy",
    )
    .await
    .unwrap();
    assert_eq!(
        copied.assistants[0].definition,
        assistant("data", "Original prompt")
    );
    // The Executor outbox sends assistant receipts before team receipts.
    record_copy(
        &state.mysql,
        user(RECIPIENT).into(),
        OWNER,
        "assistant",
        "data",
        CopyReceipt { revision: 1 },
    )
    .await
    .unwrap();
    assert_eq!(
        get_snapshot(
            &state.mysql,
            user(RECIPIENT).into(),
            OWNER,
            "assistant",
            "data",
            "copy"
        )
        .await
        .err()
        .unwrap()
        .status(),
        StatusCode::NOT_FOUND,
    );
    record_copy(
        &state.mysql,
        user(RECIPIENT).into(),
        OWNER,
        "team",
        "weekly",
        CopyReceipt { revision: 1 },
    )
    .await
    .unwrap();
    publish_share(
        &state.mysql,
        &state.redis,
        &state.issue_im_recipient,
        user(OWNER).into(),
        PublishShare {
            recipient_user_id: RECIPIENT,
            allow_copy: true,
            root: team("release", false),
            assistants: vec![assistant("data", "Original prompt")],
            base_revisions: BTreeMap::new(),
        },
    )
    .await
    .unwrap();
    record_copy(
        &state.mysql,
        user(RECIPIENT).into(),
        OWNER,
        "team",
        "release",
        CopyReceipt { revision: 1 },
    )
    .await
    .unwrap();

    let derived = list_shares(&state.mysql, user(RECIPIENT).into())
        .await
        .unwrap();
    assert_eq!(
        derived
            .received
            .iter()
            .filter(|row| row.source_id == "data" && row.derived)
            .count(),
        1
    );
    assert_eq!(
        get_snapshot(
            &state.mysql,
            user(RECIPIENT).into(),
            OWNER,
            "assistant",
            "data",
            "direct"
        )
        .await
        .err()
        .unwrap()
        .status(),
        StatusCode::NOT_FOUND,
    );

    for (revision, prompt) in [(1, "Second prompt"), (2, "Newest prompt")] {
        sync_definition(
            &state.mysql,
            &state.redis,
            &state.issue_im_recipient,
            user(OWNER).into(),
            SyncDefinition {
                root: assistant("data", prompt),
                expected_revision: revision,
                assistants: Vec::new(),
            },
        )
        .await
        .unwrap();
    }
    let (notices,): (i64,) = mysql.fetch_one(
        "SELECT COUNT(*) FROM wework_notifications WHERE user_id=? AND actor_user_id=? AND kind='assistant_share_update' AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.sourceId'))='data'",
        (RECIPIENT,OWNER),
    ).await?;
    assert_eq!(notices, 1);
    assert!(
        owned_share_sources(&state.mysql, user(OWNER).into())
            .await
            .unwrap()
            .iter()
            .any(|entry| entry.kind == "assistant"
                && entry.source == "data"
                && entry.revision == 3)
    );
    assert!(
        owned_share_sources(&state.mysql, user(STRANGER).into())
            .await
            .unwrap()
            .is_empty()
    );

    verify_owner_sync_auth(&state).await?;

    let stale = sync_definition(
        &state.mysql,
        &state.redis,
        &state.issue_im_recipient,
        user(OWNER).into(),
        SyncDefinition {
            root: assistant("data", "Stale prompt"),
            expected_revision: 1,
            assistants: Vec::new(),
        },
    )
    .await
    .err()
    .unwrap();
    assert_eq!(stale.status(), StatusCode::CONFLICT);
    let stale_publication = publish_share(
        &state.mysql,
        &state.redis,
        &state.issue_im_recipient,
        user(OWNER).into(),
        PublishShare {
            recipient_user_id: STRANGER,
            allow_copy: true,
            root: assistant("data", "Stale prompt"),
            assistants: Vec::new(),
            base_revisions: BTreeMap::from([("assistant:data".into(), 1)]),
        },
    )
    .await
    .err()
    .unwrap();
    assert_eq!(stale_publication.status(), StatusCode::CONFLICT);
    sync_definition(
        &state.mysql,
        &state.redis,
        &state.issue_im_recipient,
        user(OWNER).into(),
        SyncDefinition {
            root: team("weekly", true),
            expected_revision: 1,
            assistants: vec![assistant("review", "Review instructions")],
        },
    )
    .await
    .unwrap();
    let latest = get_snapshot(
        &state.mysql,
        user(RECIPIENT).into(),
        OWNER,
        "team",
        "weekly",
        "direct",
    )
    .await
    .unwrap();
    assert_eq!(latest.root.revision, 2);
    assert_eq!(latest.assistants.len(), 2);
    assert_eq!(
        latest.assistants[0].definition,
        assistant("data", "Newest prompt")
    );

    revoke_share(
        &state.mysql,
        user(STRANGER).into(),
        "team",
        "weekly",
        RECIPIENT,
    )
    .await
    .unwrap();
    assert!(
        get_snapshot(
            &state.mysql,
            user(RECIPIENT).into(),
            OWNER,
            "team",
            "weekly",
            "direct"
        )
        .await
        .is_ok()
    );
    revoke_share(
        &state.mysql,
        user(OWNER).into(),
        "team",
        "weekly",
        RECIPIENT,
    )
    .await
    .unwrap();
    assert_eq!(
        get_snapshot(
            &state.mysql,
            user(RECIPIENT).into(),
            OWNER,
            "team",
            "weekly",
            "direct"
        )
        .await
        .err()
        .unwrap()
        .status(),
        StatusCode::NOT_FOUND,
    );
    assert!(
        get_snapshot(
            &state.mysql,
            user(RECIPIENT).into(),
            OWNER,
            "assistant",
            "data",
            "copy"
        )
        .await
        .is_ok()
    );
    revoke_share(
        &state.mysql,
        user(OWNER).into(),
        "team",
        "release",
        RECIPIENT,
    )
    .await
    .unwrap();
    assert_eq!(
        get_snapshot(
            &state.mysql,
            user(RECIPIENT).into(),
            OWNER,
            "assistant",
            "data",
            "copy"
        )
        .await
        .err()
        .unwrap()
        .status(),
        StatusCode::NOT_FOUND,
    );
    super::project_binding::tests::verify(&state).await?;
    Ok(())
}

async fn verify_owner_sync_auth(state: &std::sync::Arc<AppState>) -> anyhow::Result<()> {
    const DEVICE_KEY: &str = "wg-share-owner-fixture";
    const FOREIGN_KEY: &str = "wg-share-foreign-fixture";
    const EXPIRED_KEY: &str = "wg-share-expired-fixture";
    for (id, token, expires) in [
        (OWNER, DEVICE_KEY, "2999-01-01 00:00:00"),
        (STRANGER, FOREIGN_KEY, "2999-01-01 00:00:00"),
        (OWNER, EXPIRED_KEY, "2000-01-01 00:00:00"),
    ] {
        let hash = format!("{:x}", Sha256::digest(token.as_bytes()));
        state.mysql.execute(
            "INSERT INTO api_keys (user_id,key_hash,key_prefix,name,key_type,description,is_active,expires_at,last_used_at,created_at,updated_at) VALUES (?,?,'fixture','share-sync','personal','',TRUE,?,NOW(),NOW(),NOW())",
            (id, hash, expires),
        ).await?;
    }
    let auth = AppAuthenticator::new(state.authentication_services());
    let routes = crate::app_test_support::server_routes(state.clone())?;
    let server =
        crate::http_server::Server::bind_with_authenticator("127.0.0.1:0".parse()?, routes, auth)
            .await?;
    let url = format!(
        "http://{}/api/v1/assistant-shares/owner-sync",
        server.local_addr()?
    );
    let (stop, stopped) = tokio::sync::oneshot::channel();
    let serving = tokio::spawn(server.serve_until(async {
        let _ = stopped.await;
    }));
    let result =
        check_owner_sync_credentials(state, &url, DEVICE_KEY, FOREIGN_KEY, EXPIRED_KEY).await;
    let _ = stop.send(());
    serving.await??;
    result
}

async fn check_owner_sync_credentials(
    state: &AppState,
    url: &str,
    device: &str,
    foreign: &str,
    expired: &str,
) -> anyhow::Result<()> {
    let header = jsonwebtoken::Header::default();
    let key = jsonwebtoken::EncodingKey::from_secret(state.auth.jwt_key.as_bytes());
    let expires = chrono::Utc::now().timestamp() + 300;
    let session = jsonwebtoken::encode(
        &header,
        &json!({
            "sub":format!("share-fixture-{OWNER}"), "exp":expires
        }),
        &key,
    )?;
    let task_token = jsonwebtoken::encode(
        &header,
        &json!({
            "type":"task_token", "task_id":1, "subtask_id":1, "user_id":OWNER,
            "user_name":format!("share-fixture-{OWNER}"), "exp":expires
        }),
        &key,
    )?;
    let body = json!({"root":assistant("data", "Newest prompt"), "expected_revision":3});
    let client = brz_http::Client::new();
    for (label, credential, owns_share) in [
        ("owner device", device, true),
        ("owner session", session.as_str(), true),
        ("other account device", foreign, false),
    ] {
        let response = client.get(url)?.bearer_auth(credential).send().await?;
        let status = response.status();
        let list = response.json::<Value>().await?;
        anyhow::ensure!(
            status.as_u16() == 200,
            "{label} list failed: {status}, {list}"
        );
        anyhow::ensure!(
            list.as_array().is_some_and(|entries| {
                entries
                    .iter()
                    .any(|entry| entry["source"] == "data" && entry["revision"] == 3)
                    == owns_share
            }),
            "{label} publication visibility: {list}"
        );
        let response = client
            .put(url)?
            .bearer_auth(credential)
            .json(&body)
            .send()
            .await?;
        let status = response.status();
        let result = response.json::<Value>().await?;
        anyhow::ensure!(
            status.as_u16() == 200 && result["synced"] == owns_share,
            "{label} sync result: {status}, {result}",
        );
    }
    for credential in [expired, task_token.as_str()] {
        let read = client.get(url)?.bearer_auth(credential).send().await?;
        let write = client
            .put(url)?
            .bearer_auth(credential)
            .json(&body)
            .send()
            .await?;
        anyhow::ensure!(read.status().as_u16() == 401 && write.status().as_u16() == 401);
    }
    Ok(())
}
