// SPDX-License-Identifier: Apache-2.0

use anyhow::{Context, Result, ensure};
use brz_http::{Method, RequestBuilder};
use serde_json::{Value, json};
use wegent_identity::{access_token::create_access_token, wework_auth_tokens};

const BOTS: &str = "/api/users/bot-accounts";
const TARGETS: &str = "/api/users/impersonation-targets";
const SWITCH: &str = "/api/auth/impersonate";
const ME: &str = "/api/users/me";

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; uses an isolated schema"]
async fn impersonation_requires_current_bot_access_or_admin_rights() -> Result<()> {
    super::isolated(async |mysql| {
        super::upgrade(mysql).await?;
        mysql.execute(
            "INSERT INTO users(id,user_name,password_hash,is_active,`role`,auth_source,preferences,git_info,created_at,updated_at)
             VALUES (1,'operator','',1,'admin','password','{}','[]',NOW(),NOW()),
                    (2,'owner','',1,'user','password','{}','[]',NOW(),NOW()),
                    (3,'visitor','',1,'user','password','{}','[]',NOW(),NOW()),
                    (4,'maintainer','',1,'user','password','{}','[]',NOW(),NOW()),
                    (5,'inactive','',0,'user','password','{}','[]',NOW(),NOW())", (),
        ).await?;
        let app = crate::app_test_support::app(mysql.clone());
        let routes = crate::startup::routes::build(&app).await?;
        for (method, path) in [
            ("GET", TARGETS),
            ("POST", BOTS),
            ("POST", SWITCH),
            ("GET", "/api/users/bot-accounts/6/maintainers"),
            ("PUT", "/api/users/bot-accounts/6/maintainers/4"),
            ("DELETE", "/api/users/bot-accounts/6/maintainers/4"),
            ("POST", "/api/users/bot-accounts/6/transfer"),
        ] {
            ensure!(routes.matches(method, path), "missing Rust route {method} {path}");
        }
        let auth = crate::auth::AppAuthenticator::new(app.authentication_services());
        let server = crate::http_server::Server::bind_with_authenticator(
            "127.0.0.1:0".parse()?, routes, auth,
        ).await?;
        let base = format!("http://{}", server.local_addr()?);
        let (stop, stopped) = tokio::sync::oneshot::channel();
        let serving = tokio::spawn(server.serve_until(async { let _ = stopped.await; }));
        let result = exercise(&base, &app).await;
        let _ = stop.send(());
        serving.await??;
        result
    }).await
}

#[track_caller]
fn expect(request: RequestBuilder, status: u16) -> impl Future<Output = Result<Value>> {
    let location = std::panic::Location::caller();
    async move {
        let response = request.send().await?;
        let actual = response.status().as_u16();
        ensure!(
            actual == status,
            "{location}: expected {status}, got {actual}"
        );
        if status == 204 || status >= 400 {
            return Ok(Value::Null);
        }
        Ok(response.json().await?)
    }
}

