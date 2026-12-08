use super::*;

async fn has_loop_items_index(
    mysql: &brz_mysql::MysqlService,
    index_name: &str,
) -> anyhow::Result<bool> {
    let (count,): (i64,) = mysql
        .fetch_one(
            "SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='loop_items' AND INDEX_NAME=?",
            (index_name,),
        )
        .await?;
    Ok(count > 0)
}

fn definition_json(role_id: &str) -> Value {
    json!({
        "roleId": role_id,
        "name": role_id,
        "prompt": role_id,
    })
}

async fn patch_assistant(
    client: &brz_http::Client,
    url: &str,
    jwt: &str,
    revision: &str,
    role_ids: &[&str],
) -> anyhow::Result<Value> {
    let definitions: Vec<Value> = role_ids.iter().map(|id| definition_json(id)).collect();
    let response = client
        .request(brz_http::Method::PATCH, url)?
        .bearer_auth(jwt)
        .json(&json!({
            "revision": revision,
            "desired": { "definitions": definitions },
        }))
        .send()
        .await?;
    let status = response.status().as_u16();
    let body: Value = response.json().await?;
    anyhow::ensure!(
        status == 200,
        "PATCH /api/v1/personal-assistant failed with {status}: {body}"
    );
    Ok(body)
}

pub(super) async fn verify_migrated_loop_items_retirement(
    mysql: &brz_mysql::MysqlService,
    user: i64,
) -> anyhow::Result<()> {
    let user_name = "personal-assistant-migrated";
    mysql.execute(
        "INSERT INTO users (id,user_name,password_hash,git_info,role,auth_source,preferences,is_active,created_at,updated_at) VALUES (?,?,'fixture','{}','user','local','{}',true,NOW(),NOW())",
        (user, user_name),
    ).await?;
    mysql.execute(
        "INSERT INTO loop_items (id,resource_type,user_id,status,metadata,description,created_at,updated_at) VALUES
         ('migrated-roster-1','project_assistant_roster',?,'active',JSON_OBJECT('role_id','migrated-role','endpoint_kind','local_wework'),'',NOW(),NOW()),
         ('migrated-roster-2','project_assistant_roster',?,'active',JSON_OBJECT('role_id','fallback-role','endpoint_kind','cloud_device'),'',NOW(),NOW()),
         ('migrated-roster-agent','project_assistant_roster',?,'active',JSON_OBJECT('role_id','migrated-role','endpoint_kind','wegent_agent'),'',NOW(),NOW())",
        (user, user, user),
    ).await?;

    let had_user_id_index = has_loop_items_index(mysql, "ix_loop_items_user_id").await?;
    if had_user_id_index {
        mysql
            .execute("DROP INDEX ix_loop_items_user_id ON loop_items", ())
            .await?;
    }
    assert!(has_loop_items_index(mysql, "idx_loop_items_user_type_item").await?);

    let outcome = verify_http_retirement_on_migrated_schema(mysql, user, user_name).await;
    if !has_loop_items_index(mysql, "idx_loop_items_user_type_item").await? {
        mysql.execute(
            "CREATE INDEX idx_loop_items_user_type_item ON loop_items (user_id, resource_type, loop_item_id)",
            (),
        ).await?;
    }
    if had_user_id_index && !has_loop_items_index(mysql, "ix_loop_items_user_id").await? {
        mysql
            .execute(
                "CREATE INDEX ix_loop_items_user_id ON loop_items (user_id)",
                (),
            )
            .await?;
    }
    outcome
}

async fn verify_http_retirement_on_migrated_schema(
    mysql: &brz_mysql::MysqlService,
    user: i64,
    user_name: &str,
) -> anyhow::Result<()> {
    let state = crate::app_test_support::app(mysql.clone());
    let routes = brz_http_server::handlers!(state = state.clone())?;
    let server = crate::http_server::Server::bind_with_authenticator(
        "127.0.0.1:0".parse()?,
        routes,
        crate::auth::AppAuthenticator::new(state.authentication_services()),
    )
    .await?;
    let url = format!("http://{}/api/v1/personal-assistant", server.local_addr()?);
    let jwt = jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &json!({
            "sub": user_name,
            "exp": chrono::Utc::now().timestamp() + 300,
        }),
        &jsonwebtoken::EncodingKey::from_secret(state.auth.jwt_key.as_bytes()),
    )?;
    let (stop, stopped) = tokio::sync::oneshot::channel();
    let serving = tokio::spawn(async move {
        server
            .serve_until(async {
                let _ = stopped.await;
            })
            .await
    });

    let result = async {
        let client = brz_http::Client::new();
        let init_response = client
            .post(&url)?
            .bearer_auth(&jwt)
            .json(&json!({
                "definitions": [
                    definition_json("@primary"),
                    definition_json("migrated-role"),
                    definition_json("fallback-role"),
                ]
            }))
            .send()
            .await?;
        assert_eq!(init_response.status().as_u16(), 200);
        let initialized: Value = init_response.json().await?;

        let (plan_raw,): (String,) = mysql
            .fetch_one(
                format!("EXPLAIN FORMAT=JSON {RETIRE_PROJECT_ROSTER_UPDATE}"),
                (user, Json(HashSet::from(["migrated-role"]))),
            )
            .await?;
        let plan: Value = serde_json::from_str(&plan_raw)?;
        assert_eq!(
            plan["query_block"]["table"]["key"],
            json!("idx_loop_items_user_type_item"),
            "retirement roster update should use idx_loop_items_user_type_item: {plan}"
        );

        let rev1 = initialized["assistant"]["revision"].as_str().unwrap();
        let after_first =
            patch_assistant(&client, &url, &jwt, rev1, &["@primary", "fallback-role"]).await?;
        assert_eq!(
            after_first["assistant"]["retiredRoleIds"],
            json!(["migrated-role"])
        );

        // Soft optimizer hints degrade cleanly instead of failing with MySQL 1176 if the index is absent.
        mysql
            .execute("DROP INDEX idx_loop_items_user_type_item ON loop_items", ())
            .await?;
        let rev2 = after_first["assistant"]["revision"].as_str().unwrap();
        let after_second = patch_assistant(&client, &url, &jwt, rev2, &["@primary"]).await?;
        assert_eq!(
            after_second["assistant"]["retiredRoleIds"],
            json!(["fallback-role", "migrated-role"])
        );

        let get_response = client.get(&url)?.bearer_auth(&jwt).send().await?;
        assert_eq!(get_response.status().as_u16(), 200);
        assert_eq!(get_response.json::<Value>().await?, after_second);

        let roster: Vec<(String, String, i64)> = mysql.fetch_all(
            "SELECT id,status,version FROM loop_items WHERE id IN ('migrated-roster-1','migrated-roster-2','migrated-roster-agent') ORDER BY id",
            (),
        ).await?;
        assert_eq!(
            roster,
            vec![
                ("migrated-roster-1".into(), "disabled".into(), 2),
                ("migrated-roster-2".into(), "disabled".into(), 2),
                ("migrated-roster-agent".into(), "active".into(), 1),
            ]
        );
        Ok::<(), anyhow::Error>(())
    }
    .await;

    let _ = stop.send(());
    serving.await??;
    result
}
