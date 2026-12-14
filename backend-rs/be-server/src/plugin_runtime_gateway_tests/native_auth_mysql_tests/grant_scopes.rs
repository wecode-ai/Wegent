//! Account selection remains scoped; cloud grants do not lease unrelated plugins.

use super::*;
use brz_redis::Redis;
use wegent_plugin_runtime::plugin_account_auth::{self, SocketIdentity};
use wegent_plugin_runtime::test_support::write_coordination::PluginWriteLease;

pub(super) async fn verify(
    api: &Api,
    token: &str,
    state: &wegent_plugin_runtime::PluginState,
) -> anyhow::Result<()> {
    let mysql = &state.mysql;
    mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.enabled',true,'$.spec.revision',CAST(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.revision')),'0') AS SIGNED)+1) WHERE user_id=? AND kind='ConnectorAuthPolicy' AND namespace='plugin-auth' AND name='account'",(OWNER,)).await?;
    let mut ids = Vec::new();
    for name in ["grant-scope-a", "grant-scope-b"] {
        let id = seed(
            mysql,
            name,
            json!({"protocolVersion":1,"credentialType":"bearer","adapter":"auth.py"}),
        )
        .await?;
        let connection = enroll(api, token, id, name, json!({"token":"grant-fixture"})).await;
        if name == "grant-scope-a" {
            Box::pin(verify_status_selection(
                api,
                token,
                mysql,
                id,
                name,
                &connection,
            ))
            .await?;
        }
        ids.push(id);
    }
    mysql.execute("INSERT INTO kinds(user_id,kind,namespace,name,json,is_active,created_at,updated_at) VALUES (?,'Device','default','grant-cloud',?,1,NOW(),NOW())",(OWNER,json!({"spec":{"deviceType":"cloud","deviceId":"grant-runtime","runtimeInstanceId":"grant-instance"}}))).await?;
    #[derive(brz_mysql::FromMysqlRow)]
    struct Id {
        id: i64,
    }
    let device=mysql.fetch_one::<_,_,Id>("SELECT id FROM kinds WHERE user_id=? AND kind='Device' AND namespace='default' AND name='grant-cloud'",(OWNER,)).await?.id;
    let binding = json!({"deviceRowId":device,"runtimeDeviceId":"grant-runtime","runtimeInstanceId":"grant-instance"});
    mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.deviceGrants.\"grant-cloud\"',CAST(? AS JSON)) WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth'",(binding.clone(),OWNER)).await?;
    let redis = state.redis.as_ref().expect("real Redis fixture");
    let online_key = crate::devices::online_key(OWNER, "grant-runtime");
    redis
        .set(
            online_key.as_str(),
            json!({"socket_id":"grant-socket","runtime_instance_id":"grant-instance"}).to_string(),
        )
        .await?;
    let session = SocketIdentity {
        user_id: OWNER,
        device_id: Some("grant-runtime"),
        runtime_instance_id: Some("grant-instance"),
    };
    let held =
        PluginWriteLease::acquire_names(state.redis.as_ref(), OWNER, vec!["grant-scope-b".into()])
            .await?;
    for (pending, inventory) in [(false, Vec::new()), (true, Vec::new()), (true, ids.clone())] {
        if pending {
            mysql.execute("UPDATE kinds SET json=JSON_REMOVE(json,'$.spec.deviceGrants.\"grant-cloud\"') WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND JSON_EXTRACT(json,'$.spec.installedPluginId')=?",(OWNER,ids[0])).await?;
        }
        let result = plugin_account_auth::exchange(
            &state.mysql,
            state.redis.as_ref(),
            session,
            "grant-socket",
            plugin_account_auth::AUTOMATIC,
            &json!({"installed_plugin_ids":inventory}),
        )
        .await;
        assert_eq!(
            result["success"], true,
            "unrelated held plugin blocked cloud grants: {result}"
        );
        assert_eq!(result["migrations"], json!([]));
        #[derive(brz_mysql::FromMysqlRow)]
        struct Document {
            json: Value,
        }
        let row=mysql.fetch_one::<_,_,Document>("SELECT json FROM kinds WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND JSON_EXTRACT(json,'$.spec.installedPluginId')=?",(OWNER,ids[0])).await?;
        assert_eq!(row.json["spec"]["deviceGrants"]["grant-cloud"], binding);
    }
    held.release().await;
    redis.del(online_key.as_str()).await?;
    mysql
        .execute(
            "DELETE FROM kinds WHERE id=? AND user_id=? AND kind='Device' AND namespace='default'",
            (device, OWNER),
        )
        .await?;
    Ok(())
}

async fn verify_status_selection(
    api: &Api,
    token: &str,
    mysql: &brz_mysql::MysqlService,
    id: i64,
    slug: &str,
    original: &Value,
) -> anyhow::Result<()> {
    let status = json!({"installed_plugin_id":id,"connector_slug":slug,"action":"status"});
    let selected = api
        .call(token, "plugin.auth.local_lifecycle", status.clone(), 200)
        .await;
    assert_eq!(selected["connection_id"], original["id"]);
    let second = "f".repeat(64);
    mysql.execute("INSERT INTO kinds(user_id,kind,namespace,name,json,is_active,created_at,updated_at) SELECT user_id,kind,namespace,?,JSON_SET(json,'$.spec.accountId','second-account'),is_active,NOW(),NOW() FROM kinds WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=?", (second.clone(), OWNER, original["id"].as_str().unwrap())).await?;
    let ambiguous = api
        .call(token, "plugin.auth.local_lifecycle", status.clone(), 200)
        .await;
    assert_eq!(
        ambiguous["reasonCode"],
        "plugin_auth_account_selection_required"
    );
    let explicit = api.call(token, "plugin.auth.local_lifecycle", json!({"installed_plugin_id":id,"connector_slug":slug,"action":"status","connection_id":original["id"]}), 200).await;
    assert_eq!(explicit["connection_id"], original["id"]);
    assert_eq!(explicit["status"], "ok");
    mysql.execute("UPDATE kinds SET json=JSON_REMOVE(json,'$.spec.localGrants') WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=?", (OWNER, second.clone())).await?;
    assert_eq!(
        api.call(token, "plugin.auth.local_lifecycle", status.clone(), 200)
            .await["connection_id"],
        original["id"]
    );
    mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.status','disconnected') WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=?", (OWNER, original["id"].as_str().unwrap())).await?;
    assert_eq!(
        api.call(token, "plugin.auth.local_lifecycle", status, 200)
            .await["reasonCode"],
        "plugin_auth_disconnected"
    );
    mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.status','connected') WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=?", (OWNER, original["id"].as_str().unwrap())).await?;
    mysql.execute("DELETE FROM kinds WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=?", (OWNER, second)).await?;
    Ok(())
}
