// SPDX-License-Identifier: Apache-2.0
use super::*;

fn request() -> IteratePromptRequest {
    IteratePromptRequest {
        current_prompt: "original".into(),
        test_message: "question".into(),
        model_response: "response".into(),
        user_feedback: "shorten".into(),
        selected_text: None,
        _model_name: None,
    }
}

#[test]
fn optional_selection_preserves_spacing() {
    let mut body = request();
    assert!(
        body.message()
            .contains("response\n---\n\nThe user's feedback")
    );
    body.selected_text = Some(String::new());
    assert_eq!(body.message(), request().message());
    body.selected_text = Some("example".into());
    assert!(body.message().contains(">>> example <<<"));
}

#[test]
fn first_choice_deltas_are_joined_before_parsing() {
    let stream = r#"data: {"choices":[{"delta":{"reasoning_content":"ignored"}}]}
data: {"choices":[{"delta":{"content":"prefix {\"improved_prompt\":\"new\""}},{"delta":{"content":"ignored"}}]}
data:{"choices":[{"delta":{"content":",\"changes_summary\":\"shorter\"} suffix"}}]}
data: [DONE]
data: {"_error":"ignored"}"#;
    let mut content = completion::Content::default();
    assert!(content.push(stream.as_bytes()).unwrap());
    let text = content.finish().unwrap();
    let result = request().improved(&text);
    assert_eq!(result.improved_prompt, "new");
    assert_eq!(result.changes_summary, "shorter");
}

#[test]
fn malformed_json_preserves_prompt() {
    let result = request().improved("invalid");
    assert_eq!(result.improved_prompt, "original");
    assert!(result.changes_summary.starts_with("Could not parse"));
    assert_eq!(
        request().improved("{}").changes_summary,
        "Prompt updated based on feedback."
    );
    let mut content = completion::Content::default();
    assert!(content.push(br#"data: {"_error":"unavailable"}"#).is_ok());
    assert!(content.finish().is_err());
}

#[test]
fn done_returns_before_transport_eof_even_with_split_utf8_and_marker() {
    let data = concat!(
        ": keepalive\r\n",
        "data: malformed\r\n",
        "data: {\"choices\":[{\"delta\":{\"content\":\"改进\"}}]}\r\n\r\n",
        "data: {\"choices\":[],\"usage\":{}}\n\n",
        "data: [DONE]\n",
    );
    let mut content = completion::Content::default();
    let mut chunks = data.as_bytes().chunks(1);
    while !content
        .push(chunks.next().expect("transport still open after [DONE]"))
        .unwrap()
    {}
    assert!(chunks.next().is_none());
    assert_eq!(content.finish().unwrap(), "改进");
}

#[test]
fn eof_without_done_processes_last_unterminated_delta() {
    let mut content = completion::Content::default();
    assert!(
        !content
            .push(br#"data:{"choices":[{"delta":{"content":"last"}}]}"#)
            .unwrap()
    );
    assert_eq!(content.finish().unwrap(), "last");
}
