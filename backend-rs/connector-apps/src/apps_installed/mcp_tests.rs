use super::*;

#[tokio::test]
async fn stalled_tool_call_reports_timeout_without_the_endpoint() {
    // Leave the socket listening without sending response headers.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!(
        "http://{}/mcp?token=secret401",
        listener.local_addr().unwrap()
    );
    let client = HttpClient::builder()
        .read_timeout(Duration::from_millis(50))
        .build()
        .unwrap();
    let mut session = StreamableSession {
        endpoint: client.endpoint(&url).unwrap(),
        headers: vec![],
        protocol_version: None,
        session_id: None,
        initialized: true,
        next_id: 1,
    };
    let error = session.request("tools/call", None).await.unwrap_err();
    assert_eq!(
        error.to_string(),
        "MCP transport failure: tools/call: request timed out"
    );
}

#[test]
fn handshake_uses_source_protocol_version() {
    let initialize = json!({
        "jsonrpc": "2.0",
        "id": 0,
        "method": "initialize",
        "params": {
            "protocolVersion": HANDSHAKE_PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": {"name": "mcp", "version": "0.1.0"},
        },
    });
    assert_eq!(initialize["params"]["protocolVersion"], "2025-11-25");
    assert_eq!(initialize["params"]["clientInfo"]["name"], "mcp");
    assert_eq!(initialize["params"]["clientInfo"]["version"], "0.1.0");
}

#[test]
fn tool_definition_keeps_input_schema_and_annotations() {
    let tool: ToolDefinition = serde_json::from_value(json!({
        "name": "get_capabilities",
        "outputSchema":{"type":"object"},
        "title": "Get Capabilities",
        "description": "Return the capabilities.",
        "inputSchema": {
            "type": "object",
            "properties": {},
            "required": [],
            "additionalProperties": false,
        },
        "annotations": {
            "readOnlyHint": true,
            "destructiveHint": false,
            "idempotentHint": false,
            "openWorldHint": false,
        },
    }))
    .expect("recorded tools/list entry decodes");
    assert_eq!(
        tool.output_schema.as_ref().unwrap().to_value(),
        json!({"type":"object"})
    );
    assert_eq!(tool.name, "get_capabilities");
    assert_eq!(tool.title.as_deref(), Some("Get Capabilities"));
    assert_eq!(
        tool.input_schema
            .as_ref()
            .map(brz_json::OpaqueJson::to_value),
        Some(json!({
            "type": "object",
            "properties": {},
            "required": [],
            "additionalProperties": false,
        }))
    );
    assert_eq!(
        tool.annotations
            .as_ref()
            .map(brz_json::OpaqueJson::to_value),
        Some(json!({
            "readOnlyHint": true,
            "destructiveHint": false,
            "idempotentHint": false,
            "openWorldHint": false,
        }))
    );
}

#[test]
fn tool_definition_tolerates_missing_optional_members() {
    let tool: ToolDefinition = serde_json::from_value(json!({"name": "bare"}))
        .expect("a tool without hints still decodes");
    assert_eq!(tool.name, "bare");
    assert_eq!(tool.title, None);
    assert_eq!(tool.description, None);
    assert!(tool.input_schema.is_none());
    assert!(tool.annotations.is_none());
}

/// One scripted answer the fixture returns for the next request.
struct Scripted {
    status: u16,
    content_type: &'static str,
    headers: Vec<(&'static str, &'static str)>,
    body: String,
    /// Keep the socket open after writing, like a server holding an SSE tail.
    hold_open: bool,
}

type RecordedHeaders = std::sync::Arc<std::sync::Mutex<Vec<Vec<(String, String)>>>>;

/// Serve one connection per scripted answer, recording every request head.
async fn serve_script(script: Vec<Scripted>) -> (String, RecordedHeaders) {
    use tokio::io::AsyncWriteExt as _;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let recorded: RecordedHeaders = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let recorder = std::sync::Arc::clone(&recorded);
    tokio::spawn(async move {
        let mut remaining = script.into_iter();
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
            let Some(answer) = remaining.next() else {
                return;
            };
            let head = read_request_head(&mut stream).await;
            recorder.lock().unwrap().push(head);
            let mut raw = format!(
                "HTTP/1.1 {} X\r\ncontent-type: {}\r\n",
                answer.status, answer.content_type
            );
            for (name, value) in &answer.headers {
                raw.push_str(&format!("{name}: {value}\r\n"));
            }
            raw.push_str(&format!("content-length: {}\r\n", answer.body.len()));
            raw.push_str("connection: close\r\n\r\n");
            raw.push_str(&answer.body);
            let _ = stream.write_all(raw.as_bytes()).await;
            if answer.hold_open {
                tokio::time::sleep(std::time::Duration::from_secs(5)).await;
            }
        }
    });
    (format!("http://{address}/mcp"), recorded)
}