async fn exercise(base: &str, app: &crate::state::AppState) -> Result<()> {
    let http = crate::app_test_support::auth_http_client_builder().build()?;
    let request = |token: &str, method: Method, path: &str| {
        http.request(method, format!("{base}{path}"))
            .unwrap()
            .bearer_auth(token)
    };
    let switch =
        |token: &str, id: i64| request(token, Method::POST, SWITCH).json(&json!({"user_id":id}));
    let admin = create_access_token(&app.auth, "operator", 1).unwrap();
    let visitor = create_access_token(&app.auth, "visitor", 3).unwrap();
    let maintainer = create_access_token(&app.auth, "maintainer", 4).unwrap();
    let expires = chrono::Utc::now().timestamp() + 300;
    let owner = wework_auth_tokens::create_token(
        &app.auth.jwt_key,
        &app.auth.algorithm,
        json!({"sub":"owner","user_id":2,"token_use":"wework_access","exp":expires}),
    )
    .unwrap();
    let id = provision_bot(&request, &admin, &owner, &visitor).await?;
    expect(switch(&visitor, id), 403).await?;
    expect(switch(&owner, 3), 403).await?;
    check_management(app, &request, id, &admin, &owner, &visitor, &maintainer).await?;
    check_pages(&app.mysql, &request, id, &owner, &visitor).await?;

    let old = expect(switch(&admin, id), 200).await?;
    let session = expect(switch(&owner, id), 200).await?;
    let token = session["access_token"].as_str().context("bot session")?;
    let profile = expect(request(token, Method::GET, ME), 200).await?;
    ensure!(profile["id"] == id && profile["role"] == "user");
    check_claims(&app.auth, token, id, expires)?;
    expect(
        request(token, Method::POST, BOTS).json(&json!({"user_name":"recursive-bot"})),
        403,
    )
    .await?;
    expect(
        request(&admin, Method::PUT, &format!("/api/admin/users/{id}"))
            .json(&json!({"role":"admin"})),
        400,
    )
    .await?;

    let session = expect(switch(&admin, 2), 200).await?;
    let human = session["access_token"].as_str().context("owner session")?;
    // The target owns this bot, but an impersonated session cannot switch again.
    expect(switch(human, id), 403).await?;
    expect(
        request(human, Method::PUT, &format!("{BOTS}/{id}/maintainers/3")),
        403,
    )
    .await?;
    expect(
        request(human, Method::POST, &format!("{BOTS}/{id}/transfer"))
            .json(&json!({"expected_owner_id":2,"owner_id":3})),
        403,
    )
    .await?;
    check_human_session(|method, path| request(human, method, path)).await?;

    expect(
        request(&admin, Method::POST, "/api/admin/users/2/toggle-status"),
        200,
    )
    .await?;
    expect(request(token, Method::GET, ME), 401).await?;
    // A transaction-scoped principal must also re-check the disabled owner.
    expect(request(token, Method::GET, "/api/users/me/pet"), 401).await?;
    expect(switch(&admin, 2), 403).await?;
    let delete = |id: i64| request(&admin, Method::DELETE, &format!("/api/admin/users/{id}"));
    expect(delete(2), 409).await?;
    expect(delete(id), 204).await?;
    // Large rosters spill into bounded post-commit cleanup. They must stop
    // authorizing requests immediately, even if rows have not been pruned.
    expect(switch(&maintainer, id), 403).await?;
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        loop {
            let item: Option<(i32,)> = app.mysql.fetch_optional(
                "SELECT id FROM resource_members WHERE resource_type='BotAccount' AND resource_id=? LIMIT 1",
                (id,),
            ).await?;
            if item.is_none() {
                return anyhow::Ok(());
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    }).await.context("deleted bot maintainer cleanup")??;
    let remaining = expect(request(&maintainer, Method::GET, TARGETS), 200).await?;
    ensure!(remaining["items"] == json!([]));
    expect(delete(2), 204).await?;
    // Reusing the name must not give a stale token access to a new identity.
    let replacement = request(&admin, Method::POST, BOTS).json(&json!({"user_name":"build-bot"}));
    let bot = expect(replacement, 201).await?;
    ensure!(bot["owner_id"] == 1 && bot["id"] != id);
    let old = old["access_token"].as_str().context("old bot session")?;
    expect(request(old, Method::GET, ME), 401).await?;
    let delegated = expect(switch(&admin, 3), 200).await?;
    app.mysql
        .execute("UPDATE users SET `role`='user' WHERE id=1", ())
        .await?;
    let delegated = delegated["access_token"]
        .as_str()
        .context("admin session")?;
    expect(request(delegated, Method::GET, ME), 401).await?;
    Ok(())
}

