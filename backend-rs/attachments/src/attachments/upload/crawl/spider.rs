// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! SpiderJobClient submits once, polls the queue and fetches completed rows.
use super::{Duration, Value};
use brz_http::Client;

const SUBMIT: &str = "http://iam.erp.sina.com.cn/interface/index.php/c_cms_helper/run_job";
const STATUS: &str = "http://queue.spider.pub.sina.com.cn:9050/get_run";
const RESULT: &str = "http://queue.spider.pub.sina.com.cn:9050/get_result";

pub(super) fn site(host: &str) -> Option<&'static str> {
    for (domain, name) in [
        ("xiaohongshu.com", "xiaohongshu"),
        ("xhslink.com", "xiaohongshu"),
        ("douyin.com", "douyin"),
        ("bilibili.com", "bilibili"),
        ("b23.tv", "bilibili"),
    ] {
        if host == domain || host.strip_suffix(domain).is_some_and(|s| s.ends_with('.')) {
            return Some(name);
        }
    }
    None
}

pub(super) fn page<'a>(source: &'a str, site: Option<&str>) -> [(&'static str, &'a str); 3] {
    let options = if site == Some("xiaohongshu") {
        r#"{"comment":1}"#
    } else {
        ""
    };
    [("type", "page"), ("url", source), ("options", options)]
}

async fn get(
    client: &Client,
    url: &str,
    params: &[(&str, &str)],
    fallback: &str,
) -> Result<Value, String> {
    let request = client
        .get(url)
        .map_err(|_| "Spider API request failed")?
        .query(params)
        .header("accept", "*/*")
        .header("user-agent", "python-httpx/0.28.1");
    let response = request
        .send()
        .await
        .map_err(|_| "Spider API request failed")?;
    if !response.status().is_success() {
        return Err("Spider API request failed".into());
    }
    let body = response
        .json::<Value>()
        .await
        .map_err(|_| "Spider API returned invalid JSON")?;
    if !body.is_object() {
        return Err("Spider API returned an invalid response".into());
    }
    if body["code"] != 0 {
        return Err(body["desc"].as_str().unwrap_or(fallback).trim().to_owned());
    }
    Ok(body)
}

/// Return true only after a completed job. A valid pending state resets the retry budget.
fn poll(status: Option<i64>, failures: &mut u8) -> Result<bool, String> {
    match status {
        Some(0) => {
            *failures = 0;
            Ok(false)
        }
        Some(1) => Ok(true),
        Some(2) => Err("External web crawl job failed".into()),
        Some(3) => Err("External web crawl job timed out".into()),
        _ => {
            *failures += 1;
            if *failures >= 3 {
                Err("Spider status query failed three consecutive times".into())
            } else {
                Ok(false)
            }
        }
    }
}

pub(super) async fn job(params: &[(&str, &str)]) -> Result<Vec<Value>, String> {
    run(params, [SUBMIT, STATUS, RESULT], Duration::from_secs(5)).await
}