/// Read one request's header block and body, returning the lowercased head.
async fn read_request_head(stream: &mut tokio::net::TcpStream) -> Vec<(String, String)> {
    use tokio::io::AsyncReadExt as _;
    let mut buffer = Vec::new();
    let mut chunk = [0_u8; 2048];
    loop {
        if let Some(position) = buffer.windows(4).position(|window| window == b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&buffer[..position]).to_string();
            let length = head
                .lines()
                .find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("content-length")
                        .then(|| value.trim().parse::<usize>().ok())?
                })
                .unwrap_or(0);
            let start = position + 4;
            while buffer.len() < start + length {
                let read = stream.read(&mut chunk).await.unwrap_or(0);
                if read == 0 {
                    break;
                }
                buffer.extend_from_slice(&chunk[..read]);
            }
            return head
                .lines()
                .skip(1)
                .filter_map(|line| line.split_once(':'))
                .map(|(name, value)| (name.trim().to_ascii_lowercase(), value.trim().to_string()))
                .collect();
        }
        let read = stream.read(&mut chunk).await.unwrap_or(0);
        if read == 0 {
            return Vec::new();
        }
        buffer.extend_from_slice(&chunk[..read]);
    }
}

fn header_value(head: &[(String, String)], name: &str) -> Option<String> {
    head.iter()
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.clone())
}

/// A stateful server hands out `Mcp-Session-Id` on `initialize`; every later
/// request of the session must echo it.
#[tokio::test]
async fn stateful_servers_receive_the_session_id_on_later_requests() {
    let (url, recorded) = serve_script(vec![
        Scripted {
            status: 200,
            content_type: "application/json",
            headers: vec![("mcp-session-id", "sess-42")],
            body: json!({
                "jsonrpc": "2.0",
                "id": 0,
                "result": {"protocolVersion": "2025-06-18"},
            })
            .to_string(),
            hold_open: false,
        },
        Scripted {
            status: 202,
            content_type: "application/json",
            headers: vec![],
            body: String::new(),
            hold_open: false,
        },
        Scripted {
            status: 200,
            content_type: "application/json",
            headers: vec![],
            body: json!({"jsonrpc": "2.0", "id": 1, "result": {"tools": []}}).to_string(),
            hold_open: false,
        },
    ])
    .await;

    let tools = list_tools_with_headers(&url, &[]).await.unwrap();
    assert!(tools.is_empty());

    let heads = recorded.lock().unwrap().clone();
    assert_eq!(heads.len(), 3);
    assert_eq!(header_value(&heads[0], "mcp-session-id"), None);
    assert_eq!(
        header_value(&heads[1], "mcp-session-id").as_deref(),
        Some("sess-42")
    );
    assert_eq!(
        header_value(&heads[2], "mcp-session-id").as_deref(),
        Some("sess-42")
    );
    // The source `httpx.AsyncClient` sends its default user agent on every
    // request of the session; the recorded upstream sees exactly that value.
    for head in &heads {
        assert_eq!(
            header_value(head, "user-agent").as_deref(),
            Some(crate::apps_installed::SOURCE_USER_AGENT),
            "every session request carries the Source httpx user agent"
        );
    }
}

/// An event-stream answer is decoded when its reply arrives, without waiting
/// for the server to close the connection.
#[tokio::test]
async fn event_stream_replies_are_decoded_without_waiting_for_eof() {
    let sse = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"tools\":[{\"name\":\"echo\"}]}}\n\n";
    let (url, _) = serve_script(vec![
        Scripted {
            status: 200,
            content_type: "application/json",
            headers: vec![],
            body: json!({
                "jsonrpc": "2.0",
                "id": 0,
                "result": {"protocolVersion": "2025-06-18"},
            })
            .to_string(),
            hold_open: false,
        },
        Scripted {
            status: 202,
            content_type: "application/json",
            headers: vec![],
            body: String::new(),
            hold_open: false,
        },
        Scripted {
            status: 200,
            content_type: "text/event-stream",
            headers: vec![],
            body: sse.to_string(),
            hold_open: true,
        },
    ])
    .await;

    let tools = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        list_tools_with_headers(&url, &[]),
    )
    .await
    .expect("the SSE reply must resolve before the connection closes")
    .unwrap();

    assert_eq!(tools.len(), 1);
    assert_eq!(tools[0].name, "echo");
}

