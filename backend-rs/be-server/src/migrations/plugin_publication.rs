// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Protocol integration with the assembled Rust router, MySQL and loopback S3 and GitLab doubles.

use anyhow::{Result, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    io::{Cursor, Write},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
};

const PATH: &str = "/api/plugins/publication-requests";
const KEY: &str = "publication-1";

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; invoked by Backend Rust CI"]
async fn submit_and_replay_plugin_publication() -> Result<()> {
    // Isolate process-wide object storage settings from other MySQL tests.
    if let Ok(addr) = std::env::var("WEGENT_PUBLICATION_TEST_ADDR") {
        ensure!(addr.starts_with("127.0.0.1:"));
        ensure!(std::env::var("ATTACHMENT_S3_ENDPOINT")? == addr);
        ensure!(
            std::env::var("WEWORK_PLUGIN_PUBLICATION_GITLAB_API_URL")?
                == format!("http://{addr}/api/v4")
        );
        return super::isolated(verify).await;
    }
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?.to_string();
    let provider = tokio::spawn(objects(listener));
    let status = tokio::process::Command::new(std::env::current_exe()?)
        .args([
            "--ignored",
            "--nocapture",
            "submit_and_replay_plugin_publication",
        ])
        .env("WEGENT_PUBLICATION_TEST_ADDR", &address)
        .env(
            "WEWORK_PLUGIN_PUBLICATION_GITLAB_API_URL",
            format!("http://{address}/api/v4"),
        )
        .env("WEWORK_PLUGIN_PUBLICATION_GITLAB_PROJECT_ID", "42")
        .env("WEWORK_PLUGIN_PUBLICATION_GITLAB_TOKEN", "fixture")
        .env("WEWORK_PLUGIN_PUBLICATION_GITLAB_MATERIALIZER_USER_ID", "1")
        .env("ATTACHMENT_S3_ENDPOINT", address)
        .env("ATTACHMENT_S3_USE_SSL", "false")
        .env("ATTACHMENT_S3_ACCESS_KEY", "fixture")
        .env("ATTACHMENT_S3_SECRET_KEY", "fixture")
        .env("PLUGIN_STORAGE_BUCKET", "plugins")
        .env("WEGENT_RS_PYTHON_FALLBACK_ENABLED", "false")
        .env("WEGENT_BACKEND_PUBLIC_URL", "")
        .env("SECRET_KEY", "publication-contract-test")
        .kill_on_drop(true)
        .status()
        .await?;
    provider.abort();
    ensure!(status.success(), "plugin publication HTTP contract failed");
    Ok(())
}