// Cross both the owner/maintainer boundary and a page of grants. No per-user
// requests or password hashing are needed to establish the pagination fixture.
async fn check_pages(
    mysql: &brz_mysql::MysqlService,
    request: impl Fn(&str, Method, &str) -> RequestBuilder,
    bot_id: i64,
    owner: &str,
    visitor: &str,
) -> Result<()> {
    mysql.execute(
        "INSERT INTO users(id,user_name,password_hash,is_active,`role`,auth_source,preferences,git_info,created_at,updated_at)
         WITH RECURSIVE ids(i) AS (SELECT 100 UNION ALL SELECT i+1 FROM ids WHERE i<260)
         SELECT i,CONCAT('page-',i),'',1,'user',IF(i>229,'bot','password'),'{}','[]',NOW(),NOW() FROM ids",
        (),
    ).await?;
    mysql.execute(
        "INSERT INTO kinds(user_id,kind,name,namespace,json,is_active,created_at,updated_at)
         SELECT 1,'BotAccount',id,'default','{}',1,NOW(),NOW() FROM users WHERE id BETWEEN 230 AND 260",
        (),
    ).await?;
    mysql.execute(
        "INSERT INTO resource_members(resource_type,resource_id,entity_type,entity_id,user_id,`role`,status,requested_at,created_at,updated_at)
         SELECT 'BotAccount',IF(id>229,id,?),'user',IF(id>229,3,id),IF(id>229,3,id),'Maintainer','approved',NOW(),NOW(),NOW()
         FROM users WHERE id BETWEEN 100 AND 260",
        (bot_id,),
    ).await?;
    for (token, path, count) in [
        (owner, format!("{BOTS}/{bot_id}/maintainers"), 131),
        (visitor, TARGETS.to_string(), 32),
    ] {
        let mut next = path.clone();
        let mut ids = std::collections::BTreeSet::new();
        loop {
            let page = expect(request(token, Method::GET, &next), 200).await?;
            let items = page["items"].as_array().context("account page")?;
            for item in items {
                ensure!(
                    ids.insert(item["id"].as_i64().context("account id")?),
                    "duplicate entry in {path}"
                );
            }
            let Some(cursor) = page["next_cursor"].as_str() else {
                break;
            };
            ensure!(items.len() == 30 && ids.len() < count);
            next = format!("{path}?cursor={cursor}");
        }
        ensure!(ids.len() == count, "incomplete list for {path}");
    }
    // A deleted user can still have a pending cleanup row at the page boundary.
    mysql.execute("DELETE FROM users WHERE id=129", ()).await?;
    let path = format!("{BOTS}/{bot_id}/maintainers");
    let first = expect(request(owner, Method::GET, &path), 200).await?;
    let cursor = first["next_cursor"]
        .as_str()
        .context("pending cleanup hid the next page")?;
    let second = expect(
        request(owner, Method::GET, &format!("{path}?cursor={cursor}")),
        200,
    )
    .await?;
    ensure!(
        first["items"]
            .as_array()
            .is_some_and(|items| items.len() == 29)
    );
    ensure!(second["items"][0]["id"] == 130);
    Ok(())
}

struct LiveSessions {
    io: brz_socket_io::SocketIo,
    emitters: std::sync::Arc<wegent_socket_adapter::SocketEmitters>,
    max_packets: usize,
    address: String,
    adapter: crate::socketio_rpc::EmitSink,
    stop: tokio::sync::oneshot::Sender<()>,
    serving: tokio::task::JoinHandle<Result<(), brz_socket_io::Error>>,
}

impl LiveSessions {
    async fn start(app: &crate::state::AppState) -> Result<Self> {
        let sockets = crate::socketio::handlers::build(app)
            .await
            .map_err(anyhow::Error::from_boxed)?;
        let io = sockets.io().clone();
        let max_packets = sockets.config().max_buffered_packets;
        let emitters = crate::socketio::runtime::local_emitters().context("registered emitters")?;
        let adapter = crate::socketio::runtime::SocketRuntime::new()
            .0
            .adapter_emit_sink(emitters.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let address = listener.local_addr()?.to_string();
        let (stop, stopped) = tokio::sync::oneshot::channel();
        let serving = tokio::spawn(sockets.serve(listener, async move {
            let _ = stopped.await;
        }));

        Ok(Self {
            max_packets,
            io,
            emitters,
            address,
            adapter,
            stop,
            serving,
        })
    }

    async fn connect(
        &self,
        namespace: &str,
        token: &str,
    ) -> Result<brz_socket_io::extract::SocketRef> {
        let auth = json!({"token": token}).to_string();
        let client = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            crate::app_test_support::engineio_poll_client::PollClient::connect(
                &self.address,
                namespace,
                &auth,
            ),
        )
        .await
        .context("Socket.IO login timed out")??;
        self.io
            .of(namespace)
            .context("registered namespace")?
            .get_socket(client.socket_id().parse().ok().context("valid socket id")?)
            .context("authenticated socket")
    }

    async fn stop(self) -> Result<()> {
        let _ = self.stop.send(());
        self.serving.await??;
        Ok(())
    }
}