/// `tools/call` may also answer with an event stream.
#[tokio::test]
async fn tool_calls_decode_event_stream_results() {
    let sse = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"ok\"}],\"isError\":false}}\n\n";
    let (url, _) = serve_script(vec![
        Scripted {
            status: 200,
            content_type: "application/json",
            headers: vec![],
            body: json!({
                "jsonrpc": "2.0",
                "id": 0,
                "result": {"protocolVersion": "2025-06-18"},
            })
            .to_string(),
            hold_open: false,
        },
        Scripted {
            status: 202,
            content_type: "application/json",
            headers: vec![],
            body: String::new(),
            hold_open: false,
        },
        Scripted {
            status: 200,
            content_type: "text/event-stream",
            headers: vec![],
            body: sse.to_string(),
            hold_open: true,
        },
    ])
    .await;

    let call = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        call_tool_for_transport("streamable-http", &url, &[], "echo", &json!({})),
    )
    .await
    .expect("the SSE reply must resolve before the connection closes")
    .unwrap();

    assert!(!call.is_error);
    assert_eq!(call.content[0]["text"], json!("ok"));
}

/// One event split across two writes still decodes.
#[tokio::test]
async fn event_stream_events_split_across_chunks_are_reassembled() {
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let sse_head = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,";
    let sse_tail = "\"result\":{\"tools\":[{\"name\":\"split\"}]}}\n\n";
    tokio::spawn(async move {
        let answers = [
            (
                "application/json",
                json!({
                    "jsonrpc": "2.0",
                    "id": 0,
                    "result": {"protocolVersion": "2025-06-18"},
                })
                .to_string(),
            ),
            ("application/json", String::new()),
            ("text/event-stream", String::new()),
        ];
        for (content_type, body) in answers {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
            let mut buffer = Vec::new();
            let mut chunk = [0_u8; 1024];
            loop {
                let read = stream.read(&mut chunk).await.unwrap_or(0);
                if read == 0 {
                    break;
                }
                buffer.extend_from_slice(&chunk[..read]);
                if String::from_utf8_lossy(&buffer).contains("\r\n\r\n") {
                    break;
                }
            }
            // The event stream has no declared length: it is delimited by
            // the connection close, like a server streaming a session.
            let head = if content_type == "text/event-stream" {
                format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: {content_type}\r\nconnection: close\r\n\r\n"
                )
            } else {
                format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: {content_type}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                    body.len()
                )
            };
            let _ = stream.write_all(head.as_bytes()).await;
            if content_type == "text/event-stream" {
                let _ = stream.write_all(sse_head.as_bytes()).await;
                let _ = stream.flush().await;
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                let _ = stream.write_all(sse_tail.as_bytes()).await;
            } else if !body.is_empty() {
                let _ = stream.write_all(body.as_bytes()).await;
            }
        }
    });

    let tools = list_tools_with_headers(&format!("http://{address}/mcp"), &[])
        .await
        .unwrap();
    assert_eq!(tools.len(), 1);
    assert_eq!(tools[0].name, "split");
}

