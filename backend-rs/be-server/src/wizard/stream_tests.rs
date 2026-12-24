// SPDX-License-Identifier: Apache-2.0
use super::*;
use futures_util::StreamExt;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

fn config() -> ModelConfig {
    extract_and_process_model_config(
        &json!({"modelConfig":{"env":{
            "model":"gemini","base_url":"https://example.invalid/","model_id":"demo","api_key":""
        }}}),
        1,
        "tester",
    )
    .unwrap()
}

#[test]
fn requests_preserve_provider_specific_message_shapes() {
    let body = TestPromptRequest {
        system_prompt: "system".into(),
        test_message: "question".into(),
        model_name: None,
    };
    let config = config();
    let (url, request) = Provider::Gemini.request(&config, &body);
    assert_eq!(
        url,
        "https://example.invalid/v1beta/models/demo-preview:streamGenerateContent?alt=sse"
    );
    assert_eq!(
        request,
        json!({"contents":[{"role":"user","parts":[{"text":"question"}]}],"system_instruction":{"parts":[{"text":"system"}]}})
    );
    let (_, request) = Provider::Claude.request(&config, &body);
    assert_eq!(
        request,
        json!({"model":"demo","messages":[{"role":"user","content":"question"}],"system":"system","stream":true,"max_tokens":32768})
    );
    let (_, request) = Provider::OpenAi.request(&config, &body);
    assert_eq!(
        request["messages"][0],
        json!({"role":"system","content":"system"})
    );
    let empty = TestPromptRequest {
        system_prompt: String::new(),
        ..body
    };
    assert_eq!(
        Provider::OpenAi.request(&config, &empty).1["messages"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert!(
        Provider::Claude
            .request(&config, &empty)
            .1
            .get("system")
            .is_none()
    );
    assert!(
        Provider::Gemini
            .request(&config, &empty)
            .1
            .get("system_instruction")
            .is_none()
    );
}

#[test]
fn provider_events_filter_non_text_and_preserve_python_format() {
    let mut q = VecDeque::new();
    let input = ": keepalive\r\ndata: invalid\ndata:{\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"猫\"},{\"text\":\"line\\n\"}]}},{\"content\":{\"parts\":[{\"text\":\"ignore\"}]}}]}\r\n";
    let mut lines = Lines::default();
    for byte in input.as_bytes().chunks(1) {
        assert!(
            !lines
                .push(byte, |line| Provider::Gemini.consume(line, &mut q))
                .unwrap()
        );
    }
    assert_eq!(
        q.pop_front().unwrap(),
        "data: {\"content\": \"\\u732b\", \"done\": false}\n\n"
    );
    assert_eq!(
        q.pop_front().unwrap(),
        "data: {\"content\": \"line\\n\", \"done\": false}\n\n"
    );
    Provider::OpenAi.consume(br#"data: {"choices":[{"delta":{"reasoning_content":"hidden"}},{"delta":{"content":"ignored"}}]}"#,&mut q).unwrap();
    Provider::Claude.consume(br#"data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"answer"}}"#,&mut q).unwrap();
    assert_eq!(q.len(), 1);
    assert_eq!(
        Provider::Claude
            .consume(
                br#"data: {"type":"error","error":{"message":"failure"}}"#,
                &mut q
            )
            .unwrap_err(),
        "failure"
    );
}

async fn fixture(status: &'static str, data: &'static str) -> PromptStream {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut buf = [0u8; 2048];
        socket.read_exact(&mut buf[..4]).await.unwrap();
        assert_eq!(&buf[..4], b"POST");
        let mut received = 4;
        while !buf[..received].windows(4).any(|w| w == b"\r\n\r\n") {
            let n = socket.read(&mut buf[received..]).await.unwrap();
            assert!(n > 0);
            received += n;
        }
        let response = format!(
            "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Type: text/event-stream\r\n\r\n{data}"
        );
        socket.write_all(response.as_bytes()).await.unwrap();
        if data.contains("[DONE]") {
            // The producer leaves the connection open until its consumer exits.
            let _ = socket.read(&mut buf).await;
        }
    });
    let start = brz_http::Client::new()
        .post(format!("http://{addr}/"))
        .unwrap();
    Events::new(Provider::OpenAi, Some(start)).stream()
}

#[tokio::test]
async fn done_does_not_wait_for_transport_eof() {
    let mut body=fixture("200 OK","data: {\"choices\":[{\"delta\":{\"content\":\"one\"}}]}\ndata: [DONE]\ndata: {\"_error\":\"late\"}\n").await;
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        assert_eq!(
            body.next().await.unwrap().unwrap(),
            "data: {\"content\": \"one\", \"done\": false}\n\n"
        );
        assert_eq!(
            body.next().await.unwrap().unwrap(),
            "data: {\"content\": \"\", \"done\": true}\n\n"
        );
        assert!(body.next().await.is_none());
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn eof_flushes_partial_line_and_errors_do_not_send_done() {
    let mut body = fixture(
        "200 OK",
        "data: {\"choices\":[{\"delta\":{\"content\":\"last\"}}]}",
    )
    .await;
    assert_eq!(
        body.next().await.unwrap().unwrap(),
        "data: {\"content\": \"last\", \"done\": false}\n\n"
    );
    assert_eq!(
        body.next().await.unwrap().unwrap(),
        "data: {\"content\": \"\", \"done\": true}\n\n"
    );
    for (status, data) in [
        ("400 Bad Request", "failure"),
        ("200 OK", "data: {\"_error\":\"failure\"}\n"),
    ] {
        let mut body = fixture(status, data).await;
        assert_eq!(
            body.next().await.unwrap().unwrap(),
            "data: {\"error\": \"failure\"}\n\n"
        );
        assert!(body.next().await.is_none());
    }
}

#[tokio::test]
async fn named_model_is_scoped_to_the_caller_or_public_models() {
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Value as SqlValue};
    let fixture = MysqlRows::start_results(|sql| {
        assert!(sql.contains("kinds.name = "));
        assert!(sql.contains("AND (kinds.user_id = ") && sql.contains("OR kinds.user_id = 0)"));
        let row = vec![
            ("kinds_id", SqlValue::I64(42)),
            ("kinds_user_id", SqlValue::I64(7)),
            ("kinds_kind", SqlValue::Text("Model".into())),
            ("kinds_name", SqlValue::Text("demo".into())),
            ("kinds_namespace", SqlValue::Text("default".into())),
            ("kinds_json", SqlValue::Text("{}".into())),
            ("kinds_is_active", SqlValue::I8(1)),
            ("kinds_created_at", SqlValue::DateTime),
            ("kinds_updated_at", SqlValue::DateTime),
        ];
        (row.clone(), vec![row])
    })
    .await;
    let state = crate::app_test_support::app(fixture.mysql.clone());
    let model = test_model(&state, 7, Some("demo")).await.unwrap();
    assert_eq!(model.id, 42);
}

#[tokio::test]
async fn idle_provider_returns_one_safe_error_without_done() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let start = chat_client(std::time::Duration::from_millis(50))
        .unwrap()
        .post(format!("http://{addr}/?key=test"))
        .unwrap();
    let events = Events::new(Provider::OpenAi, Some(start));
    let mut body = events.stream();
    assert_eq!(
        body.next().await.unwrap().unwrap(),
        "data: {\"error\": \"Unknown error from LLM\"}\n\n"
    );
    assert!(body.next().await.is_none());
}
