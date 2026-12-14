// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[test]
fn extract_direct_and_quoted_files_with_json_or_object_content() {
    let metadata = json!({"downloadCode":"one","fileName":"资料.pdf"});
    for content in [metadata.clone(), json!(metadata.to_string())] {
        let direct = json!({"msgtype":"file","content":content});
        let quote = json!({"msgtype":"text","text":{"isReplyMsg":true,"repliedMsg":{
            "msgType":"file","content":content
        }}});
        for input in [direct, quote] {
            let downloads = requests(&input, &[]);
            assert_eq!(downloads.len(), 1);
            assert_eq!(downloads[0].code, "one");
            assert_eq!(downloads[0].filename.as_deref(), Some("资料.pdf"));
        }
    }
    for content in [
        json!("bad"),
        json!({"downloadUrl":"https://example.com"}),
        Value::Null,
    ] {
        assert!(requests(&json!({"msgtype":"file","content":content}), &[]).is_empty());
    }
}

#[test]
fn rich_text_preserves_order_and_quoted_picture_requires_a_reply() {
    let images = requests(&json!({"msgtype":"richText"}), &["A".into(), "B".into()]);
    assert_eq!(
        images.iter().map(|d| d.code.as_str()).collect::<Vec<_>>(),
        ["A", "B"]
    );
    let mut quote = json!({"msgtype":"text","text":{"isReplyMsg":true,"repliedMsg":{
        "msgType":"picture","content":{"downloadCode":"Q"}
    }}});
    let downloads = requests(&quote, &[]);
    assert_eq!(downloads[0].code, "Q");
    assert!(downloads[0].filename.is_none());
    quote["text"]["isReplyMsg"] = json!(false);
    assert!(requests(&quote, &[]).is_empty());
}

#[test]
fn only_successful_downloads_contribute_to_display_text() {
    assert!(fallback(&[], 0).is_empty());
    let files = [
        Attachment {
            filename: image_filename(1, "image/jpeg"),
            data: Vec::new(),
        },
        Attachment {
            filename: "report.docx".to_owned(),
            data: Vec::new(),
        },
    ];
    assert_eq!(files[0].filename, "im_image_1.jpg");
    assert_eq!(
        image_filename(2, "application/octet-stream"),
        "im_image_2.png"
    );
    assert_eq!(fallback(&files[..1], 1), "[图片]");
    assert_eq!(fallback(&files, 1), "[文件] report.docx");
}