/// The connector tool call keeps one session open: `initialize` (id 0),
/// `notifications/initialized`, `tools/list` (id 1), then `tools/call`
/// (id 2) — the id progression the source client produces.
///
/// The source client queues `notifications/initialized` on the transport's
/// background writer, so `initialize()` returns before that POST and the
/// caller's next database read runs in between. The session must not send the
/// notification during `open`.
#[tokio::test]
async fn connector_call_lists_before_calling_on_the_same_session() {
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

    type Recorded = std::sync::Arc<std::sync::Mutex<Vec<(String, serde_json::Value)>>>;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let recorded: Recorded = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let recorder = std::sync::Arc::clone(&recorded);
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
            let mut buffer = Vec::new();
            let mut chunk = [0_u8; 4096];
            let (head, body) = loop {
                let read = stream.read(&mut chunk).await.unwrap_or(0);
                if read == 0 {
                    return;
                }
                buffer.extend_from_slice(&chunk[..read]);
                if let Some(position) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
                    let head = String::from_utf8_lossy(&buffer[..position]).to_string();
                    let length = head
                        .lines()
                        .find_map(|line| {
                            let (name, value) = line.split_once(':')?;
                            name.eq_ignore_ascii_case("content-length")
                                .then(|| value.trim().parse::<usize>().ok())?
                        })
                        .unwrap_or(0);
                    let start = position + 4;
                    while buffer.len() < start + length {
                        let read = stream.read(&mut chunk).await.unwrap_or(0);
                        if read == 0 {
                            break;
                        }
                        buffer.extend_from_slice(&chunk[..read]);
                    }
                    break (
                        head,
                        buffer[start..(start + length).min(buffer.len())].to_vec(),
                    );
                }
            };
            let _ = head;
            let message: serde_json::Value =
                serde_json::from_slice(&body).unwrap_or(serde_json::Value::Null);
            let method = message
                .get("method")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .to_string();
            recorder
                .lock()
                .unwrap()
                .push((method.clone(), message.clone()));
            let (status, reply) = match method.as_str() {
                "initialize" => (
                    200,
                    json!({"jsonrpc":"2.0","id":message["id"].clone(),"result":{"protocolVersion":"2025-11-25"}}),
                ),
                "notifications/initialized" => (202, serde_json::Value::Null),
                "tools/list" => (
                    200,
                    json!({"jsonrpc":"2.0","id":message["id"].clone(),"result":{"tools":[{"name":"get_build_status","inputSchema":{"type":"object","properties":{"build_id":{"type":"string"}}}}]}}),
                ),
                "tools/call" => (
                    200,
                    json!({"jsonrpc":"2.0","id":message["id"].clone(),"result":{"content":[{"type":"text","text":"Wegent Sites tool completed successfully."}],"structuredContent":{"status":"building"},"isError":false}}),
                ),
                _ => (
                    200,
                    json!({"jsonrpc":"2.0","id":message["id"].clone(),"result":{}}),
                ),
            };
            let reply = if reply.is_null() {
                String::new()
            } else {
                reply.to_string()
            };
            let head = format!(
                "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                reply.len()
            );
            let _ = stream.write_all(head.as_bytes()).await;
            let _ = stream.write_all(reply.as_bytes()).await;
        }
    });

    let url = format!("http://{address}/mcp");
    let mut session = McpSession::open("streamable-http", &url, &[])
        .await
        .expect("handshake completes");
    // Only `initialize` may have left the process yet: the initialized
    // notification is deferred to the first request so the caller's database
    // read can run between them, as the source's background writer allows.
    {
        let sent: Vec<String> = recorded
            .lock()
            .unwrap()
            .iter()
            .map(|(method, _)| method.clone())
            .collect();
        assert_eq!(sent, vec!["initialize".to_string()]);
    }
    let tool = find_tool(&mut session, "get_build_status")
        .await
        .expect("tools/list completes")
        .expect("the tool is listed");
    assert_eq!(tool.name, "get_build_status");
    let result = session
        .request(
            "tools/call",
            Some(json!({"name": tool.name, "arguments": {"build_id": "bld"}})),
        )
        .await
        .expect("tools/call completes");

    let call = ToolCall::from_result(&result);
    assert_eq!(
        call.content,
        json!([{"type": "text", "text": "Wegent Sites tool completed successfully."}])
    );
    assert_eq!(call.structured_content, Some(json!({"status": "building"})));
    assert!(!call.is_error);

    let recorded = recorded.lock().unwrap().clone();
    let methods: Vec<&str> = recorded.iter().map(|(method, _)| method.as_str()).collect();
    assert_eq!(
        methods,
        vec![
            "initialize",
            "notifications/initialized",
            "tools/list",
            "tools/call"
        ]
    );
    assert_eq!(recorded[0].1["id"], json!(0));
    assert_eq!(recorded[2].1["id"], json!(1));
    assert_eq!(recorded[3].1["id"], json!(2));
    assert_eq!(recorded[3].1["params"]["name"], json!("get_build_status"));
}

/// Streamable-HTTP answers keep the same classification as the SSE
/// transport: 401/403 mean the credential was rejected, 5xx is a transport
/// failure that keeps the grant.
#[tokio::test]
async fn streamable_http_status_classes_match_the_grant_contract() {
    let (url, _) = serve_script(vec![Scripted {
        status: 401,
        content_type: "application/json",
        headers: vec![],
        body: String::new(),
        hold_open: false,
    }])
    .await;
    assert!(matches!(
        list_tools_with_headers(&url, &[]).await.unwrap_err(),
        McpError::Unauthorized(_)
    ));

    let (url, _) = serve_script(vec![Scripted {
        status: 500,
        content_type: "application/json",
        headers: vec![],
        body: String::new(),
        hold_open: false,
    }])
    .await;
    assert!(matches!(
        list_tools_with_headers(&url, &[]).await.unwrap_err(),
        McpError::Transport(_)
    ));
}

/// A legacy HTTP+SSE MCP server that answers one discovery per stream.
pub(crate) async fn spawn_sse_server() -> String {
    use tokio::io::AsyncWriteExt as _;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            read_request_head(&mut stream).await;
            stream
                .write_all(
                    b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\n\r\n\
                  event: endpoint\r\ndata: /messages\r\n\r\n",
                )
                .await
                .unwrap();

            // Drain each POST before closing it. The initialized notification has no reply.
            for reply in [
                Some(json!({"jsonrpc":"2.0","id":0,"result":{"protocolVersion":"2024-11-05"}})),
                None,
                Some(json!({"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"read_doc"}]}})),
            ] {
                let (mut post, _) = listener.accept().await.unwrap();
                read_request_head(&mut post).await;
                post.write_all(
                    b"HTTP/1.1 202 Accepted\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
                )
                .await
                .unwrap();
                if let Some(reply) = reply {
                    let frame = format!("event: message\r\ndata: {reply}\r\n\r\n");
                    stream.write_all(frame.as_bytes()).await.unwrap();
                }
            }
        }
    });
    format!("http://{address}/sse")
}
