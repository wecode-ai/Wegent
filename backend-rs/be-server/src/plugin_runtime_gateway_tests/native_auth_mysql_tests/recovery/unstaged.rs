//! Conditional retirement must fence late writes while preserving actual escrow.
use super::*;

enum Entry<'a, 'b> {
    Native(&'a Api, &'a str),
    Socket(&'a SocketAuth<'b>),
}

impl Entry<'_, '_> {
    async fn call(&self, operation: &str, data: Value, error: Option<&str>) -> Value {
        match self {
            Self::Native(api, token) => {
                let value = api
                    .call(
                        token,
                        &format!("plugin.auth.{operation}"),
                        data,
                        if error.is_some() { 409 } else { 200 },
                    )
                    .await;
                if let Some(error) = error {
                    assert_eq!(value["detail"], error);
                }
                value
            }
            Self::Socket(socket) => socket.call(&operation.replace('.', "_"), data, error).await,
        }
    }
}

pub(super) async fn verify_native(
    api: &Api,
    token: &str,
    mysql: &brz_mysql::MysqlService,
) -> anyhow::Result<()> {
    verify(&Entry::Native(api, token), mysql, "native").await
}

pub(super) async fn verify_socket(socket: &SocketAuth<'_>) -> anyhow::Result<()> {
    verify(&Entry::Socket(socket), &socket.state.mysql, "socket").await
}

async fn verify(
    entry: &Entry<'_, '_>,
    mysql: &brz_mysql::MysqlService,
    prefix: &str,
) -> anyhow::Result<()> {
    for staged in [false, true] {
        let slug = format!("{prefix}-unstaged-{staged}");
        let id = seed(mysql, &slug, json!({"protocolVersion":1,"credentialType":"oauth2","exportMode":"exclusive","adapter":"auth.py","oauth2":["refresh"]})).await?;
        let proof = "a".repeat(64);
        entry.call("local_lifecycle", json!({"installed_plugin_id":id,"connector_slug":slug,"action":"login","account_id":"account","authorization_attempt_id":proof}), None).await;
        let intents = entry.call("automatic", json!({"installed_plugin_ids":[id],"targets":[{"installed_plugin_id":id,"connector_slug":slug}]}), None).await;
        let migration = &intents["migrations"][0]["id"];
        let abort = json!({"migration_id":migration,"expected_unstaged":true,"authorization_attempt_id":proof});
        let mut wrong_attempt = abort.clone();
        wrong_attempt["authorization_attempt_id"] = json!("b".repeat(64));
        entry
            .call(
                "transfer.abort",
                wrong_attempt,
                Some("plugin_auth_migration_expired"),
            )
            .await;
        let credential = json!({"migration_id":migration,"account_id":"account","credential":json!({"access_token":"isolated-access","refresh_token":"isolated-refresh"}).to_string()});
        if staged {
            entry.call("transfer.stage", credential, None).await;
            entry
                .call("transfer.abort", abort, Some("plugin_auth_source_busy"))
                .await;
            // The released abort payload must still revoke real escrow unchanged.
            entry
                .call("transfer.abort", json!({"migration_id":migration}), None)
                .await;
        } else {
            for _ in 0..2 {
                assert_eq!(
                    entry.call("transfer.abort", abort.clone(), None).await["state"],
                    "aborted"
                );
            }
            entry
                .call(
                    "transfer.stage",
                    credential.clone(),
                    Some("plugin_auth_migration_expired"),
                )
                .await;
            entry
                .call("enroll", credential, Some("plugin_auth_migration_expired"))
                .await;
        }
    }
    Ok(())
}