async fn objects(listener: TcpListener) -> Result<()> {
    let mut blobs = HashMap::new();
    loop {
        let (socket, _) = listener.accept().await?;
        let mut stream = BufReader::new(socket);
        let mut line = String::new();
        stream.read_line(&mut line).await?;
        let mut fields = line.split_ascii_whitespace();
        let verb = fields.next().unwrap();
        let path = fields.next().unwrap();
        let mut size = 0;
        loop {
            let mut header = String::new();
            ensure!(stream.read_line(&mut header).await? > 0);
            if header == "\r\n" {
                break;
            }
            if let Some((key, value)) = header.split_once(':')
                && key.eq_ignore_ascii_case("content-length")
            {
                size = value.trim().parse()?;
            }
        }
        let mut data = vec![0; size];
        stream.read_exact(&mut data).await?;
        let (status, body) = match verb {
            "PUT" if path == "/api/v4/projects/42/merge_requests/17" => {
                ensure!(serde_json::from_slice::<Value>(&data)? == json!({"state_event":"close"}));
                (200, b"{}".to_vec())
            }
            "PUT" if path.starts_with("/api/v4/") => (503, vec![]),
            "PUT" => {
                blobs.insert(path.to_owned(), data);
                (200, vec![])
            }
            "HEAD" if path == "/plugins" || blobs.contains_key(path) => (200, vec![]),
            "GET" if blobs.contains_key(path) => (200, blobs[path].clone()),
            "DELETE" => {
                blobs.remove(path);
                (204, vec![])
            }
            _ => (404, vec![]),
        };
        stream
            .write_all(
                format!(
                    "HTTP/1.1 {status} Test\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                )
                .as_bytes(),
            )
            .await?;
        stream.write_all(&body).await?;
    }
}

fn package() -> Result<Vec<u8>> {
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let options =
        zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    zip.start_file(".codex-plugin/plugin.json", options)?;
    zip.write_all(
        br#"{"name":"publication-test","version":"1.0.0","description":"Test publication"}"#,
    )?;
    zip.start_file("skills/example/SKILL.md", options)?;
    zip.write_all(b"---\nname: example\ndescription: Test publication\n---\n")?;
    Ok(zip.finish()?.into_inner())
}

async fn verify(mysql: &brz_mysql::MysqlService) -> Result<()> {
    crate::migrations::upgrade(mysql).await?;
    for user in ["publisher", "stranger"] {
        mysql.execute("INSERT INTO users(user_name,password_hash,email,is_active,role,auth_source,preferences,git_info,created_at,updated_at)
            VALUES (?,'unused','',1,'user','password','{}','{}',NOW(),NOW())", (user,)).await?;
    }
    let state = crate::app_test_support::app(mysql.clone());
    let app = crate::Application::build(state.clone()).await?;
    let server = crate::http_server::Server::bind_with_authenticator(
        "127.0.0.1:0".parse()?,
        app.routes,
        crate::auth::AppAuthenticator::new(state.authentication_services()),
    )
    .await?;
    let api = Api {
        base: format!("http://{}", server.local_addr()?),
        client: crate::app_test_support::auth_http_client_builder().build()?,
        key: jsonwebtoken::EncodingKey::from_secret(state.auth.jwt_key.as_bytes()),
    };
    let (stop, stopped) = tokio::sync::oneshot::channel();
    let serving = tokio::spawn(server.serve_until(async {
        let _ = stopped.await;
    }));
    let result = api.publish(mysql).await;
    let _ = stop.send(());
    serving.await??;
    result?;
    let (requests, releases, submitted): (i64,i64,i64) = mysql.fetch_one(
        "SELECT (SELECT COUNT(*) FROM plugin_publication_requests),
                (SELECT COUNT(*) FROM plugin_releases),
                (SELECT COUNT(*) FROM plugin_publication_events WHERE event_type='revision.submitted')", ()).await?;
    ensure!(
        (requests, releases, submitted) == (1, 1, 1),
        "duplicate publication writes"
    );
    Ok(())
}

struct Api {
    base: String,
    client: brz_http::Client,
    key: jsonwebtoken::EncodingKey,
}

impl Api {
    async fn post(
        &self,
        path: &str,
        user: &str,
        key: &str,
        body: Option<&Value>,
        expected: u16,
    ) -> Result<Value> {
        let jwt = jsonwebtoken::encode(
            &jsonwebtoken::Header::default(),
            &json!({"sub":user,"exp":chrono::Utc::now().timestamp()+300}),
            &self.key,
        )?;
        let mut request = self
            .client
            .post(format!("{}{path}", self.base))?
            .bearer_auth(jwt)
            .header("idempotency-key", key);
        if let Some(body) = body {
            request = request.json(body);
        }
        let response = request.send().await?;
        let status = response.status().as_u16();
        let data = response.json::<Value>().await?;
        ensure!(
            status == expected,
            "POST {path}: expected {expected}, got {status}: {}",
            data["detail"]
        );
        Ok(data)
    }

    async fn upload(&self, path: &str, data: &[u8], expected: u16) -> Result<()> {
        let response = self
            .client
            .put(format!("{}{path}", self.base))?
            .header("content-type", "application/zip")
            .body(data.to_vec())
            .send()
            .await?;
        let status = response.status().as_u16();
        let bytes = response.bytes().await?;
        ensure!(
            status == expected,
            "PUT artifact: expected {expected}, got {status}: {}",
            String::from_utf8_lossy(&bytes)
        );
        if status == 204 {
            ensure!(bytes.is_empty());
        }
        if status == 403 {
            ensure!(
                serde_json::from_slice::<Value>(&bytes)?["detail"]
                    == "Invalid or expired publication upload link"
            );
        }
        Ok(())
    }

    async fn publish(&self, mysql: &brz_mysql::MysqlService) -> Result<()> {
        let bytes = package()?;
        let mut payload = json!({
            "slug":"publication-test", "requestedVersion":"1.0.0",
            "sizeBytes":bytes.len(), "snapshotSha256":format!("{:x}", Sha256::digest(&bytes)),
            "releaseNotes":"First release", "testNotes":"Verified locally"
        });
        let ticket = self
            .post(PATH, "publisher", KEY, Some(&payload), 201)
            .await?;
        ensure!(ticket["revision"]["number"] == 1 && ticket["revision"]["status"] == "uploading");
        payload["releaseNotes"] = json!(" First release ");
        ensure!(
            self.post(PATH, "publisher", KEY, Some(&payload), 201)
                .await?
                == ticket
        );
        payload["releaseNotes"] = json!("Different release");
        self.post(PATH, "publisher", KEY, Some(&payload), 409)
            .await?;

        let id = ticket["requestId"].as_i64().unwrap();
        let revision = format!("{PATH}/{id}/revisions/1");
        let path = format!("{revision}/complete");
        // Failed attempts must release the key for retry after the upload.
        self.post(&path, "publisher", KEY, None, 503).await?;
        let url = ticket["uploadUrl"].as_str().unwrap();
        ensure!(url.starts_with(&format!("{revision}/artifact?token=")));
        self.upload(&format!("{revision}/artifact?token=invalid"), &bytes, 403)
            .await?;
        self.upload(&url.replace("/revisions/1/", "/revisions/2/"), &bytes, 403)
            .await?;
        self.upload(
            &url.replace(&revision, &format!("{PATH}/{}/revisions/1", id + 1)),
            &bytes,
            403,
        )
        .await?;
        self.upload(url, &bytes[1..], 422).await?;
        let mut corrupt = bytes.clone();
        corrupt[0] ^= 1;
        self.upload(url, &corrupt, 422).await?;
        self.upload(url, &bytes, 204).await?;
        self.upload(url, &bytes, 204).await?;

        self.post(&path, "stranger", KEY, None, 404).await?;
        let detail = self.post(&path, "publisher", KEY, None, 200).await?;
        ensure!(
            detail["id"] == id && detail["status"] == "awaiting_admin",
            "unexpected completion: {detail}"
        );
        ensure!(detail["revision"]["capabilities"] == json!(["skill:example"]));
        ensure!(detail["revision"]["packageEntryCount"] == 2);
        ensure!(self.post(&path, "publisher", KEY, None, 200).await? == detail);
        let again = self
            .post(&path, "publisher", "another-key", None, 200)
            .await?;
        ensure!(again["events"] == detail["events"]);
        self.upload(url, &bytes, 409).await?;
        self.withdraw_and_revise(mysql, id, payload).await
    }

    async fn withdraw_and_revise(
        &self,
        mysql: &brz_mysql::MysqlService,
        id: i64,
        mut payload: Value,
    ) -> Result<()> {
        let withdraw = format!("{PATH}/{id}/withdraw");
        let revisions = format!("{PATH}/{id}/revisions");
        payload.as_object_mut().unwrap().remove("slug");
        self.post(&revisions, "publisher", KEY, Some(&payload), 409)
            .await?;
        self.post(&withdraw, "stranger", KEY, None, 404).await?;
        let set_mr = "UPDATE plugin_publication_revisions SET merge_request_iid=?,merge_request_status='opened' WHERE request_id=? AND revision=1";
        mysql.execute(set_mr, (18, id)).await?;
        self.post(&withdraw, "publisher", KEY, None, 502).await?;
        mysql.execute(set_mr, (17, id)).await?;
        let detail = self.post(&withdraw, "publisher", KEY, None, 200).await?;
        ensure!(detail["gitlab"]["mergeRequestStatus"] == "closed");
        ensure!(detail["status"] == "withdrawn" && detail["revision"]["status"] == "withdrawn");
        ensure!(detail["actionEligibility"]["canCreateRevision"] == true);
        ensure!(
            self.post(&withdraw, "publisher", "withdraw-again", None, 200)
                .await?["events"]
                == detail["events"]
        );

        let invalid = self
            .post(&revisions, "publisher", KEY, Some(&json!({})), 422)
            .await?;
        ensure!(invalid["errors"][0]["loc"] == json!(["body", "requestedVersion"]));
        self.post(&revisions, "stranger", KEY, Some(&payload), 404)
            .await?;
        let ticket = self
            .post(&revisions, "publisher", KEY, Some(&payload), 201)
            .await?;
        ensure!(ticket["revision"]["number"] == 2 && ticket["revision"]["status"] == "uploading");
        ensure!(
            ticket["uploadUrl"]
                .as_str()
                .unwrap()
                .starts_with(&format!("{revisions}/2/artifact?token="))
        );
        payload["sourcePluginId"] = json!(-1);
        ensure!(
            self.post(&revisions, "publisher", KEY, Some(&payload), 201)
                .await?
                == ticket
        );
        ensure!(self.post(&withdraw, "publisher", KEY, None, 200).await? == detail);
        self.post(&revisions, "publisher", "new-revision", Some(&payload), 409)
            .await?;
        Ok(())
    }
}
