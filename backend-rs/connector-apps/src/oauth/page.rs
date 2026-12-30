// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use brz_http_server::{Html, HttpResponse};

use super::Outcome;
use crate::http_compat::FastApiError;

const TEMPLATE: &str = include_str!("result_page.html");

struct Copy {
    success: &'static str,
    declined: &'static str,
    return_to_wegent: &'static str,
    retry: &'static str,
    close: &'static str,
    desktop_countdown: &'static str,
    desktop_manual: &'static str,
}

const ENGLISH: Copy = Copy {
    success: "Connector is connected",
    declined: "Authorization declined",
    return_to_wegent: "You can close this window and return to Wegent.",
    retry: "Close this window and return to Wegent to try again.",
    close: "Close window",
    desktop_countdown: "Trying to close this tab in {seconds} s. Return to Wework.",
    desktop_manual: "Close this browser tab manually and return to Wework.",
};

const CHINESE: Copy = Copy {
    success: "连接器已连接",
    declined: "授权已拒绝",
    return_to_wegent: "你可以关闭此窗口，返回 Wegent 继续使用。",
    retry: "请关闭此窗口，返回 Wegent 后重新授权。",
    close: "关闭窗口",
    desktop_countdown: "将在 {seconds} 秒后尝试关闭此标签页，请返回 Wework。",
    desktop_manual: "请手动关闭此浏览器标签页，然后返回 Wework。",
};

fn preferred_language(accept_language: &str) -> &'static str {
    let mut preferred = (0.0, "en");
    for entry in accept_language.to_ascii_lowercase().split(',') {
        let (tag, weight) = entry.split_once(';').unwrap_or((entry, ""));
        let language = match tag.trim().split('-').next() {
            Some("en") => "en",
            Some("zh") => "zh-CN",
            _ => continue,
        };
        let quality = match weight.trim().strip_prefix("q=") {
            Some(value) => match value.parse::<f64>() {
                Ok(value) => value,
                Err(_) => continue,
            },
            None => 1.0,
        };
        if quality > preferred.0 && quality <= 1.0 {
            preferred = (quality, language);
        }
    }
    preferred.1
}

fn render_body(outcome: Outcome, language: &str) -> String {
    let copy = if language == "zh-CN" {
        &CHINESE
    } else {
        &ENGLISH
    };
    let (status, symbol, title, product, instruction, countdown) = match outcome {
        Outcome::Success => (
            "success",
            "✓",
            copy.success,
            "Wegent",
            copy.return_to_wegent,
            "",
        ),
        Outcome::Declined => ("declined", "!", copy.declined, "Wegent", copy.retry, ""),
        Outcome::WeworkDesktopSuccess => (
            "success",
            "✓",
            copy.success,
            "Wework",
            copy.desktop_manual,
            copy.desktop_countdown,
        ),
    };
    // Only fixed copy and language tags enter the page.
    TEMPLATE
        .replace("$language", language)
        .replace("$outcome", status)
        .replace("$symbol", symbol)
        .replace("$title", title)
        .replace("$product", product)
        .replace("$instruction", instruction)
        .replace("$close_countdown", countdown)
        .replace("$close_label", copy.close)
}

pub(super) fn render(
    outcome: Outcome,
    accept_language: &str,
) -> Result<HttpResponse<Html>, FastApiError> {
    let language = preferred_language(accept_language);
    HttpResponse::new(Html(render_body(outcome, language)))
        .header("cache-control", "no-store")
        .and_then(|response| response.header("content-language", language))
        .and_then(|response| response.header("referrer-policy", "no-referrer"))
        .map_err(|_| FastApiError::internal())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_the_first_supported_language_at_the_highest_quality() {
        assert_eq!(preferred_language("fr, zh-TW;q=0.9, en;q=0.7"), "zh-CN");
        assert_eq!(preferred_language("en;q=0.7, zh;q=0.7"), "en");
        assert_eq!(preferred_language("zh;q=0, en;q=invalid"), "en");
    }

    #[test]
    fn shows_the_desktop_countdown_only_for_success_in_wework() {
        let desktop = render_body(Outcome::WeworkDesktopSuccess, "zh-CN");
        assert!(desktop.contains("<html lang=\"zh-CN\">"));
        assert!(desktop.contains("连接器已连接 · Wework"));
        assert!(desktop.contains("将在 {seconds} 秒后尝试关闭"));
        let browser = render_body(Outcome::Success, "en");
        assert!(browser.contains("data-close-countdown=\"\""));
        let declined = render_body(Outcome::Declined, "en");
        assert!(declined.contains("connector-oauth-result-declined"));
    }
}