async fn check_management(
    app: &crate::state::AppState,
    request: impl Fn(&str, Method, &str) -> RequestBuilder,
    id: i64,
    admin: &str,
    owner: &str,
    visitor: &str,
    maintainer: &str,
) -> Result<()> {
    let list = format!("{BOTS}/{id}/maintainers");
    let add = |actor: &str, user: i64| request(actor, Method::PUT, &format!("{list}/{user}"));
    let transfer = |actor: &str, from: i64, to: i64| {
        request(actor, Method::POST, &format!("{BOTS}/{id}/transfer"))
            .json(&json!({"expected_owner_id":from,"owner_id":to}))
    };
    let switch = |actor: &str| request(actor, Method::POST, SWITCH).json(&json!({"user_id":id}));
    expect(request(visitor, Method::GET, &list), 403).await?;
    let empty = expect(request(owner, Method::GET, &list), 200).await?;
    ensure!(empty["items"] == json!([]) && empty["owner"]["id"] == 2);
    expect(add(visitor, 4), 403).await?;
    for invalid in [5, id] {
        expect(add(owner, invalid), 400).await?;
        expect(transfer(owner, 2, invalid), 400).await?;
    }
    expect(add(owner, 4), 204).await?;
    expect(add(owner, 4), 204).await?;
    let users = expect(request(admin, Method::GET, &list), 200).await?;
    ensure!(users["owner"] == json!({"id":2,"user_name":"owner"}));
    ensure!(users["items"] == json!([{"id":4,"user_name":"maintainer"}]));
    let targets = expect(request(maintainer, Method::GET, TARGETS), 200).await?;
    ensure!(targets["items"][0]["id"] == id && targets["items"][0]["owner_id"] == 2);
    let session = expect(switch(maintainer), 200).await?;
    let token = session["access_token"]
        .as_str()
        .context("maintainer session")?;
    expect(request(maintainer, Method::GET, &list), 403).await?;
    expect(
        request(maintainer, Method::DELETE, &format!("{list}/4")),
        403,
    )
    .await?;
    expect(add(maintainer, 3), 403).await?;
    expect(transfer(maintainer, 2, 4), 403).await?;

    // Promote a maintainer to sole owner while preserving independent grants.
    expect(add(admin, 3), 204).await?;
    let mixed = expect(request(visitor, Method::GET, TARGETS), 200).await?;
    ensure!(
        mixed["items"]
            .as_array()
            .is_some_and(|items| items.len() == 2)
    );
    let previous = expect(switch(owner), 200).await?;
    let prior = previous["access_token"]
        .as_str()
        .context("prior owner session")?;
    // Keep real connections open across mutations. A fresh HTTP request alone
    // cannot detect a gateway still forwarding data to a revoked session.
    let sockets = LiveSessions::start(app).await?;
    let direct = sockets.connect("/chat", owner).await?;
    let owner_chat = sockets.connect("/chat", prior).await?;
    let owner_terminal = sockets.connect("/terminal", prior).await?;
    let member = sockets.connect("/chat", token).await?;
    let delegated = expect(switch(admin), 200).await?;
    let operator = sockets
        .connect(
            "/chat",
            delegated["access_token"]
                .as_str()
                .context("admin session")?,
        )
        .await?;
    expect(add(owner, 1), 204).await?;
    expect(request(owner, Method::DELETE, &format!("{list}/1")), 204).await?;
    ensure!(
        operator.connected(),
        "an administrator retains independent access"
    );
    // This polling client stops reading after admission. Fill its queue so that
    // even the disconnect packet cannot be delivered.
    let stalled = sockets.connect("/terminal", prior).await?;
    let attaching = stalled.id.to_string();
    ensure!(!stalled.extensions.is_empty() && !stalled.rooms().is_empty());
    ensure!((0..=sockets.max_packets).any(|_| matches!(
        stalled.emit("backpressure", &()),
        Err(brz_socket_io::SendError::Socket(
            brz_socket_io::SocketError::InternalChannelFull
        ))
    )));
    expect(transfer(owner, 2, 3), 204).await?;
    // Only the revocation marker remains. Neither a new event nor a terminal
    // attach resuming after its authorization await can regain membership.
    ensure!(brz_socket_io::__private::ensure_active(&stalled).is_err());
    ensure!(stalled.extensions.len() == 1 && stalled.rooms().is_empty());
    ensure!(
        sockets
            .emitters
            .bind_terminal_room(&attaching, "late", None)
            .is_none()
    );
    ensure!(
        sockets
            .emitters
            .join_rooms("/terminal", &attaching, ["late".to_owned()])
            .is_err()
    );
    ensure!(stalled.rooms().is_empty());
    ensure!(!owner_chat.connected() && !owner_terminal.connected());
    ensure!(direct.connected() && member.connected() && operator.connected());
    ensure!(matches!(
        crate::socketio::auth::verify(&app.mysql, &app.auth, prior).await,
        Err(crate::socketio::auth::AuthError::Refused(_))
    ));
    expect(transfer(admin, 2, 4), 409).await?;
    expect(request(prior, Method::GET, ME), 401).await?;
    expect(switch(owner), 403).await?;
    expect(request(owner, Method::DELETE, &format!("{list}/4")), 403).await?;
    let users = expect(request(visitor, Method::GET, &list), 200).await?;
    ensure!(
        users["owner"]["id"] == 3 && users["items"] == json!([{"id":4,"user_name":"maintainer"}])
    );
    let current = expect(request(token, Method::GET, ME), 200).await?;
    ensure!(current["id"] == id);
    expect(request(visitor, Method::DELETE, &format!("{list}/4")), 204).await?;
    ensure!(!member.connected() && direct.connected() && operator.connected());
    ensure!(matches!(
        crate::socketio::auth::verify(&app.mysql, &app.auth, token).await,
        Err(crate::socketio::auth::AuthError::Refused(_))
    ));
    // Simulate delivery on the Redis adapter. A delayed echo must not revoke a new login.
    let current = expect(switch(visitor), 200).await?;
    let promoted = sockets
        .connect(
            "/chat",
            current["access_token"]
                .as_str()
                .context("new owner session")?,
        )
        .await?;
    let revoke = |host: &str| {
        json!({
            "method": "disconnect", "host_id": host, "actor_id": 3, "target_id": id
        })
    };
    (sockets.adapter)(revoke(crate::socketio_emit::host_id()));
    ensure!(promoted.connected());
    (sockets.adapter)(revoke("another-gateway"));
    ensure!(!promoted.connected() && direct.connected() && operator.connected());
    sockets.stop().await?;
    expect(request(token, Method::GET, ME), 401).await?;
    expect(switch(maintainer), 403).await?;
    let targets = expect(request(maintainer, Method::GET, TARGETS), 200).await?;
    ensure!(targets["items"] == json!([]));
    expect(transfer(admin, 3, 2), 204).await?;
    expect(switch(visitor), 403).await?;
    expect(add(admin, 4), 204).await?;
    Ok(())
}