async fn run(
    params: &[(&str, &str)],
    [submit_url, status_url, result_url]: [&str; 3],
    poll_interval: Duration,
) -> Result<Vec<Value>, String> {
    tokio::time::timeout(Duration::from_secs(300), async {
        let client = Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(30))
            .timeout(Duration::from_secs(40))
            .configure(|b| b.redirect(brz_http::reqwest::redirect::Policy::none()))
            .build()
            .map_err(|_| "Spider API request failed")?;
        let submit = get(
            &client,
            submit_url,
            params,
            "External web crawl submission failed",
        )
        .await?;
        let id = super::text(&submit["result"], "run_id")
            .ok_or("External web crawl run id is missing")?;
        let query = [("run_id", id)];
        let mut failures = 0;
        loop {
            let status = get(&client, status_url, &query, "Spider status query failed")
                .await
                .ok()
                .and_then(|v| v["result"]["row"]["result"].as_i64());
            if poll(status, &mut failures)? {
                break;
            }
            tokio::time::sleep(poll_interval).await;
        }
        let mut result = get(
            &client,
            result_url,
            &query,
            "External web crawl result query failed",
        )
        .await?;
        let Some(Value::Array(rows)) = result.get_mut("result").and_then(|r| r.get_mut("rows"))
        else {
            return Err("External web crawl result rows are missing".into());
        };
        if !rows.iter().all(Value::is_object) {
            return Err("External web crawl result rows are invalid".into());
        }
        Ok(std::mem::take(rows))
    })
    .await
    .map_err(|_| "External web crawl job timed out")?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn polling_distinguishes_failed_jobs_from_transient_reads() {
        let mut failures = 0;
        assert!(!poll(Some(0), &mut failures).unwrap());
        assert!(!poll(None, &mut failures).unwrap());
        assert_eq!(
            poll(Some(2), &mut failures).unwrap_err(),
            "External web crawl job failed"
        );
        assert!(poll(Some(3), &mut failures).is_err());
        assert!(poll(Some(1), &mut failures).unwrap());
    }
    #[test]
    fn pending_resets_consecutive_error_budget() {
        let mut failures = 2;
        assert!(!poll(Some(0), &mut failures).unwrap());
        assert!(!poll(Some(99), &mut failures).unwrap());
        assert!(!poll(None, &mut failures).unwrap());
        assert!(poll(None, &mut failures).is_err());
    }
    #[test]
    fn page_requests_are_host_specific() {
        assert_eq!(site("notdouyin.com"), None);
        assert_eq!(site("www.douyin.com"), Some("douyin"));
        assert_eq!(page("u", site("xhslink.com"))[2].1, r#"{"comment":1}"#);
        assert_eq!(
            page("u", site("b23.tv")),
            [("type", "page"), ("url", "u"), ("options", "")]
        );
    }

    async fn capture(
        responses: Vec<Option<&'static str>>,
    ) -> (Vec<String>, Result<Vec<Value>, String>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            let mut requests = vec![];
            for body in responses {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = vec![];
                loop {
                    let mut buf = [0; 1024];
                    let n = socket.read(&mut buf).await.unwrap();
                    request.extend_from_slice(&buf[..n]);
                    if n == 0 || request.windows(4).any(|p| p == b"\r\n\r\n") {
                        break;
                    }
                }
                let head = String::from_utf8(request).unwrap();
                assert!(
                    head.to_ascii_lowercase()
                        .contains("user-agent: python-httpx/0.28.1")
                );
                requests.push(head.lines().next().unwrap().to_owned());
                if let Some(body) = body {
                    let wire = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    socket.write_all(wire.as_bytes()).await.unwrap();
                }
            }
            requests
        });
        let result = run(
            &page("https://example.org/x", None),
            [
                &format!("{base}/submit"),
                &format!("{base}/status"),
                &format!("{base}/result"),
            ],
            Duration::ZERO,
        )
        .await;
        (
            tokio::time::timeout(Duration::from_secs(3), task)
                .await
                .unwrap()
                .unwrap(),
            result,
        )
    }

    const SUBMITTED: &str = r#"{"code":0,"result":{"run_id":"local"}}"#;
    #[tokio::test]
    async fn disconnected_poll_retries_without_resubmitting_or_fetching_failed_rows() {
        let (requests, result) = capture(vec![
            Some(SUBMITTED),
            Some(r#"{"code":0,"result":{"row":{"result":0}}}"#),
            None,
            Some(r#"{"code":0,"result":{"row":{"result":2}}}"#),
        ])
        .await;
        assert_eq!(result.unwrap_err(), "External web crawl job failed");
        assert_eq!(
            requests[0],
            "GET /submit?type=page&url=https%3A%2F%2Fexample.org%2Fx&options= HTTP/1.1"
        );
        assert_eq!(requests[1..], ["GET /status?run_id=local HTTP/1.1"; 3]);
    }

    #[tokio::test]
    async fn completed_job_fetches_rows_once() {
        let (requests, result) = capture(vec![
            Some(SUBMITTED),
            Some(r#"{"code":0,"result":{"row":{"result":1}}}"#),
            Some(r#"{"code":0,"result":{"rows":[{"site":"demo"}]}}"#),
        ])
        .await;
        assert_eq!(requests[2], "GET /result?run_id=local HTTP/1.1");
        assert_eq!(result.unwrap()[0]["site"], "demo");
    }
}