async fn provision_bot(
    request: impl Fn(&str, Method, &str) -> RequestBuilder,
    admin: &str,
    owner: &str,
    visitor: &str,
) -> Result<i64> {
    let create = |token: &str| {
        request(token, Method::POST, BOTS).json(&json!({"user_name":"build-bot","owner_id":2}))
    };
    expect(create(visitor), 403).await?;
    let bot = expect(create(admin), 201).await?;
    let id = bot["id"].as_i64().context("missing bot id")?;
    ensure!(bot["owner_id"] == 2 && bot["auth_source"] == "bot");
    let owned = expect(request(owner, Method::GET, TARGETS), 200).await?;
    ensure!(owned["items"] == json!([bot]));
    let others = expect(request(visitor, Method::GET, TARGETS), 200).await?;
    ensure!(others["items"] == json!([]) && others["can_create_bot"] == true);
    let own_bot = request(visitor, Method::POST, BOTS).json(&json!({"user_name":"test-bot"}));
    let created = expect(own_bot, 201).await?;
    ensure!(created["owner_id"] == 3);
    expect(
        request(visitor, Method::POST, SWITCH).json(&json!({"user_id": created["id"]})),
        200,
    )
    .await?;
    expect(
        request(admin, Method::POST, BOTS).json(&json!({"user_name":"nested-bot", "owner_id":id})),
        400,
    )
    .await?;
    let found = expect(
        request(admin, Method::GET, &format!("{TARGETS}?search=own")),
        200,
    )
    .await?;
    ensure!(found["items"][0]["id"] == 2 && found["items"].as_array().unwrap().len() == 1);
    Ok(id)
}

async fn check_human_session(request: impl Fn(Method, &str) -> RequestBuilder) -> Result<()> {
    let profile = expect(request(Method::GET, ME), 200).await?;
    ensure!(profile["id"] == 2 && profile["role"] == "user");
    expect(
        request(Method::PUT, ME).json(&json!({"password":"replacement"})),
        403,
    )
    .await?;
    expect(
        request(Method::POST, "/api/auth/wework/sessions/test/approve"),
        403,
    )
    .await?;
    Ok(())
}

fn check_claims(
    auth: &crate::config::AuthConfig,
    token: &str,
    id: i64,
    expires: i64,
) -> Result<()> {
    let claims: Value = wegent_identity::jwt_compat::decode_jose(
        token,
        [auth.jwt_key.as_bytes()],
        jsonwebtoken::Algorithm::HS256,
    )
    .context("invalid signed impersonation token")?;
    ensure!(claims["token_use"] == "impersonation");
    ensure!(claims["user_id"] == id && claims["sub"] == "build-bot");
    ensure!(claims["act"]["user_id"] == 2 && claims["act"]["sub"] == "owner");
    ensure!(claims["exp"].as_i64().context("missing exp")? <= expires);
    Ok(())
}
